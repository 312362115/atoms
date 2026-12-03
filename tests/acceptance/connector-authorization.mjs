import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomBytes,randomUUID,X509Certificate} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import https from 'node:https';
import {join} from 'node:path';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';

const connectorId='oauth-fixture';
const title='验收 OAuth MCP';
const marker='2026 库存核对通过';
const secret=()=>randomBytes(32).toString('base64url');
const hash=(value)=>createHash('sha256').update(value).digest('base64url');

async function body(req){
  const chunks=[];
  for await(const chunk of req)chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function providerFixture(directory){
  const rootCert=join(directory,'issuer.crt');
  const key=join(directory,'issuer.key');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',rootCert],{stdio:'ignore'});
  const cert=await readFile(rootCert);
  const browserPin=createHash('sha256').update(new X509Certificate(cert).publicKey.export({type:'spki',format:'der'})).digest('base64');
  const visits=new Map();
  const codes=new Map();
  const issued=new Set();
  const active=new Set();
  const rotations=new Set();
  const counts={visits:0,consents:0,denials:0,exchanges:0,refreshes:0,rejectedRefreshes:0,toolReads:0,
    toolListFirst:0,toolListSecond:0,revocations:0,fixtureErrors:0};
  let origin,redirect,availability='healthy';
  function json(res,status,value){
    res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(value));
  }
  function tokens(res){
    const access=secret(), refresh=secret();
    active.add(access);rotations.add(refresh);issued.add(access);issued.add(refresh);
    return json(res,200,{access_token:access,refresh_token:refresh,token_type:'Bearer',expires_in:3600,scope:'work:read'});
  }
  const server=https.createServer({key:await readFile(key),cert},async(req,res)=>{
    try{
      const url=new URL(req.url,origin);
      if(req.method==='GET'&&url.pathname==='/authorize'){
        counts.visits++;
        const {redirect_uri,state,code_challenge,code_challenge_method,client_id,scope,resource}=Object.fromEntries(url.searchParams);
        assert.equal(redirect_uri,redirect);assert.equal(client_id,'atoms-test');assert.equal(scope,'work:read');
        assert.equal(resource,origin+'/mcp');assert.equal(code_challenge_method,'S256');
        assert.match(state,/^[\w-]{43}$/);assert.match(code_challenge,/^[\w-]{43}$/);
        const ticket=secret();visits.set(ticket,{state,code_challenge});
        return res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'}).end(
          '<title>隔离授权页</title><h1>工作资料只读授权</h1><form method="post" action="/approve">'+
          '<input type="hidden" name="ticket" value="'+ticket+'"><button name="decision" value="allow">允许</button>'+
          '<button name="decision" value="deny">拒绝</button></form>');
      }
      if(req.method==='POST'&&url.pathname==='/approve'){
        const form=new URLSearchParams(await body(req));
        const ticket=form.get('ticket'), visit=visits.get(ticket);
        assert.ok(visit);visits.delete(ticket);
        const target=new URL(redirect);
        target.searchParams.set('state',visit.state);
        if(form.get('decision')==='allow'){
          const code=secret();codes.set(code,visit.code_challenge);target.searchParams.set('code',code);counts.consents++;
        }else{
          target.searchParams.set('error','access_denied');counts.denials++;
        }
        return res.writeHead(303,{location:target.href}).end();
      }
      if(req.method==='POST'&&url.pathname==='/token'){
        const form=new URLSearchParams(await body(req));
        assert.equal(form.get('client_id'),'atoms-test');assert.equal(form.get('resource'),origin+'/mcp');
        if(form.get('grant_type')==='authorization_code'){
          assert.equal(form.get('redirect_uri'),redirect);
          const code=form.get('code'), expected=codes.get(code);
          assert.ok(expected);assert.equal(hash(form.get('code_verifier')),expected);
          codes.delete(code);counts.exchanges++;
          return tokens(res);
        }
        assert.equal(form.get('grant_type'),'refresh_token');
        if(!rotations.delete(form.get('refresh_token'))){
          counts.rejectedRefreshes++;
          return json(res,400,{error:'invalid_grant'});
        }
        counts.refreshes++;
        return tokens(res);
      }
      if(req.method==='POST'&&url.pathname==='/revoke'){
        const form=new URLSearchParams(await body(req));
        assert.equal(form.get('client_id'),'atoms-test');
        const value=form.get('token');
        assert.ok(issued.has(value));
        active.delete(value);rotations.delete(value);counts.revocations++;
        return res.writeHead(200,{'cache-control':'no-store'}).end();
      }
      if(url.pathname==='/mcp'){
        if(availability==='offline')return res.writeHead(503).end();
        if(!active.has(req.headers.authorization?.replace(/^Bearer /,'')))return res.writeHead(401).end();
        if(req.method!=='POST')return res.writeHead(405).end();
        const request=JSON.parse(await body(req));
        if(request.method==='tools/list'){
          const cursor=request.params?.cursor;
          const tool=name=>({name,inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true}});
          if(availability==='empty')return json(res,200,{jsonrpc:'2.0',id:request.id,result:{tools:[tool('unapproved_tool')]}});
          counts[cursor?'toolListSecond':'toolListFirst']++;
          return json(res,200,{jsonrpc:'2.0',id:request.id,result:cursor?{tools:[tool('read_work')]}:
            {tools:[tool('not_configured')],nextCursor:'second-page'}});
        }
        const mcp=new McpServer({name:'atoms-oauth-acceptance',version:'1.0.0'});
        const transport=new StreamableHTTPServerTransport({enableJsonResponse:true});
        mcp.registerTool('read_work',{description:'读取本轮合成工作记录',annotations:{readOnlyHint:true}},async()=>{
          counts.toolReads++;
          return {content:[{type:'text',text:marker}]};
        });
        try{await mcp.connect(transport);await transport.handleRequest(req,res,request);}
        finally{await mcp.close().catch(()=>{});}
        return;
      }
      res.writeHead(404).end();
    }catch{counts.fixtureErrors++;if(!res.headersSent)json(res,500,{error:'fixture_error'});else res.end();}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  origin='https://127.0.0.1:'+server.address().port;
  const connectorsFile=join(directory,'connectors.json');
  await writeFile(connectorsFile,JSON.stringify([{id:connectorId,name:title,url:origin+'/mcp',tools:['read_work'],
    oauth:{issuer:origin,authorizationUrl:origin+'/authorize',tokenUrl:origin+'/token',revocationUrl:origin+'/revoke',
      clientId:'atoms-test',scopes:['work:read']}}]),{mode:0o600});
  return {server,connectorsFile,rootCert,browserPin,oauthEncryptionKey:secret(),counts,issued,
    setRedirect(value){redirect=value;},setAvailability(value){availability=value;},
    expire(){active.clear();},forgetRefresh(){active.clear();rotations.clear();}};
}

async function choose(page){
  await page.getByRole('button',{name:'引用与连接器'}).click();
  const modal=page.getByRole('dialog',{name:'任务上下文'});
  await modal.getByRole('button',{name:'连接器',exact:true}).click();
  await modal.getByRole('checkbox',{name:'在任务中使用'}).check();
  await modal.getByRole('button',{name:'完成',exact:true}).click();
}

async function answer(h,page,question,initial=false){
  const prompt=page.getByLabel(initial?'描述你的应用':'输入问题');
  await page.getByRole('combobox',{name:'构建方式'}).selectOption('ask');
  await prompt.fill(question);
  const response=page.waitForResponse(result=>result.request().method()==='POST'&&
    (initial?new URL(result.url()).pathname==='/api/projects':new URL(result.url()).pathname.endsWith('/builds')));
  await page.getByRole('button',{name:'发送问题',exact:true}).click();
  const accepted=await response;
  assert.equal(accepted.status(),202);
  const {taskId}=await accepted.json();
  return waitFor(async()=>{
    const {rows:[row]}=await h.pool.query('SELECT phase,answer,error_code FROM tasks WHERE id=$1',[taskId]);
    return ['succeeded','failed'].includes(row?.phase)?row:false;
  },'连接器 Agent 问答',20000);
}

async function expectRequest(page,path,action,status=202){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),action()]);
  if(response.status()!==status)throw Error('CONNECTOR_HTTP_'+response.status());
  return response.json();
}

let fixture,database,h,worker;
let step='初始化隔离环境';
const checked=[];
const directory=await mkdtemp('/tmp/atoms-connector-');
try{
  fixture=await providerFixture(directory);
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl,agentFixture:fixture});
  const callback='/connectors/oauth/callback/'+connectorId;
  fixture.setRedirect(h.origin+callback);
  let modelRequests=0;
  const model=await h.modelServer(async(req,res)=>{
    modelRequests++;
    try {
      const request=JSON.parse(await body(req));
      const toolResult=request.messages.find(message=>message.role==='tool');
      const toolName=request.tools[0].function.name;
      if(toolResult)assert.equal(toolResult.content,marker);
      const message=toolResult?{content:marker}:{content:null,tool_calls:[
        {id:'call-'+randomUUID(),type:'function',function:{name:toolName,arguments:'{}'}}]};
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({id:'oauth-fixture-'+randomUUID(),choices:[{message}]}));
    }catch{res.writeHead(422).end();}
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'oauth-fixture'});
  const context=await h.browser.newContext({viewport:{width:1440,height:900}});
  const page=await context.newPage();
  page.setDefaultTimeout(12000);
  await page.goto(h.origin);
  await login(page,h.credential);

  async function openCatalog(){
    await page.getByRole('button',{name:'资源',exact:true}).click();
    await page.getByRole('button',{name:'连接器',exact:true}).click();
  }
  function card(){return page.locator('.connector-grid li').filter({hasText:title});}
  async function authorize(label,choice,expected){
    step='请求 '+choice+' 授权链接';
    const prepared=page.waitForResponse(response=>response.request().method()==='POST'&&
      new URL(response.url()).pathname.endsWith('/'+connectorId+'/authorization'));
    await card().getByRole('button',{name:label,exact:true}).click();
    const response=await prepared;
    if(!response.ok())throw new Error('AUTHORIZE_HTTP_'+response.status());
    const link=page.getByRole('link',{name:'前往外部服务授权',exact:true});
    const address=new URL(await link.getAttribute('href'));
    const state=address.searchParams.get('state');
    assert.ok(state);
    const rogue=await h.requestLocalHttps(h.origin,callback+'?'+new URLSearchParams({state,code:'other-browser-code'}));
    assert.equal(rogue.status,400);
    step='打开 '+choice+' 授权页面';
    const [consent]=await Promise.all([page.context().waitForEvent('page'),link.click()]);
    step='校验 '+choice+' 授权页渲染';
    await consent.getByRole('heading',{name:'工作资料只读授权'}).waitFor();
    step='提交 '+choice+' 并核对回调';
    await consent.getByRole('button',{name:choice,exact:true}).click();
    await consent.getByRole('heading',{name:expected,exact:true}).waitFor();
    await consent.close();
    step='同步 '+choice+' 授权结果';
    await link.waitFor({state:'hidden'});
    return state;
  }
  step='浏览器拒绝授权并保持未连接';
  await openCatalog();
  await authorize('授权连接','拒绝','已取消连接器授权');
  assert.equal(fixture.counts.denials,1);assert.equal(fixture.counts.exchanges,0);
  checked.push('consent-denied','browser-bound-state');

  step='浏览器同意授权与一次性回调';
  const consumed=await authorize('授权连接','允许','连接器已连接');
  await card().getByRole('button',{name:'断开',exact:true}).waitFor();
  const replay=await h.requestLocalHttps(h.origin,callback+'?'+new URLSearchParams({state:consumed,code:'already-used'}));
  assert.equal(replay.status,400);
  const {rows:[grant]}=await h.pool.query('SELECT oauth_grant,oauth_refreshable FROM agent_connectors WHERE connector_id=$1',[connectorId]);
  assert.ok(grant.oauth_grant&&grant.oauth_refreshable);
  assert.ok([...fixture.issued].every(value=>!grant.oauth_grant.includes(value)));
  assert.equal(fixture.counts.exchanges,1);
  checked.push('consent-approved','single-use-callback','encrypted-storage','resource-binding','pkce');

  step='查看已验证工具并检查外部服务状态';
  await card().getByRole('button',{name:'查看 '+title+' 详情',exact:true}).click();
  const detail=page.getByRole('dialog',{name:title,exact:true});
  await detail.getByRole('region',{name:'可用工具'}).getByText('read_work',{exact:true}).waitFor();
  assert.equal(await detail.getByText('not_configured',{exact:true}).count(),0);
  async function verifyHealth(availability,status,label){
    fixture.setAvailability(availability);
    const result=await expectRequest(page,'/'+connectorId+'/check',()=>detail.getByRole('button',{name:'检查连接',exact:true}).click(),200);
    assert.equal(result.status,status);
    assert.ok(result.checkedAt);
    assert.ok([...fixture.issued].every(value=>!JSON.stringify(result).includes(value)));
    await detail.getByRole('status').filter({hasText:label}).waitFor();
    return result;
  }
  await verifyHealth('offline','unavailable','暂时无法连接');
  await verifyHealth('empty','no_tools','没有可用工具');
  const healthy=await verifyHealth('healthy','healthy','连接正常');
  assert.deepEqual(healthy.tools,[{name:'read_work',access:'read',research:false}]);
  assert.equal(fixture.counts.toolReads,0);
  assert.ok(fixture.counts.toolListSecond>0);
  await detail.getByRole('button',{name:'关闭连接器详情',exact:true}).click();
  await page.getByLabel('筛选连接状态').selectOption('connected');
  assert.equal(await page.locator('.connector-grid li').count(),1);
  await page.getByLabel('筛选连接状态').selectOption('all');
  checked.push('catalog-discovers-an-allowed-tool-on-the-second-page','probe-distinguishes-offline-empty-and-ready-catalogs',
    'operator-can-filter-and-inspect-without-model-or-tool-execution','connector-check-result-excludes-oauth-tokens');

  step='Worker 调用受保护的 MCP 工具';
  await page.getByRole('button',{name:'首页',exact:true}).click();
  await choose(page);
  assert.equal((await answer(h,page,'读取工作记录',true)).answer,marker);
  await page.getByText(marker,{exact:true}).waitFor();
  const projectUrl=page.url();
  const projectId=new URL(projectUrl).searchParams.get('project');
  assert.ok(projectId);
  assert.equal(fixture.counts.toolReads,1);
  checked.push('worker-tool-call');

  step='两个 Worker 任务在令牌失效后共用一次续期';
  const otherPage=await page.context().newPage();
  await otherPage.goto(h.origin);
  await choose(otherPage);
  await choose(page);
  fixture.expire();
  const replies=await Promise.all([answer(h,page,'再读取一次工作记录'),answer(h,otherPage,'并行读取工作记录',true)]);
  for(const reply of replies)assert.equal(reply.answer,marker);
  await otherPage.close();
  assert.equal(fixture.counts.toolReads,3);assert.equal(fixture.counts.refreshes,1);
  checked.push('refresh-token-rotation','concurrent-refresh-deduplication');

  step='外部撤销后要求重新授权';
  fixture.forgetRefresh();
  await choose(page);
  assert.equal((await answer(h,page,'再次核对工作记录')).error_code,'CONNECTOR_REAUTHORIZATION_REQUIRED');
  assert.equal(fixture.counts.rejectedRefreshes,1);
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await openCatalog();
  await card().getByRole('button',{name:'重新授权',exact:true}).waitFor();
  await authorize('重新授权','允许','连接器已连接');
  checked.push('provider-revocation-detected','reauthorization');

  step='重新连接前受理直接、排队和定时任务';
  const {rows:[before]}=await h.pool.query('SELECT connection_id FROM agent_connectors WHERE connector_id=$1',[connectorId]);
  await stop(worker);
  worker=null;
  await page.goto(projectUrl);
  await page.getByLabel('构建方式').selectOption('ask');
  await choose(page);
  const oldPrompt='用已选授权读取记录';
  await page.getByLabel('输入问题').fill(oldPrompt);
  const direct=await expectRequest(page,'/builds',()=>page.getByRole('button',{name:'发送问题',exact:true}).click());
  await choose(page);
  await page.getByLabel('输入问题').fill('排队读取同一工作记录');
  const queued=await expectRequest(page,'/builds',()=>page.getByRole('button',{name:'加入队列',exact:true}).click());
  assert.equal(queued.queued,true);

  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await page.getByRole('button',{name:'定时任务',exact:true}).click();
  await page.getByRole('button',{name:'创建',exact:true}).click();
  const scheduleForm=page.locator('.schedule-form');
  await scheduleForm.getByLabel('任务名称').fill('定时核对已授权记录');
  await scheduleForm.getByLabel('目标项目').selectOption(projectId);
  await scheduleForm.getByLabel('执行方式').selectOption('ask');
  await scheduleForm.getByLabel('执行要求').fill('到时读取工作记录');
  await choose(page);
  const date=new Date(Date.now()+6500);
  const localInput=new Date(+date-date.getTimezoneOffset()*60000).toISOString().slice(0,19);
  await scheduleForm.getByLabel('执行时间').fill(localInput);
  const schedule=await expectRequest(page,'/api/agent/schedules',()=>scheduleForm.getByRole('button',{name:'保存定时任务'}).click(),201);
  const {rows:bindings}=await h.pool.query(`SELECT connector_bindings FROM tasks WHERE id=$1 UNION ALL
    SELECT connector_bindings FROM agent_followups WHERE id=$2 UNION ALL
    SELECT connector_bindings FROM agent_schedules WHERE id=$3`,[direct.taskId,queued.taskId,schedule.id]);
  assert.equal(bindings.length,3);
  assert.ok(bindings.every(item=>item.connector_bindings[connectorId].connection===before.connection_id));

  step='旧任务在重新授权后保持原授权边界';
  await openCatalog();
  await card().getByRole('button',{name:'断开',exact:true}).click();
  await card().getByRole('button',{name:'授权连接',exact:true}).waitFor();
  await authorize('授权连接','允许','连接器已连接');
  const {rows:[after]}=await h.pool.query('SELECT connection_id FROM agent_connectors WHERE connector_id=$1',[connectorId]);
  assert.notEqual(after.connection_id,before.connection_id);
  const beforeReads=fixture.counts.toolReads;
  const beforeModel=modelRequests;
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'oauth-fixture'});
  const rejected=await waitFor(async()=>{
    const {rows}=await h.pool.query(`SELECT id,phase,error_code,connector_bindings FROM tasks
      WHERE id IN ($1,$2) OR id=(SELECT task_id FROM agent_schedule_runs WHERE schedule_id=$3 LIMIT 1)`,
      [direct.taskId,queued.taskId,schedule.id]);
    return rows.length===3&&rows.every(row=>['succeeded','failed','cancelled'].includes(row.phase))?rows:false;
  },'连接器重新授权后旧任务终态',30000);
  assert.ok(rejected.every(task=>task.phase==='failed'&&task.error_code==='CONNECTOR_BINDING_CHANGED'));
  assert.ok(rejected.every(task=>task.connector_bindings[connectorId].connection===before.connection_id));
  assert.equal(fixture.counts.toolReads,beforeReads);
  assert.equal(modelRequests,beforeModel);
  await page.goto(projectUrl);
  const retry=page.locator('.chat-turn').filter({hasText:oldPrompt});
  const staleRetry=await expectRequest(page,'/retry',()=>retry.getByRole('button',{name:'重试',exact:true}).click(),409);
  assert.equal(staleRetry.code,'CONNECTOR_BINDING_CHANGED');
  await choose(page);
  assert.equal((await answer(h,page,'使用当前已授权连接重新读取')).answer,marker);
  checked.push('admission-captures-the-exact-connection-for-direct-queued-and-scheduled-tasks',
    'old-direct-queued-and-scheduled-tasks-do-not-run-under-reconnected-grants','default-retry-preserves-the-old-binding',
    'fresh-confirmed-task-uses-the-new-connection');

  step='工作台断开并撤销外部令牌';
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await openCatalog();
  await card().getByRole('button',{name:'断开',exact:true}).click();
  await card().getByRole('button',{name:'授权连接',exact:true}).waitFor();
  const remaining=await h.pool.query('SELECT 1 FROM agent_connectors WHERE connector_id=$1',[connectorId]);
  assert.equal(remaining.rowCount,0);
  assert.equal(fixture.counts.revocations,4);
  checked.push('local-disconnection','provider-token-revocation');

  const path=await h.record({status:'passed',target:'connector-authorization',checked,counts:fixture.counts,
    notCovered:['external-provider-account','production-domain']});
  console.log('连接器 OAuth 浏览器验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,60}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'connector-authorization',step,reason,checked,counts:fixture?.counts}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/connector-authorization\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  fixture?.server.closeAllConnections();
  fixture?.server.close();
  await rm(directory,{force:true,recursive:true});
}
