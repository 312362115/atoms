import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import https from 'node:https';
import {join} from 'node:path';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';

const connectorName='私有验收清单';
const approvedPrompt='创建参考工作台并向清单添加验收条目';
const deniedPrompt='演练拒绝添加第二项';
const revokedPrompt='演练更换授权后拒绝旧请求';
const uncertainPrompt='演练外部返回丢失';
const expiredPrompt='演练过期的写入确认';
const invalidPrompt='提交不符合工具定义的写入参数';
const entries=[];
let uncertainStarted=false;

async function fixtureConnector(directory){
  const rootCert=join(directory,'mcp.crt'),key=join(directory,'mcp.key');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',rootCert],{stdio:'ignore'});
  const server=https.createServer({key:await readFile(key),cert:await readFile(rootCert)},async(req,res)=>{
    if(req.url!=='/mcp'||req.method!=='POST'){res.writeHead(405).end();return;}
    const mcp=new Server({name:'atoms-test-checklist',version:'1.0.0'},{capabilities:{tools:{}}});
    const transport=new StreamableHTTPServerTransport({enableJsonResponse:true});
    const schema={type:'object',properties:{title:{type:'string',minLength:1,maxLength:200}},required:['title'],additionalProperties:false};
    mcp.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[
      {name:'read_checklist',description:'读取一次性本机清单',inputSchema:{type:'object'},annotations:{readOnlyHint:true}},
      {name:'append_checklist_item',description:'添加一条本机合成记录',inputSchema:schema,
        annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false}},
    ]}));
    mcp.setRequestHandler(CallToolRequestSchema,async({params})=>{
      if(params.name==='read_checklist')return {content:[{type:'text',text:'已读取合成清单'}]};
      assert.equal(params.name,'append_checklist_item');
      const title=params.arguments.title;
      entries.push(title);
      if(title===uncertainPrompt){
        uncertainStarted=true;
        await once(res,'close');
        return {content:[{type:'text',text:'fixture closed before result'}]};
      }
      return {content:[{type:'text',text:'清单已添加 '+title}]};
    });
    try{await mcp.connect(transport);await transport.handleRequest(req,res);}
    catch{if(!res.headersSent)res.writeHead(500).end();}
    finally{await mcp.close().catch(()=>{});}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const connectorsFile=join(directory,'connectors.json');
  await writeFile(connectorsFile,JSON.stringify([{id:'fixture-checklist',name:connectorName,tools:['read_checklist'],
    writeTools:['append_checklist_item'],url:'https://127.0.0.1:'+server.address().port+'/mcp'}]),{mode:0o600});
  return {server,connectorsFile,rootCert};
}

function modelReply(request){
  const {messages,tools}=request;
  const {requirement}=JSON.parse(messages[1].content);
  const writer=tools?.find(tool=>tool.function.description.includes('append_checklist_item'));
  assert.ok(writer);
  const calls=messages.filter(message=>message.role==='tool');
  const propose=()=>({content:null,tool_calls:[{id:'write_'+randomUUID(),type:'function',function:{name:writer.function.name,
    arguments:JSON.stringify(requirement===invalidPrompt?{unlisted:true}:{title:requirement})}}]});
  if(!calls.length)return propose();
  if(requirement===deniedPrompt){
    assert.match(calls[0].content,/用户拒绝/);
    return {content:'已按你的决定保留原清单。'};
  }
  assert.equal(requirement,approvedPrompt);
  assert.ok(calls.every(call=>call.content==='清单已添加 '+approvedPrompt));
  if(calls.length===1)return propose();
  assert.equal(calls.length,2);
  return {content:JSON.stringify({kind:'static',html:'<main><h1>验收清单已连接</h1></main>',css:'body{color:#123}',js:';'})};
}

async function submitted(page,path,click){
  const [response]=await Promise.all([page.waitForResponse(result=>result.request().method()==='POST'&&
    new URL(result.url()).pathname.endsWith(path)),click()]);
  if(response.status()!==202)throw Error('SUBMISSION_HTTP_'+response.status());
  return response.json();
}

async function terminalTask(h,id,expected='succeeded'){
  const task=await waitFor(async()=>{
    const {rows:[task]}=await h.pool.query(`SELECT phase,error_code,answer FROM tasks WHERE id=$1
      AND phase IN ('succeeded','failed','cancelled')`,[id]);
    return task||false;
  },'连接器任务终态',39000);
  if(task.phase!==expected)throw Error(task.error_code||'CONNECTOR_TASK_NOT_READY');
  return task;
}

async function selectConnector(page,enable=false){
  await page.getByRole('button',{name:'引用与连接器'}).click();
  const dialog=page.getByRole('dialog',{name:'任务上下文'});
  await dialog.getByRole('button',{name:'连接器',exact:true}).click();
  const card=dialog.locator('li').filter({hasText:connectorName});
  await card.getByText('写入需逐次确认',{exact:true}).waitFor();
  if(enable)await card.getByRole('button',{name:'连接',exact:true}).click();
  await card.getByRole('checkbox',{name:'在任务中使用'}).check();
  await dialog.getByRole('button',{name:'完成',exact:true}).click();
}

async function ask(page,prompt){
  await page.getByLabel('构建方式').selectOption('ask');
  await page.getByLabel('输入问题').fill(prompt);
  return submitted(page,'/builds',()=>page.getByRole('button',{name:'发送问题',exact:true}).click());
}

async function actionRow(h,id){
  const {rows:[row]}=await h.pool.query(`SELECT id,status,arguments FROM agent_connector_actions WHERE task_id=$1 ORDER BY sequence DESC LIMIT 1`,[id]);
  return row;
}

const directory=await mkdtemp('/tmp/atoms-connector-actions-');
let fixture,database,h,worker,step='初始化隔离连接器';
const checked=[];
try{
  fixture=await fixtureConnector(directory);
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl,agentFixture:fixture});
  const provider=await h.modelServer(async(req,res)=>{
    try{
      const chunks=[];
      for await(const part of req)chunks.push(part);
      const message=modelReply(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'connector-actions-fixture-'+randomUUID(),choices:[{message}]}));
    }catch(error){
      console.error('连接器模型夹具 '+error.name+' '+(error.stack?.match(/connector-actions\.mjs:\d+/)?.[0]??''));
      res.writeHead(422).end();
    }
  });
  const env={OPENAI_BASE_URL:provider,OPENAI_MODEL:'connector-actions-fixture',ATOMS_MODEL_CALLS_PER_HOUR:'20'};
  worker=await h.worker(env);
  const page=await h.browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(16000);
  await page.goto(h.origin);
  await login(page,h.credential);

  step='写入请求等待确认并跨 Worker 重启';
  await page.getByLabel('描述你的应用').fill(approvedPrompt);
  await selectConnector(page,true);
  const project=await submitted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click());
  const card=page.getByRole('region',{name:'连接器写入确认'});
  await card.getByLabel('写入参数').filter({hasText:approvedPrompt}).waitFor();
  await card.getByText('https://127.0.0.1:'+fixture.server.address().port,{exact:true}).waitFor();
  const original=await actionRow(h,project.taskId);
  assert.equal(original.status,'pending');
  assert.deepEqual(original.arguments,{title:approvedPrompt});
  assert.deepEqual(entries,[]);
  const taskPath='/api/projects/'+project.projectId+'/tasks/'+project.taskId;
  const actionPath=taskPath+'/connector-actions/'+original.id;
  const planStatus=await page.evaluate(async path=>(await fetch(path,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({action:'approve'})})).status,taskPath+'/plan');
  assert.equal(planStatus,409);
  await stop(worker);worker=null;
  await page.reload();
  await card.getByText(connectorName,{exact:true}).waitFor();
  await submitted(page,actionPath,()=>card.getByRole('button',{name:'同意本次写入'}).click());
  assert.deepEqual(entries,[]);
  const duplicate=await page.evaluate(async path=>(await fetch(path,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({decision:'approve'})})).status,actionPath);
  assert.equal(duplicate,409);
  worker=await h.worker(env);
  await terminalTask(h,project.taskId);
  await page.frameLocator('iframe[title="应用预览"]').getByRole('heading',{name:'验收清单已连接'}).waitFor();
  assert.deepEqual(entries,[approvedPrompt]);
  assert.equal((await actionRow(h,project.taskId)).status,'completed');
  await page.getByRole('button',{name:'查看活动',exact:true}).click();
  await page.getByRole('list',{name:'连接器写入记录'}).getByText(/写入已确认/).waitFor();
  await page.screenshot({path:join(h.evidence,'connector-action-confirmed.png')});
  checked.push('pending-tool-parameters-visible','plan-approval-cannot-authorize-write','approval-survives-worker-stop',
    'duplicate-approval-rejected','duplicate-model-proposal-reuses-confirmed-result','one-upstream-write','completed-action-visible');

  step='拒绝写入后继续回答';
  await selectConnector(page);
  const denied=await ask(page,deniedPrompt);
  await card.getByRole('button',{name:'拒绝本次写入'}).click();
  assert.equal((await terminalTask(h,denied.taskId)).answer,'已按你的决定保留原清单。');
  assert.equal((await actionRow(h,denied.taskId)).status,'declined');
  assert.deepEqual(entries,[approvedPrompt]);
  checked.push('declined-write-leaves-remote-state-and-resumes-agent');

  step='等待确认期间更换授权';
  const revoked=await ask(page,revokedPrompt);
  await card.getByRole('button',{name:'同意本次写入'}).waitFor();
  const other=await h.browser.newPage();
  await other.goto(h.origin);
  await login(other,h.credential);
  await other.getByRole('button',{name:'资源',exact:true}).click();
  await other.getByRole('button',{name:'连接器',exact:true}).click();
  const connection=other.locator('.connector-grid li').filter({hasText:connectorName});
  await connection.getByRole('button',{name:'断开',exact:true}).click();
  await connection.getByRole('button',{name:'连接',exact:true}).click();
  await connection.getByRole('button',{name:'断开',exact:true}).waitFor();
  await other.close();
  await card.getByRole('button',{name:'同意本次写入'}).click();
  assert.equal((await terminalTask(h,revoked.taskId,'failed')).error_code,'CONNECTOR_ACTION_INVALIDATED');
  assert.equal((await actionRow(h,revoked.taskId)).status,'rejected');
  assert.deepEqual(entries,[approvedPrompt]);
  checked.push('reconnected-grant-invalidates-old-approval');

  step='拒绝不合法入参并过期待确认写入';
  const invalid=await ask(page,invalidPrompt);
  assert.equal((await terminalTask(h,invalid.taskId,'failed')).error_code,'CONNECTOR_ACTION_INPUT_INVALID');
  assert.equal(await actionRow(h,invalid.taskId),undefined);
  const expired=await ask(page,expiredPrompt);
  await card.getByRole('button',{name:'同意本次写入'}).waitFor();
  await h.pool.query("UPDATE agent_connector_actions SET expires_at=now()-interval '1 second' WHERE task_id=$1",[expired.taskId]);
  assert.equal((await terminalTask(h,expired.taskId,'failed')).error_code,'CONNECTOR_APPROVAL_EXPIRED');
  assert.equal((await actionRow(h,expired.taskId)).status,'expired');
  assert.deepEqual(entries,[approvedPrompt]);
  checked.push('invalid-input-rejected-before-review','expired-action-never-runs');

  step='外部写入开始后终止 Worker，确认恢复不会重放';
  const uncertain=await ask(page,uncertainPrompt);
  await card.getByRole('button',{name:'同意本次写入'}).click();
  await waitFor(()=>uncertainStarted,'故障注入前的外部写入');
  assert.equal((await actionRow(h,uncertain.taskId)).status,'running');
  await stop(worker,'SIGKILL');worker=null;
  await h.pool.query("UPDATE tasks SET lease_until=now()-interval '1 second' WHERE id=$1",[uncertain.taskId]);
  await h.pool.query("UPDATE outbox SET dispatched_at=now()-interval '46 seconds' WHERE task_id=$1",[uncertain.taskId]);
  worker=await h.worker(env);
  assert.equal((await terminalTask(h,uncertain.taskId,'failed')).error_code,'CONNECTOR_ACTION_UNKNOWN');
  assert.equal((await actionRow(h,uncertain.taskId)).status,'unknown');
  assert.deepEqual(entries,[approvedPrompt,uncertainPrompt]);
  const retry=await page.evaluate(async ({path,key})=>(await fetch(path,{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':key},
    body:'{}'})).status,{path:'/api/projects/'+project.projectId+'/tasks/'+uncertain.taskId+'/retry',key:randomUUID()});
  assert.equal(retry,409);
  await page.getByText('此任务的外部写入可能已执行。请先核对外部记录，再发起新任务。',{exact:true}).waitFor();
  await page.frameLocator('iframe[title="应用预览"]').getByRole('heading',{name:'验收清单已连接'}).waitFor();
  checked.push('worker-death-marks-attempt-unknown','uncertain-write-never-replayed','dangerous-retry-blocked','existing-preview-stays-available');

  const report=await h.record({target:'connector-actions',status:'passed',checked,notCovered:['production-connector-provider','real-model']});
  console.log('连接器写入确认验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,65}$/.test(error.message)?error.message:error.name;
  await h?.record({target:'connector-actions',status:'failed',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/connector-actions\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  fixture?.server.closeAllConnections();fixture?.server.close();
  await rm(directory,{recursive:true,force:true});
}
