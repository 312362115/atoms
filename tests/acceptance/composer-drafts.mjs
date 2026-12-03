import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHarness} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login} from './flow.mjs';

const homePrompt='制作草稿验收预算应用';
const promptA='项目 A 尚未提交的问题';
const promptB='项目 B 独立草稿';
const sourceName='首条需求资料.txt';
const otherName='项目 A 资料.txt';
const connector='draft-fixture';
const checked=[];
let database,h,temporary,step='初始化独立工作台';

const attachment=(page,name)=>page.getByRole('list',{name:'本次引用资料'}).getByText(name,{exact:true});
const upload=(page,name)=>page.getByLabel('上传附件',{exact:true}).setInputFiles({
  name,mimeType:'text/plain',buffer:Buffer.from('用于区分两个草稿作用域的测试资料。'),
});
async function panel(page){
  await page.getByRole('button',{name:/引用与连接器/}).click();
  const dialog=page.getByRole('dialog',{name:'任务上下文'});
  await dialog.getByRole('button',{name:'连接器',exact:true}).click();
  return dialog;
}

try{
  temporary=await mkdtemp('/tmp/atoms-composer-drafts-');
  const connectorsFile=join(temporary,'connectors.json');
  await writeFile(connectorsFile,JSON.stringify([{id:connector,name:'草稿验收连接器',url:'https://127.0.0.1:1/mcp',tools:['read_brief']}]));
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl,agentFixture:{connectorsFile}});
  const {rows:projects}=await h.pool.query("INSERT INTO projects(id,account_id,name) VALUES "+
    "(gen_random_uuid(),1,'草稿测试项目 A'),(gen_random_uuid(),1,'草稿测试项目 B') RETURNING id,name");
  await h.pool.query('INSERT INTO agent_connectors(account_id,connector_id) VALUES(1,$1)',[connector]);
  const page=await h.browser.newPage({viewport:{width:1320,height:850}});
  page.setDefaultTimeout(15000);
  await page.goto(h.origin);
  await login(page,h.credential);
  const mode=page.getByRole('combobox',{name:'构建方式',exact:true});
  const homeInput=page.getByLabel('描述你的应用');
  async function openProject(project){
    await page.getByRole('button',{name:'项目',exact:true}).click();
    await page.locator('.project-tile').filter({hasText:project.name}).click();
    await page.waitForURL(url=>url.searchParams.get('project')===project.id);
  }

  step='首页草稿引用附件和连接器，跨资源页面保留';
  await homeInput.fill(homePrompt);
  await mode.selectOption('plan');
  await upload(page,sourceName);
  await attachment(page,sourceName).waitFor();
  let dialog=await panel(page);
  const checkbox=()=>dialog.getByRole('listitem').filter({hasText:'草稿验收连接器'}).getByRole('checkbox',{name:'在任务中使用'});
  await checkbox().check();
  await dialog.getByRole('button',{name:'完成',exact:true}).click();
  await page.getByRole('button',{name:'资源',exact:true}).click();
  await page.getByRole('button',{name:'首页',exact:true}).click();
  assert.equal(await homeInput.inputValue(),homePrompt);
  assert.equal(await mode.inputValue(),'plan');
  await attachment(page,sourceName).waitFor();
  checked.push('homepage-draft-and-references-survive-resource-navigation');

  step='项目草稿相互隔离并跨浏览器历史、窄屏切换和刷新保留';
  const [a,b]=projects;
  await openProject(a);
  assert.equal(await page.getByLabel('描述修改').inputValue(),'');
  await mode.selectOption('ask');
  await page.getByLabel('输入问题').fill(promptA);
  await upload(page,otherName);
  await attachment(page,otherName).waitFor();
  assert.equal(await attachment(page,sourceName).count(),0);
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  assert.equal(await homeInput.inputValue(),homePrompt);
  await openProject(b);
  assert.equal(await mode.inputValue(),'build');
  await page.getByLabel('描述修改').fill(promptB);
  await page.goBack();
  await page.getByRole('heading',{name:'项目',exact:true}).waitFor();
  await openProject(a);
  await page.reload();
  assert.equal(await page.getByLabel('输入问题').inputValue(),promptA);
  await attachment(page,otherName).waitFor();
  await page.setViewportSize({width:390,height:850});
  await page.getByRole('button',{name:'应用与源码',exact:true}).click();
  await page.getByRole('button',{name:'对话',exact:true}).click();
  assert.equal(await page.getByLabel('输入问题').inputValue(),promptA);
  await page.screenshot({path:join(h.evidence,'composer-draft-mobile.png')});
  await page.setViewportSize({width:1320,height:850});
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await openProject(b);
  assert.equal(await page.getByLabel('描述修改').inputValue(),promptB);
  assert.equal(await attachment(page,otherName).count(),0);
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await page.reload();
  assert.equal(await homeInput.inputValue(),homePrompt);
  assert.equal(await mode.inputValue(),'plan');
  await attachment(page,sourceName).waitFor();
  dialog=await panel(page);
  assert.equal(await checkbox().isChecked(),true);
  await dialog.getByRole('button',{name:'完成',exact:true}).click();
  checked.push('project-and-home-drafts-do-not-mix','mobile-tabs-history-and-reload-preserve-drafts-and-references',
    'workflow-and-connector-selection-survive-a-reload');

  step='提交响应丢失后刷新并继续同一个任务';
  let accepted,key;
  const cookie=(await page.context().cookies(h.origin)).find(item=>item.name==='__Host-atoms-session');
  assert.ok(cookie?.secure);
  const pattern='**/api/projects';
  await page.route(pattern,async route=>{
    try{
      const request=route.request();
      key=request.headers()['idempotency-key'];
      const reply=await h.requestLocalHttps(h.origin,'/api/projects',{body:request.postDataJSON(),
        headers:{'Idempotency-Key':key,Cookie:cookie.name+'='+cookie.value}});
      assert.equal(reply.status,202);
      accepted=JSON.parse(reply.body);
    }finally{await route.abort('failed');}
  },{times:1});
  await page.getByRole('button',{name:'开始构建',exact:true}).click();
  await page.getByRole('alert').waitFor();
  assert.ok(accepted&&key);
  await page.reload();
  assert.equal(await homeInput.inputValue(),homePrompt);
  const [replayed]=await Promise.all([
    page.waitForResponse(reply=>reply.request().method()==='POST'&&new URL(reply.url()).pathname==='/api/projects'),
    page.getByRole('button',{name:'开始构建',exact:true}).click(),
  ]);
  assert.equal(replayed.status(),202);
  assert.equal(replayed.request().headers()['idempotency-key'],key);
  assert.deepEqual(await replayed.json(),accepted);
  const {rows:[count]}=await h.pool.query('SELECT count(*)::int AS total FROM tasks WHERE prompt=$1',[homePrompt]);
  assert.equal(count.total,1);
  await page.waitForURL(url=>url.searchParams.get('project')===accepted.projectId);
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  assert.equal(await homeInput.inputValue(),'');
  assert.equal(await attachment(page,sourceName).count(),0);
  await openProject(b);
  assert.equal(await page.getByLabel('描述修改').inputValue(),promptB);
  checked.push('lost-response-reload-reuses-the-original-request-without-duplicate-task',
    'successful-submission-clears-only-the-originating-draft');

  step='退出后清理同一标签页的草稿';
  await page.getByRole('button',{name:'退出',exact:true}).click();
  await page.getByRole('button',{name:'登录',exact:true}).waitFor();
  await login(page,h.credential);
  assert.equal(await page.getByLabel('描述修改').inputValue(),'');
  checked.push('sign-out-clears-tab-drafts');
  const report=await h.record({status:'passed',target:'composer-drafts',checked,evidence:{projectA:a.id,projectB:b.id,acceptedTask:accepted.taskId},
    notCovered:['external-model','production-systemd','production-runsc']});
  console.log('需求草稿验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'composer-drafts',step,checked,reason}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/composer-drafts\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  await h?.destroy();
  await database?.cleanup();
  if(temporary)await rm(temporary,{recursive:true,force:true});
}
