import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import sharp from 'sharp';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';

const inventory='库存台账';
const budget='活动预算台';
const checklist='应用上线清单';
const temperature='温度换算器';
const trialItem='试用展板';
const realItem='已保存物料';
const releaseItem='线上库存记录';
const gallery=page=>page.getByRole('region',{name:'模板库'});
const preview=page=>page.frameLocator('iframe[title="应用预览"]');
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});

async function accepted(page,endpoint,button,expected=202){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(endpoint)),button.click()]);
  if(response.status()!==expected)throw Error('TEMPLATE_HTTP_'+response.status());
  return response.json();
}
async function ready(h,task){
  const result=await waitFor(async()=>{
    const {rows:[row]}=await h.pool.query('SELECT phase,error_code,output_version FROM tasks WHERE id=$1',[task]);
    if(row?.phase==='failed')throw Error(row.error_code||'TEMPLATE_BUILD_FAILED');
    return row?.phase==='succeeded'?row:false;
  },'模板构建或发布终态',88000);
  return result.output_version;
}
async function browse(page){
  await page.getByRole('button',{name:'资源',exact:true}).click();
  await page.getByRole('button',{name:'模板',exact:true}).click();
}
function card(page,name){return gallery(page).getByRole('button',{name:'预览 '+name,exact:true});}
async function openTrial(page,id,name){
  const result=await accepted(page,'/templates/'+id+'/trials',card(page,name),201);
  await dialog(page,name).frameLocator('iframe[title="应用预览"]').getByRole('heading',{name,exact:true}).waitFor();
  return result;
}
async function closeTrial(page,name){
  await dialog(page,name).getByRole('button',{name:'关闭模板预览',exact:true}).click();
  await dialog(page,name).waitFor({state:'detached'});
}
async function shot(h,page,id){
  await preview(page).locator('html').evaluate(()=>window.scrollTo(0,0));
  const bytes=await page.locator('iframe[title="应用预览"]').screenshot();
  await sharp(bytes).resize(640,360,{fit:'cover',position:'north'}).webp({quality:85}).toFile(join(h.evidence,'cover-'+id+'.webp'));
}
async function addStock(frame,sku,name){
  await frame.getByLabel('物料编号',{exact:true}).fill(sku);
  await frame.getByLabel('物料名称',{exact:true}).fill(name);
  await frame.getByLabel('库存数量',{exact:true}).fill('8');
  await frame.getByLabel('补货阈值',{exact:true}).fill('10');
  await frame.getByRole('button',{name:'保存物料',exact:true}).click();
  await frame.getByText(name,{exact:true}).waitFor();
}

let h,database,worker,step='空工作区显示可搜索和收藏的模板库';
const checked=[],evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  worker=await h.worker({});
  const page=await h.browser.newPage({viewport:{width:902,height:960},acceptDownloads:true});
  page.setDefaultTimeout(18000);
  page.on('dialog',item=>void item.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  await card(page,inventory).waitFor();
  await browse(page);
  const library=gallery(page);
  await library.getByRole('button',{name:'运营管理',exact:true}).click();
  assert.equal(await library.locator('.starter-tile').count(),2);
  await library.getByRole('button',{name:'全部',exact:true}).click();
  await library.getByLabel('搜索模板').fill('温度');
  assert.equal(await library.locator('.starter-tile').count(),1);
  await library.getByLabel('搜索模板').fill('');
  await library.getByRole('button',{name:'收藏 '+inventory,exact:true}).click();
  await library.getByRole('button',{name:'取消收藏 '+inventory,exact:true}).waitFor();
  await page.reload();
  await page.getByRole('button',{name:'模板',exact:true}).click();
  await library.getByRole('button',{name:'已收藏',exact:true}).click();
  assert.equal(await library.locator('.starter-tile').count(),1);
  await card(page,inventory).waitFor();
  await library.getByRole('button',{name:'已收藏',exact:true}).click();
  checked.push('empty-workspace-shows-a-real-template-catalog','catalog-category-search-and-durable-bookmarks');

  step='用真实浏览器操作换算、清单及预算试用';
  await openTrial(page,'temperature',temperature);
  await preview(page).getByLabel('摄氏温度',{exact:true}).fill('24.5');
  await preview(page).getByRole('button',{name:'换算',exact:true}).click();
  await preview(page).getByText('76.1 °F',{exact:true}).waitFor();
  await shot(h,page,'temperature');
  await closeTrial(page,temperature);

  await openTrial(page,'checklist',checklist);
  await preview(page).getByRole('checkbox',{name:'试用桌面与手机预览'}).check();
  await preview(page).getByText('1 / 6',{exact:true}).waitFor();
  await shot(h,page,'checklist');
  await closeTrial(page,checklist);

  await openTrial(page,'budget',budget);
  await preview(page).getByRole('button',{name:'新增预算',exact:true}).click();
  const item=preview(page).locator('[data-atoms-row]').first();
  await item.getByLabel('预算名称',{exact:true}).fill('场地租赁');
  await item.getByLabel('分类',{exact:true}).fill('活动场地');
  await item.getByLabel('数量',{exact:true}).fill('2');
  await item.getByLabel('单价',{exact:true}).fill('130.25');
  await preview(page).getByRole('button',{name:'保存预算',exact:true}).click();
  await preview(page).getByRole('status').filter({hasText:'已保存'}).waitFor();
  await preview(page).locator('[data-atoms-total]').filter({hasText:/^¥260\.50$/}).waitFor();
  await shot(h,page,'budget');
  await closeTrial(page,budget);
  checked.push('temperature-template-runs-in-an-isolated-interactive-frame','checklist-toggle-and-budget-save-use-the-trial-backend');

  step='试用与独立项目分离，且试用无法被另一会话复用';
  const trial=await openTrial(page,'inventory',inventory);
  await addStock(preview(page),'TRIAL-1',trialItem);
  await shot(h,page,'inventory');
  const other=await h.browser.newPage();
  await other.goto(h.origin);
  await login(other,h.credential);
  const denied=await other.evaluate(async id=>(await fetch('/api/template-trials/'+id+'/requests',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operation:'read'}),
  })).status,trial.trialId);
  assert.equal(denied,410);
  await dialog(page,inventory).getByLabel('项目名称',{exact:true}).fill('模板创建的库存项目');
  const created=await accepted(page,'/templates/inventory/projects',dialog(page,inventory).getByRole('button',{name:'使用模板',exact:true}));
  evidence.project=created.projectId;
  evidence.version=await ready(h,created.taskId);
  await page.getByRole('complementary',{name:'模板来源'}).getByText('模板 库存台账',{exact:true}).waitFor();
  await preview(page).getByRole('heading',{name:inventory,exact:true}).waitFor();
  await preview(page).getByText('还没有登记物料。',{exact:true}).waitFor();
  assert.equal(await preview(page).getByText(trialItem,{exact:true}).count(),0);
  await waitFor(async()=>(await h.pool.query('SELECT 1 FROM template_trials WHERE id=$1',[trial.trialId])).rowCount===0,'关闭模板试用后清理数据');
  const {rows:[call]}=await h.pool.query('SELECT EXISTS(SELECT 1 FROM model_calls WHERE task_id=$1) AS called',[created.taskId]);
  assert.equal(call.called,false);
  checked.push('trial-rows-are-session-scoped-and-cleaned-on-close','template-creates-and-builds-a-real-version-with-no-model-call',
    'new-project-keeps-origin-but-does-not-copy-trial-data');

  step='新建项目在独立发布地址上使用真实数据';
  await addStock(preview(page),'DEV-1',realItem);
  const release=await accepted(page,'/releases',page.getByRole('button',{name:'发布此版本',exact:true}));
  await ready(h,release.taskId);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  await other.goto(address);
  await login(other,h.credential);
  await preview(other).getByText('还没有登记物料。',{exact:true}).waitFor();
  assert.equal(await preview(other).getByText(realItem,{exact:true}).count(),0);
  await addStock(preview(other),'LIVE-1',releaseItem);
  await other.reload();
  await preview(other).getByText(releaseItem,{exact:true}).waitFor();
  checked.push('template-project-publishes-a-real-app-with-independent-persistent-data');

  step='将模板项目作为 Agent 的正常迭代起点';
  await stop(worker);
  const provider=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const context=JSON.parse(input.messages[1].content);
    assert.equal(context.base.kind,'data');
    assert.ok(context.base.workspace.tables.inventory);
    const content=JSON.stringify({changes:{files:{'index.html':{replace:[{before:'<h1>库存台账</h1>',after:'<h1>活动物资台账</h1>'}]}}}});
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'template-edit-'+randomUUID(),choices:[{message:{content}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'template-edit-fixture'});
  await page.locator('#change').fill('将库存台账标题改为活动物资台账');
  const modified=await accepted(page,'/builds',page.getByRole('button',{name:'提交需求',exact:true}));
  evidence.modified=await ready(h,modified.taskId);
  await preview(page).getByRole('heading',{name:'活动物资台账',exact:true}).waitFor();
  await preview(page).getByText(realItem,{exact:true}).waitFor();
  await preview(other).getByRole('heading',{name:inventory,exact:true}).waitFor();
  checked.push('agent-can-iterate-from-template-source-and-keep-existing-records','unpublished-template-project-edit-keeps-the-live-version');

  step='预算模板新建项目并通过标准候选检查';
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await browse(page);
  await openTrial(page,'budget',budget);
  const budgetProject=await accepted(page,'/templates/budget/projects',dialog(page,budget).getByRole('button',{name:'使用模板',exact:true}));
  evidence.budget=await ready(h,budgetProject.taskId);
  await preview(page).getByRole('heading',{name:budget,exact:true}).waitFor();
  await page.setViewportSize({width:390,height:850});
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await browse(page);
  await card(page,budget).waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
  await page.screenshot({path:join(h.evidence,'templates-mobile.png')});
  checked.push('budget-template-builds-with-the-existing-budget-contract','mobile-catalog-remains-usable-without-horizontal-overflow');

  const report=await h.record({target:'starter-templates',status:'passed',checked,evidence,notCovered:['real-model','production-runsc']});
  console.log('模板库验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({target:'starter-templates',status:'failed',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/starter-templates\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
