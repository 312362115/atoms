import assert from 'node:assert/strict';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {budgetFixture} from './fixture.mjs';
import {login} from './flow.mjs';

const app=page=>page.frameLocator('iframe[title="应用预览"]');
const field=page=>app(page).getByRole('textbox',{name:'预算名称',exact:true});
const notice=page=>page.getByRole('status').filter({hasText:'线上版本已切换'});
const load=page=>page.getByRole('button',{name:'加载线上版本',exact:true});
const heading=(page,n)=>app(page).getByRole('heading',{name:'预算集成样本 '+n,exact:true});
const checked=[];
let database,h,step='准备独立工作台和已发布应用';

async function submit(page,path,click){
  const [response]=await Promise.all([page.waitForResponse(value=>value.request().method()==='POST'&&
    new URL(value.url()).pathname.endsWith(path)),click()]);
  assert.equal(response.status(),202);
  return response.json();
}
async function output(taskId){
  const task=await waitFor(async()=> (await h.pool.query("SELECT phase,output_version,error_code FROM tasks WHERE id=$1 "+
    "AND phase IN ('succeeded','failed','cancelled')",[taskId])).rows[0]||false,'发布验收任务完成',40000);
  assert.equal(task.phase,'succeeded',task.error_code);
  return task.output_version;
}

try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  let modelCalls=0;
  const model=await h.modelServer(async(req,res)=>{
    for await(const _chunk of req){}
    res.writeHead(200,{'Content-Type':'application/json'})
      .end(JSON.stringify({choices:[{message:{content:JSON.stringify(budgetFixture(++modelCalls))}}]}));
  });
  await h.worker({OPENAI_MODEL:'published-update-fixture',OPENAI_BASE_URL:model});
  const studio=await h.browser.newPage({viewport:{width:1360,height:900}});
  studio.setDefaultTimeout(20000);
  studio.on('dialog',dialog=>void dialog.accept());
  await studio.goto(h.origin);
  await login(studio,h.credential);
  await studio.getByLabel('描述你的应用').fill('预算台线上版本提示验收');
  const project=await submit(studio,'/api/projects',()=>studio.getByRole('button',{name:'开始构建',exact:true}).click());
  const v1=await output(project.taskId);
  await heading(studio,1).waitFor();
  async function publish(){
    const receipt=await submit(studio,'/releases',()=>studio.getByRole('button',{name:'发布此版本',exact:true}).click());
    return output(receipt.taskId);
  }
  assert.equal(await publish(),v1);
  const link=studio.getByRole('link',{name:'打开线上应用',exact:true});
  await link.waitFor();
  const address=await link.getAttribute('href');
  const live=await h.browser.newPage({viewport:{width:390,height:840}});
  live.setDefaultTimeout(17000);
  await live.goto(address);
  await login(live,h.credential);
  await heading(live,1).waitFor();
  await field(live).fill('原已保存的预算');
  await app(live).getByRole('button',{name:'保存预算',exact:true}).click();
  await app(live).getByText('已保存',{exact:true}).waitFor();
  await field(live).fill('尚未保存的编辑');

  step='发布更新后保留旧页面及未经保存的编辑';
  await studio.bringToFront();
  await studio.getByLabel('描述修改').fill('更新线上预算台标题');
  const revised=await submit(studio,'/builds',()=>studio.getByRole('button',{name:'提交需求',exact:true}).click());
  const v2=await output(revised.taskId);
  await heading(studio,2).waitFor();
  assert.equal(await publish(),v2);
  await live.bringToFront();
  await notice(live).waitFor();
  await heading(live,1).waitFor();
  assert.equal(await field(live).inputValue(),'尚未保存的编辑');
  await live.screenshot({path:join(h.evidence,'release-refresh-mobile.png')});
  checked.push('online-publication-notice-preserves-existing-frame-and-unsaved-fields');

  step='拒绝旧版写入，加载失败保留编辑并可重试';
  await app(live).getByRole('button',{name:'保存预算',exact:true}).click();
  await app(live).getByText('版本已变化，请刷新',{exact:true}).waitFor();
  const {rows:[old]}=await h.pool.query("SELECT revision,rows FROM app_data WHERE project_id=$1 AND environment='published'",[project.projectId]);
  assert.equal(old.revision,1);
  assert.deepEqual(old.rows.map(row=>row.name),['原已保存的预算']);
  await live.route(url=>url.pathname==='/api/live',route=>route.abort('failed'),{times:1});
  await load(live).click();
  await live.getByRole('button',{name:'重试',exact:true}).waitFor();
  await heading(live,1).waitFor();
  assert.equal(await field(live).inputValue(),'尚未保存的编辑');
  await load(live).click();
  await heading(live,2).waitFor();
  await app(live).getByText('原已保存的预算',{exact:true}).waitFor();
  assert.equal(live.url(),new URL(address).href);
  await notice(live).waitFor({state:'hidden'});
  checked.push('stale-release-write-cannot-overwrite-live-data','explicit-retry-reloads-version-at-same-https-address',
    'failed-version-load-keeps-unsaved-fields');

  step='回滚、下线和重新发布在已打开的页面生效';
  await studio.bringToFront();
  await studio.getByRole('button',{name:'历史',exact:true}).click();
  const rolledBack=await submit(studio,'/releases',()=>studio.getByRole('button',{name:'回滚线上',exact:true}).click());
  assert.equal(await output(rolledBack.taskId),v1);
  await live.bringToFront();
  await notice(live).waitFor();
  await heading(live,2).waitFor();
  await load(live).click();
  await heading(live,1).waitFor();
  await app(live).getByText('原已保存的预算',{exact:true}).waitFor();
  await studio.bringToFront();
  await studio.getByRole('button',{name:'历史',exact:true}).click();
  const unpublished=await submit(studio,'/releases',()=>studio.getByRole('button',{name:'下线应用',exact:true}).click());
  assert.equal(await output(unpublished.taskId),null);
  await live.bringToFront();
  await live.getByText('应用尚未发布',{exact:true}).waitFor();
  assert.equal(await live.locator('iframe[title="应用预览"]').count(),0);
  await studio.bringToFront();
  await studio.getByRole('button',{name:'预览',exact:true}).click();
  assert.equal(await publish(),v2);
  assert.equal(await link.getAttribute('href'),address);
  await live.bringToFront();
  await heading(live,2).waitFor();
  await app(live).getByText('原已保存的预算',{exact:true}).waitFor();
  checked.push('rollback-is-offered-at-the-existing-address','unpublished-app-is-removed-from-open-tabs',
    'republishing-recovers-the-open-tab-and-saved-budget');
  const report=await h.record({status:'passed',target:'published-release-refresh',checked,evidence:{project:project.projectId,v1,v2,
    preservedRevision:old.revision,modelCalls},notCovered:['real-model','production-runsc','production-https']});
  console.log('发布应用版本切换验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'published-release-refresh',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/release-refresh\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  await h?.destroy();
  await database?.cleanup();
}
