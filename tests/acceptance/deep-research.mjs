import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:https';
import {join} from 'node:path';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const title='采购团队审批研究';
const evidenceName='团队访谈摘要';
const queryText='小型采购团队的审批与职责分离';
const app=page=>page.frameLocator('iframe[title="应用预览"]');
const reportUI=page=>page.getByRole('region',{name:'研究报告'});
const localRunAt=()=>{const at=new Date(Date.now()+8500);return new Date(+at-at.getTimezoneOffset()*60000).toISOString().slice(0,19).replace(/:00$/,'');};
const calls=[];

async function searchFixture(directory){
  const rootCert=join(directory,'research.crt'),key=join(directory,'research.key');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',rootCert],{stdio:'ignore'});
  const server=createServer({key:await readFile(key),cert:await readFile(rootCert)},async(req,res)=>{
    if(req.url!=='/mcp'||req.method!=='POST'){res.writeHead(405).end();return;}
    const mcp=new Server({name:'research-acceptance',version:'1.0.0'},{capabilities:{tools:{}}});
    const transport=new StreamableHTTPServerTransport({enableJsonResponse:true});
    mcp.setRequestHandler(ListToolsRequestSchema,()=>({tools:[
      {name:'search_web',description:'检索公开页面',annotations:{readOnlyHint:true},
        inputSchema:{type:'object',properties:{query:{type:'string'}},required:['query'],additionalProperties:false}},
      {name:'write_external',description:'写入外部系统',annotations:{readOnlyHint:false},inputSchema:{type:'object'}},
    ]}));
    mcp.setRequestHandler(CallToolRequestSchema,({params})=>{
      calls.push(params);
      if(params.name!=='search_web')return {isError:true,content:[{type:'text',text:'禁止执行写入'}]};
      return {content:[{type:'text',text:'网页检索已完成'}],structuredContent:{results:[
        {title:'采购角色说明',url:'https://procurement.example.invalid/roles?lang=zh&token=source-private-fixture',snippet:'采购申请与审批由不同人员承担。'},
        {title:'内部控制案例',url:'https://controls.example.invalid/thresholds',snippet:'小额和大额采购按不同层级审批。'},
      ]}};
    });
    try{await mcp.connect(transport);await transport.handleRequest(req,res);}
    catch{if(!res.headersSent)res.writeHead(500).end();}
    finally{await mcp.close().catch(()=>{});}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const connectorsFile=join(directory,'research-connectors.json');
  await writeFile(connectorsFile,JSON.stringify([{id:'web-search',name:'研究网页检索',url:`https://127.0.0.1:${server.address().port}/mcp`,
    tools:['search_web'],researchTools:['search_web'],writeTools:['write_external']}]),{mode:0o600});
  return {server,connectorsFile,rootCert};
}

function report(sources,heading=title){
  return {title:heading,summary:{text:'区分采购申请人与审批人。',sources:sources.slice(0,1)},
    sections:[{heading:'审批门槛',paragraphs:[{text:'按金额设置审批层级，明确升级条件。',sources:sources.slice(-2)}]}],
    limitations:['需用本团队数据校验门槛。']};
}
async function submitted(page,endpoint,action,status=202){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&new URL(reply.url()).pathname.endsWith(endpoint)),action()]);
  if(response.status()!==status)throw Error('RESEARCH_HTTP_'+response.status());
  return response.json();
}
async function finished(h,id,expected='succeeded'){
  const row=await waitFor(async()=>{
    const {rows:[task]}=await h.pool.query(`SELECT phase,error_code,output_version,research_report,research_resource_id,workflow
      FROM tasks WHERE id=$1 AND phase IN ('failed','succeeded','cancelled')`,[id]);
    return task||false;
  },'Iris 研究任务',55000);
  if(row.phase!==expected)throw Error(row.error_code||'RESEARCH_TASK_STATE');
  return row;
}

let temp,connector,database,h,worker,step='检查缺少来源时拒绝空研究任务';
const checked=[];
const evidence={};
let usedResearchInBuild=false;
try{
  temp=await mkdtemp('/tmp/atoms-iris-');
  connector=await searchFixture(temp);
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl,agentFixture:connector});
  const provider=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const context=JSON.parse(body.messages[1].content);
    const iris=body.messages[0].content.includes('你是 Iris');
    let message;
    if(iris&&context.requirement.includes('伪造引文')){
      message={content:JSON.stringify(report(['S999']))};
    }else if(iris&&context.requirement.includes('定时检查审批')){
      assert.equal(context.researchSources[0].name,title+'.md');
      message={content:JSON.stringify(report(['S1'],'定时采购研究'))};
    }else if(iris){
      assert.equal(context.researchSources[0].name,evidenceName);
      assert.equal(body.tools?.length,1);
      assert.match(body.tools[0].function.description,/search_web/);
      const found=body.messages.find(item=>item.role==='tool');
      if(!found)message={tool_calls:[{id:'lookup-'+randomUUID(),type:'function',function:{name:body.tools[0].function.name,
        arguments:JSON.stringify({query:'采购审批 职责分离'})}}]};
      else{
        const observed=JSON.parse(found.content).sources;
        assert.deepEqual(observed.map(item=>item.id),['S2','S3']);
        assert.equal(observed[0].url,'https://procurement.example.invalid/roles?lang=zh');
        message={content:JSON.stringify(report(['S1','S2','S3']))};
      }
    }else{
      usedResearchInBuild=context.referenceResources?.some(item=>item.name===title+'.md'&&item.content.includes('审批门槛'));
      message={content:JSON.stringify(fullWorkspace)};
    }
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'research-fixture-'+randomUUID(),choices:[{message}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'iris-research-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:930}});
  page.setDefaultTimeout(19000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByLabel('构建方式').selectOption('research');
  await page.getByLabel('描述你的应用').fill(queryText+' @');
  await page.getByRole('button',{name:'指派 Iris'}).click();
  assert.ok((await page.getByLabel('描述你的应用').inputValue()).includes('@Iris'));
  const missing=await submitted(page,'/api/projects',()=>page.getByRole('button',{name:'开始研究',exact:true}).click(),422);
  assert.equal(missing.code,'RESEARCH_SOURCE_REQUIRED');
  assert.equal(calls.length,0);
  checked.push('research-mode-addresses-iris-only','research-requires-an-authorized-evidence-source');

  step='用已授权检索与项目资料生成研究报告';
  await page.getByRole('button',{name:'引用与连接器'}).click();
  const setup=page.getByRole('dialog',{name:'任务上下文'});
  await setup.getByRole('button',{name:'添加资料'}).click();
  await setup.getByLabel('资料名称').fill(evidenceName);
  await setup.getByLabel('文本内容').fill('团队访谈确认采购申请要记录负责人。');
  await setup.getByRole('button',{name:'保存资料'}).click();
  await setup.getByRole('checkbox',{name:'引用',exact:true}).check();
  await setup.getByRole('button',{name:'连接器',exact:true}).click();
  await setup.getByLabel('搜索连接器').fill('网页检索');
  const [connection]=await Promise.all([page.waitForResponse(response=>response.request().method()==='PUT'&&new URL(response.url()).pathname.endsWith('/web-search')),
    setup.getByRole('button',{name:'连接',exact:true}).click()]);
  assert.ok(connection.ok());
  await setup.getByRole('checkbox',{name:'在任务中使用'}).check();
  await setup.getByRole('button',{name:'完成',exact:true}).click();
  const created=await submitted(page,'/api/projects',()=>page.getByRole('button',{name:'开始研究',exact:true}).click());
  evidence.project=created.projectId;evidence.reportTask=created.taskId;
  const first=await finished(h,created.taskId);
  assert.equal(first.workflow,'research');
  assert.equal(first.output_version,null);
  assert.equal(first.research_report.sources.length,3);
  assert.deepEqual(calls,[{name:'search_web',arguments:{query:'采购审批 职责分离'}}]);
  await reportUI(page).getByRole('heading',{name:title,exact:true}).waitFor();
  await reportUI(page).getByRole('button',{name:'查看来源 S2'}).click();
  const citation=reportUI(page).getByRole('link',{name:'采购角色说明'});
  assert.equal(await citation.getAttribute('href'),'https://procurement.example.invalid/roles?lang=zh');
  const [download]=await Promise.all([page.waitForEvent('download'),reportUI(page).getByRole('link',{name:'下载 Markdown'}).click()]);
  const markdown=(await readFile(await download.path())).toString();
  await download.delete();
  assert.match(markdown,/# 采购团队审批研究/);
  assert.match(markdown,/\[S2\] 采购角色说明 <https:\/\/procurement.example.invalid\/roles\?lang=zh>/);
  assert.doesNotMatch(markdown,/source-private-fixture/);
  await page.screenshot({path:join(h.evidence,'iris-research-report.png')});
  checked.push('iris-uses-authorized-read-only-search-tool','sources-cite-retrieved-pages-and-real-selected-resources',
    'secret-query-parameters-removed','research-task-does-not-create-application-version','downloaded-markdown-contains-audited-citations');

  step='引用报告并拒绝伪造来源，随后开始构建';
  const saved=await submitted(page,'/research-resource',()=>reportUI(page).getByRole('button',{name:'引用到构建'}).click(),200);
  evidence.reportResource=saved.id;
  assert.equal(saved.name,title+'.md');
  assert.equal(await page.getByLabel('构建方式').inputValue(),'build');
  await page.getByLabel('构建方式').selectOption('research');
  await page.locator('#change').fill('检验伪造引文会被拒绝');
  const invented=await submitted(page,'/builds',()=>page.getByRole('button',{name:'开始研究',exact:true}).click());
  const invalid=await finished(h,invented.taskId,'failed');
  assert.equal(invalid.error_code,'RESEARCH_REPORT_INVALID');
  assert.equal(invalid.research_report,null);
  await reportUI(page).getByRole('heading',{name:title,exact:true}).waitFor();
  const repeated=await submitted(page,'/research-resource',()=>reportUI(page).getByRole('button',{name:'引用到构建'}).click(),200);
  assert.equal(repeated.id,saved.id);
  await page.locator('#change').fill('根据已引用的研究建议构建一个采购台');
  const build=await submitted(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  evidence.builtVersion=(await finished(h,build.taskId)).output_version;
  assert.ok(usedResearchInBuild);
  await app(page).getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  const release=await submitted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  await finished(h,release.taskId);
  checked.push('invented-source-id-rejected','report-resource-reuse-is-idempotent','research-report-can-ground-follow-up-build-and-publish');

  step='定时研究继承同一项目的已选报告';
  await page.getByRole('button',{name:'返回首页'}).click();
  await page.getByRole('button',{name:'定时任务',exact:true}).click();
  await page.getByRole('button',{name:'创建',exact:true}).click();
  const form=page.locator('.schedule-form');
  await form.getByLabel('任务名称').fill('定时审批研究');
  await form.getByLabel('执行方式').selectOption('research');
  await form.getByLabel('执行要求').fill('定时检查审批建议');
  await form.getByRole('button',{name:'引用与连接器'}).click();
  const scheduledContext=page.getByRole('dialog',{name:'任务上下文'});
  await scheduledContext.getByLabel('搜索资料').fill(title);
  await scheduledContext.getByRole('checkbox',{name:'引用',exact:true}).check();
  await scheduledContext.getByRole('button',{name:'完成',exact:true}).click();
  await form.getByLabel('执行时间').fill(localRunAt());
  const schedule=await submitted(page,'/api/agent/schedules',()=>form.getByRole('button',{name:'保存定时任务'}).click(),201);
  const run=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query('SELECT task_id FROM agent_schedule_runs WHERE schedule_id=$1',[schedule.id]);
    return item||false;
  },'定时研究到期',26000);
  evidence.scheduledTask=run.task_id;
  const scheduled=await finished(h,run.task_id);
  assert.equal(scheduled.research_report.title,'定时采购研究');
  assert.equal(scheduled.output_version,null);
  checked.push('scheduled-research-keeps-sources-and-does-not-change-live-version');
  const artifact=await h.record({status:'passed',target:'deep-research',checked,evidence,notCovered:['real-model','external-search-provider','production-runsc']});
  console.log('Iris 深度研究验收通过 '+artifact);
}catch(error){
  const reason=/^[A-Z0-9_]{3,78}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'deep-research',checked,step,reason}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/deep-research\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  if(connector){connector.server.closeAllConnections();await new Promise(resolve=>connector.server.close(resolve));}
  if(temp)await rm(temp,{recursive:true,force:true});
}
