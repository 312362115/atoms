import assert from 'node:assert/strict';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {demoBudget} from './demo-fixtures.mjs';
import {login,stop} from './flow.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';

const path='/api/agent/operations';
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
const modelRespond=Promise.withResolvers();
const modelReceived=Promise.withResolvers();
const checked=[];
let database,h,worker,step='准备独立工作台';
async function submit(page,path,action){
  const [reply]=await Promise.all([page.waitForResponse(result=>new URL(result.url()).pathname.endsWith(path)&&
    result.request().method()==='POST'),action()]);
  assert.equal(reply.status(),202);
  return reply.json();
}
async function snapshot(page){
  return page.evaluate(async pathname=>{
    const reply=await fetch(pathname);
    return {status:reply.status,body:await reply.json()};
  },path);
}

try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  assert.equal((await h.requestLocalHttps(h.origin,path)).status,401);
  assert.equal((await h.requestLocalHttps(h.origin,'/health/ready')).status,200);
  const page=await h.browser.newPage({viewport:{width:1320,height:850}});
  page.setDefaultTimeout(18000);
  page.on('dialog',message=>void message.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByRole('button',{name:'试试活动预算台',exact:true}).click();
  const task=await submit(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click());
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  const open=page.getByRole('button',{name:'运行状态',exact:true});
  await open.click();
  const dialog=page.getByRole('dialog',{name:'运行状态',exact:true});
  const metric=(label,amount)=>dialog.locator('dl > div').filter({has:page.getByText(label,{exact:true})})
    .getByText(amount,{exact:true});
  await dialog.getByRole('status').filter({hasText:'暂无可调度 Worker'}).waitFor();
  await metric('等待执行','1').waitFor();
  const waiting=await snapshot(page);
  assert.equal(waiting.status,200);
  assert.equal(waiting.body.queue.queued,1);
  assert.ok(waiting.body.queue.oldest_queued_seconds>=0);
  assert.equal(waiting.body.queue.running,0);
  assert.equal(waiting.body.workers.online,0);
  checked.push('operation-status-requires-a-workspace-session','queued-build-remains-visible-without-a-worker');

  step='核对 Runner 实际执行位占用';
  const probe={artifact:{kind:'data',backend:"export async function handle({rows}){await new Promise(resolve=>setTimeout(resolve,2200));return {rows};}"},
    operation:'read',rows:[],input:{}};
  const active=Promise.all([h.probeRunner(probe),h.probeRunner(probe)]);
  const observed=await waitFor(async()=>{
    const probe=await snapshot(page);
    return probe.body.runner?.active>=2?probe.body.runner:false;
  },'Runner 占用多个执行位',10000);
  assert.equal(observed.limit,5);
  assert.equal(observed.check_limit,2);
  const replies=await active;
  assert.ok(replies.every(reply=>reply.status===200));
  checked.push('runtime-capacity-probe-reads-actual-runner-slot-state');

  step='Worker 开始调度并更新浏览器中的队列';
  const base=await h.modelServer(async(req,res)=>{
    for await(const _chunk of req){}
    modelReceived.resolve();
    await modelRespond.promise;
    if(!res.destroyed)res.writeHead(200,{'Content-Type':'application/json'})
      .end(JSON.stringify({choices:[{message:{content:JSON.stringify(demoBudget(1))}}]}));
  });
  worker=await h.worker({OPENAI_MODEL:'fixture-operation-status',OPENAI_BASE_URL:base});
  await dialog.getByRole('status').filter({hasText:'可调度 Worker 1 个'}).waitFor();
  await modelReceived.promise;
  await metric('等待执行','0').waitFor();
  await metric('执行中','1').waitFor();
  await page.setViewportSize({width:390,height:840});
  assert.equal(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth),true);
  await dialog.screenshot({path:join(h.evidence,'operation-status-mobile.png')});
  await page.setViewportSize({width:1320,height:850});
  modelRespond.resolve();
  await metric('执行中','0').waitFor();
  await dialog.getByRole('button',{name:'关闭',exact:true}).click();
  await waitFor(()=>open.evaluate(node=>node===document.activeElement),'运行状态入口重获焦点');
  checked.push('worker-activity-and-claimed-task-update-in-chromium','mobile-dialog-fits-and-restores-focus');

  step='发布后停止 Worker，核对已发布应用仍可读写';
  await page.goto(h.origin+'/?project='+task.projectId);
  await frame(page).getByRole('heading',{name:'预算测试产物 V1',exact:true}).waitFor();
  await submit(page,'/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click());
  const link=page.getByRole('link',{name:'打开线上应用',exact:true});
  await link.waitFor();
  const live=await h.browser.newPage();
  await live.goto(await link.getAttribute('href'));
  await login(live,h.credential);
  assert.equal((await snapshot(live)).status,404);
  await stop(worker,'SIGKILL');
  worker=null;
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await open.click();
  await dialog.getByRole('status').filter({hasText:'暂无可调度 Worker'}).waitFor({timeout:20000});
  assert.equal((await h.requestLocalHttps(h.origin,'/health/ready')).status,200);
  const embedded=frame(live);
  await embedded.locator('[data-atoms-add]').click();
  await embedded.locator('[data-atoms-field="name"]').fill('Worker 停机后的线上记录');
  await embedded.locator('[data-atoms-field="unitPrice"]').fill('60');
  await embedded.getByRole('button',{name:'保存预算',exact:true}).click();
  await embedded.getByText('已保存',{exact:true}).waitFor();
  await live.reload();
  await embedded.getByRole('heading',{name:'预算测试产物 V1',exact:true}).waitFor();
  await waitFor(()=>embedded.locator('[data-atoms-field="name"]').evaluateAll(inputs=>
    inputs.some(input=>input.value==='Worker 停机后的线上记录')),'线上记录刷新读回');
  checked.push('worker-lease-expires-after-force-stop-while-api-remains-ready',
    'published-application-session-cannot-access-workbench-operations-and-still-can-save');
  const report=await h.record({status:'passed',target:'operation-status',checked,
    evidence:{queuedTask:task.taskId,maximumRunnerSlots:observed.limit,observedOccupiedSlots:observed.active},
    notCovered:['production-host','production-runsc','external-observability-system']});
  console.log('工作台运行状态验收通过 '+report);
}catch(error){
  const failure=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'operation-status',checked,step,reason:failure}).catch(()=>{});
  console.error(step+' 未通过 '+failure+' '+(error.stack?.match(/operation-status\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  modelRespond.resolve();
  await h?.destroy();
  await database?.cleanup();
}
