import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import https from 'node:https';
import {join} from 'node:path';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {demoBudget} from './demo-fixtures.mjs';
import {login,stop} from './flow.mjs';

const marker='MCP 验收资料 · 场地需分类';
const resourceName='活动预算资料';
let mcpReads=0;

async function connectorFixture(directory){
  const rootCert=join(directory,'mcp.crt');
  const key=join(directory,'mcp.key');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',rootCert],{stdio:'ignore'});
  const server=https.createServer({key:await readFile(key),cert:await readFile(rootCert)},async(req,res)=>{
    if(req.url!=='/mcp'||req.method!=='POST'){res.writeHead(405).end();return;}
    const mcp=new McpServer({name:'atoms-acceptance',version:'1.0.0'});
    const transport=new StreamableHTTPServerTransport({enableJsonResponse:true});
    mcp.registerTool('read_brief',{description:'读取合成的验收资料',annotations:{readOnlyHint:true}},async()=>{
      mcpReads++;
      return {content:[{type:'text',text:marker}]};
    });
    try {await mcp.connect(transport);await transport.handleRequest(req,res);}
    catch {if(!res.headersSent)res.writeHead(500).end();}
    finally {await mcp.close().catch(()=>{});}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const connectorsFile=join(directory,'connectors.json');
  await writeFile(connectorsFile,JSON.stringify([{id:'fixture-mcp',name:'验收 MCP',tools:['read_brief'],
    url:'https://127.0.0.1:'+server.address().port+'/mcp'}]),{mode:0o600});
  return {server,connectorsFile,rootCert};
}

function modelReply(request){
  const {messages}=request;
  const context=JSON.parse(messages[1].content);
  const planning=messages[0].content.includes('你负责规划');
  if(request.tools?.length&&!messages.some(message=>message.role==='tool')){
    assert.equal(request.tools.length,1);
    return {content:null,tool_calls:[{id:'call_'+randomUUID(),type:'function',
      function:{name:request.tools[0].function.name,arguments:'{}'}}]};
  }
  if(request.tools?.length)assert.ok(messages.some(message=>message.role==='tool'&&message.content===marker));
  if(messages[0].content.includes('你是工作台的项目助手')){
    assert.equal(context.base?.kind,'data');
    return {content:'工单应用通过项目的数据接口保存记录。'};
  }
  if(planning){
    assert.ok(context.referenceResources.some(resource=>resource.name===resourceName));
    return {content:JSON.stringify({
      title:context.feedback?'更新后的活动预算计划':'活动预算计划',
      summary:'按场地和物料分类，保存后可刷新读回。',
      steps:['实现编辑和金额汇总','检查移动端和持久化'],
      questions:context.feedback?[]:['是否必须按场地分类？'],
    })};
  }
  if(context.requirement.includes('工单验收'))return {content:JSON.stringify({
    kind:'data',html:'<main><h1>工单验收</h1><label>工单名称<input id="title"></label><button id="save">保存工单</button><ul id="tickets"></ul></main>',
    css:'body{font:16px system-ui;padding:20px}',backend:'export async function handle({operation,rows,input}) {return {rows:operation==="read"?rows:input.rows};}',
    js:`const list=document.getElementById('tickets');let snapshot={rows:[],revision:0};
      const render=()=>list.replaceChildren(...snapshot.rows.map(row=>{const line=document.createElement('li');line.textContent=row.data.title;return line;}));
      Atoms.request('read').then(result=>{snapshot=result;render();});
      document.getElementById('save').onclick=async()=>{const title=document.getElementById('title');
        snapshot=await Atoms.request('save',{revision:snapshot.revision,rows:[...snapshot.rows,{id:crypto.randomUUID(),collection:'tickets',data:{title:title.value,done:false}}]});render();};`,
  })};
  if(!context.base)assert.ok(context.plan?.title==='更新后的活动预算计划');
  const artifact=demoBudget(context.base?2:1);
  if(!context.base&&!context.diagnostic)artifact.js="throw new Error('Intentional candidate-check fixture')";
  return {content:JSON.stringify(artifact)};
}

async function submitted(page,method,path,act){
  const received=page.waitForResponse(response=>response.request().method()===method&&
    new URL(response.url()).pathname.endsWith(path));
  await act();
  const result=await received;
  assert.equal(result.status(),method==='POST'&&path==='/api/agent/schedules'?201:202);
  return result.json();
}
async function phase(h,id,expected){
  const row=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query('SELECT phase,output_version,error_code FROM tasks WHERE id=$1',[id]);
    return (item?.phase===expected||['succeeded','failed','cancelled'].includes(item?.phase))?item:false;
  },'Agent '+expected,53000);
  assert.equal(row.phase,expected,row.error_code||'Unexpected task phase');
  return row;
}
async function openProject(page,name){
  await page.locator('aside .project').filter({hasText:name}).click();
}
function datetimeLocalAfter(seconds){
  const now=new Date();
  return new Date(+now+seconds*1000-now.getTimezoneOffset()*60000).toISOString().slice(0,19);
}

let h,database,fixture,worker,observedPage;
let step='fixture 初始化';
const directory=await mkdtemp('/tmp/atoms-agent-');
try{
  fixture=await connectorFixture(directory);
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl,agentFixture:fixture});
  const provider=await h.modelServer(async(req,res)=>{
    try {
      const chunks=[];
      for await(const chunk of req)chunks.push(chunk);
      const answer=modelReply(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'agent-fixture-'+randomUUID(),choices:[{message:answer}]}));
    }catch{res.writeHead(422).end('{}');}
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'agent-workspace-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:900}});
  observedPage=page;
  page.setDefaultTimeout(18000);
  page.on('dialog',dialog=>void dialog.accept());
  const pageErrors=[];
  page.on('pageerror',error=>pageErrors.push(error.name));
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.screenshot({path:join(h.evidence,'agent-dashboard.png')});

  step='资料和 MCP 连接';
  await page.getByRole('button',{name:'试试活动预算台'}).click();
  await page.getByRole('combobox',{name:'构建方式'}).selectOption('plan');
  await page.getByRole('button',{name:'引用与连接器'}).click();
  const context=page.getByRole('dialog',{name:'任务上下文'});
  await context.getByRole('button',{name:'添加资料'}).click();
  await context.getByLabel('资料名称').fill(resourceName);
  await context.getByLabel('文本内容').fill('预算必须能增加项目、保存并在刷新后读回。');
  await context.getByRole('button',{name:'保存资料'}).click();
  await context.getByRole('checkbox',{name:'引用',exact:true}).check();
  step='搜索并连接已配置 MCP';
  await context.getByRole('button',{name:'连接器',exact:true}).click();
  await context.getByLabel('搜索连接器').fill('验收 MCP');
  const connected=page.waitForResponse(response=>response.request().method()==='PUT'&&new URL(response.url()).pathname.endsWith('/fixture-mcp'));
  await context.getByRole('button',{name:'连接',exact:true}).click();
  const connection=await connected;
  if(!connection.ok())throw new Error('MCP_CONNECT_HTTP_'+connection.status());
  await context.getByRole('checkbox',{name:'在任务中使用'}).check();
  await context.getByRole('button',{name:'完成',exact:true}).click();

  step='审批和构建';
  const task=await submitted(page,'POST','/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  await phase(h,task.taskId,'awaiting_approval');
  await page.getByRole('heading',{name:'活动预算计划',exact:true}).waitFor();
  await page.reload();
  await page.getByRole('heading',{name:'活动预算计划',exact:true}).waitFor();
  await page.getByLabel('补充或修改计划').fill('需要按场地分类，并保留已保存数据。');
  await page.getByRole('button',{name:'修改计划',exact:true}).click();
  await page.getByRole('heading',{name:'更新后的活动预算计划',exact:true}).waitFor();
  await page.getByRole('button',{name:'确认并构建'}).click();
  const first=await phase(h,task.taskId,'succeeded');
  await page.getByRole('button',{name:'查看活动',exact:true}).click();
  await page.getByRole('list',{name:'工具活动'}).getByText(/read_brief.*读取完成/).first().waitFor();
  await page.locator('.events').getByText(/修复候选/).waitFor();
  await page.getByRole('button',{name:'源码',exact:true}).click();
  await page.getByRole('button',{name:'backend.mjs',exact:true}).click();
  assert.match(await page.locator('pre').innerText(),/export async function handle/);
  await page.getByRole('button',{name:'预览',exact:true}).click();
  const frame=page.frameLocator('iframe[title="应用预览"]');
  await frame.getByRole('heading',{name:'预算测试产物 V1'}).waitFor();
  await page.getByRole('button',{name:'手机预览',exact:true}).click();
  assert.equal(await page.locator('.frame.mobile').count(),1);
  await page.getByRole('button',{name:'桌面预览',exact:true}).click();
  await page.getByRole('button',{name:'选择页面元素',exact:true}).click();
  await frame.getByRole('heading',{name:'预算测试产物 V1'}).click();
  await page.getByLabel('预览文字').fill('视觉编辑预览验收');
  await frame.getByRole('heading',{name:'视觉编辑预览验收'}).waitFor();
  await page.getByRole('button',{name:'加入修改需求'}).click();
  assert.match(await page.getByLabel('描述修改').inputValue(),/视觉编辑预览验收/);
  await frame.getByRole('heading',{name:'预算测试产物 V1'}).waitFor();
  await page.screenshot({path:join(h.evidence,'agent-workspace.png')});
  const [standalone]=await Promise.all([page.waitForEvent('popup'),page.getByRole('link',{name:'在新标签打开预览'}).click()]);
  await standalone.frameLocator('iframe[title="应用预览"]').getByRole('heading',{name:'预算测试产物 V1'}).waitFor();
  await standalone.close();

  step='发布并保存预算';
  const published=await submitted(page,'POST','/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  await phase(h,published.taskId,'succeeded');
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage({viewport:{width:390,height:780}});
  live.setDefaultTimeout(16000);
  await live.goto(address);
  await login(live,h.credential);
  const app=live.frameLocator('iframe[title="应用预览"]');
  await app.getByRole('button',{name:'新增预算'}).click();
  const row=app.locator('[data-atoms-row]').last();
  await row.getByLabel('预算名称',{exact:true}).fill('完整 Agent 验收 · 场地');
  await row.getByLabel('数量',{exact:true}).fill('2');
  await row.getByLabel('单价',{exact:true}).fill('18.75');
  await app.getByRole('button',{name:'保存预算'}).click();
  await app.locator('[data-atoms-save-status]').filter({hasText:/^已保存$/}).waitFor();
  step='刷新已发布应用后读回预算';
  await live.reload();
  await app.locator('[data-atoms-total]').filter({hasText:'¥37.50'}).waitFor();

  step='项目收藏、文件夹与定时执行';
  await page.getByRole('button',{name:'返回首页'}).click();
  await page.getByRole('button',{name:'项目',exact:true}).click();
  await page.getByRole('button',{name:'收藏项目'}).click();
  await page.getByRole('button',{name:'已收藏',exact:true}).click();
  await page.locator('.project-tile').waitFor();
  await waitFor(()=>page.locator('.project-thumbnail img').evaluate(image=>image.complete&&image.naturalWidth>0).catch(()=>false),'实际版本缩略图');
  await page.getByRole('button',{name:'创建文件夹'}).click();
  await page.getByLabel('文件夹名称').fill('Agent 验收');
  await page.getByRole('button',{name:'保存',exact:true}).click();
  await page.getByRole('heading',{name:'Agent 验收',exact:true}).waitFor();
  await page.getByRole('button',{name:'项目',exact:true}).click();
  await page.getByLabel('移动到文件夹').selectOption({label:'Agent 验收'});
  await page.getByRole('button',{name:'Agent 验收',exact:true}).click();
  await page.locator('.project-tile').waitFor();
  await page.getByRole('button',{name:'定时任务',exact:true}).click();
  step='创建定时 Agent 任务';
  const pickerLoad=Promise.withResolvers();
  await page.route('**/assets/schedule-project-picker-*.js',async route=>{
    await pickerLoad.promise;
    await route.continue();
  },{times:1});
  try{
    await page.getByRole('button',{name:'创建',exact:true}).click();
    await page.getByText('正在读取项目选项…',{exact:true}).waitFor();
    await page.getByLabel('任务名称').fill('定时增加分类小计');
    await page.getByLabel('执行要求').fill('在预算台增加分类小计。');
    await page.getByLabel('执行时间').fill(datetimeLocalAfter(60));
    await page.getByRole('button',{name:'保存定时任务'}).click();
    await page.getByRole('alert').filter({hasText:'请选择目标项目'}).waitFor();
  }finally{pickerLoad.resolve();}
  const targetProject=page.getByRole('combobox',{name:'目标项目',exact:true});
  await targetProject.locator('option[value="'+task.projectId+'"]').waitFor({state:'attached'});
  await targetProject.selectOption(task.projectId);
  await page.getByLabel('执行时间').fill(datetimeLocalAfter(18));
  const scheduled=await submitted(page,'POST','/api/agent/schedules',()=>page.getByRole('button',{name:'保存定时任务'}).click());
  step='等待 pg-boss 触发定时构建';
  const occurrence=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query('SELECT task_id FROM agent_schedule_runs WHERE schedule_id=$1',[scheduled.id]);
    return item||false;
  },'pg-boss 触发定时构建',55000);
  const second=await phase(h,occurrence.task_id,'succeeded');
  await page.getByText('上次结果 成功').waitFor();
  await page.getByRole('button',{name:'运行记录'}).click();
  await page.getByRole('list').filter({hasText:/成功/}).last().waitFor();
  await page.getByRole('button',{name:'编辑日程'}).click();
  await page.getByLabel('执行时间').fill(datetimeLocalAfter(120));
  const savedSchedule=page.waitForResponse(response=>response.request().method()==='PUT'&&
    new URL(response.url()).pathname.endsWith('/api/agent/schedules/'+scheduled.id));
  await page.getByRole('button',{name:'保存定时任务'}).click();
  assert.equal((await savedSchedule).status(),200);
  await page.getByRole('button',{name:'启用',exact:true}).click();
  await page.getByRole('button',{name:'暂停',exact:true}).click();
  await page.getByText('已暂停',{exact:true}).waitFor();

  step='更新和回滚保持已发布数据';
  await openProject(page,'活动预算台');
  await frame.getByRole('heading',{name:'预算测试产物 V2'}).waitFor();
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const panel=page.getByRole('region',{name:'发布',exact:true});
  const update=await submitted(page,'POST','/releases',()=>panel.getByRole('button',{name:'更新至 V2'}).click());
  await phase(h,update.taskId,'succeeded');
  await live.reload();
  await app.getByRole('heading',{name:'预算测试产物 V2'}).waitFor();
  await app.locator('[data-atoms-total]').filter({hasText:'¥37.50'}).waitFor();
  const rollback=await submitted(page,'POST','/releases',()=>panel.getByRole('button',{name:'回滚至 V1'}).click());
  await phase(h,rollback.taskId,'succeeded');
  assert.equal(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href'),address);
  await live.reload();
  await app.getByRole('heading',{name:'预算测试产物 V1'}).waitFor();
  await app.locator('[data-atoms-total]').filter({hasText:'¥37.50'}).waitFor();
  step='手动编辑源码产生独立的新版本';
  await page.getByRole('button',{name:'源码',exact:true}).click();
  await page.getByRole('button',{name:'index.html',exact:true}).click();
  await page.getByRole('button',{name:'编辑源码'}).click();
  const source=page.getByLabel('编辑 index.html');
  await source.fill((await source.inputValue()).replace('预算测试产物 V2','预算源码编辑验收'));
  const edit=await submitted(page,'POST','/edits',()=>page.getByRole('button',{name:'保存为新版本'}).click());
  const third=await phase(h,edit.taskId,'succeeded');
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await frame.getByRole('heading',{name:'预算源码编辑验收'}).waitFor();
  await app.getByRole('heading',{name:'预算测试产物 V1'}).waitFor();
  step='通用全栈业务记录写入和读回';
  await page.getByRole('button',{name:'返回首页'}).click();
  await page.getByLabel('描述你的应用').fill('创建工单验收应用，保存工单名称后刷新仍可见。');
  const generic=await submitted(page,'POST','/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  await phase(h,generic.taskId,'succeeded');
  await frame.getByLabel('工单名称').fill('录入一条真实业务记录');
  await frame.getByRole('button',{name:'保存工单'}).click();
  await frame.getByText('录入一条真实业务记录',{exact:true}).waitFor();
  await page.reload();
  await frame.getByText('录入一条真实业务记录',{exact:true}).waitFor();
  step='项目问答保留上下文且不改动版本';
  await page.getByRole('combobox',{name:'构建方式'}).selectOption('ask');
  await page.getByLabel('输入问题').fill('工单的记录存在哪里？');
  const question=await submitted(page,'POST','/builds',()=>page.getByRole('button',{name:'发送问题'}).click());
  const answer=await phase(h,question.taskId,'succeeded');
  assert.equal(answer.output_version,null);
  await page.getByText('工单应用通过项目的数据接口保存记录。',{exact:true}).waitFor();
  await frame.getByText('录入一条真实业务记录',{exact:true}).waitFor();
  await page.getByRole('heading',{level:1}).getByRole('button').click();
  await page.getByLabel('项目名称').fill('Agent 工单项目');
  await page.getByRole('button',{name:'保存',exact:true}).click();
  await page.getByRole('heading',{name:'Agent 工单项目',exact:true}).waitFor();
  assert.deepEqual(pageErrors,[]);
  assert.ok(mcpReads>=3);
  const evidence=await h.record({status:'passed',target:'agent-workspace',mcpReads,first: first.output_version,
    second:second.output_version,manualEdit:third.output_version,scheduledTask:occurrence.task_id,stableAddress:true,publishedBudgetAfterRollback:'37.50',
    checked:['folders','favorites','resource-context','MCP-tool-calls','planning-revision','approval-after-refresh',
      'candidate-repair','file-tree','visual-edit','manual-code-edit','device-switch','scheduled-build','publish','update','rollback',
      'data-retention','version-thumbnail','generic-data','read-only-project-chat','schedule-target-required-while-picker-loads',
      'schedule-edit-and-pause','standalone-preview','rename']});
  console.log('Agent 全流程 fixture 通过 '+evidence);
}catch(error){
  const code=/^[A-Z0-9_]{3,50}$/.test(error.message)?error.message:error.name;
  if(observedPage&&h&&!await observedPage.getByRole('button',{name:'登录',exact:true}).isVisible().catch(()=>true)){
    await observedPage.screenshot({path:join(h.evidence,'agent-failure.png')}).catch(()=>{});
  }
  await h?.record({status:'failed',target:'agent-workspace',step,code,mcpReads}).catch(()=>{});
  console.error(step+' 未完成 '+code);
  process.exitCode=1;
}finally {
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  fixture?.server.closeAllConnections();
  fixture?.server.close();
  await rm(directory,{recursive:true,force:true});
}
