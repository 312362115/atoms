import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {parse} from 'csv-parse/sync';
import {stringify} from 'csv-stringify/sync';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {demoBudget} from './demo-fixtures.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const devTitle='预览单独保存的采购记录';
const liveTitle='线上单独保存的采购记录';
const editedTitle='工作台修改的线上采购记录';
const rejectedTitle='业务后端主动拒绝';
const staleDraft='保留的旧页面草稿';
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
const panel=page=>page.getByRole('region',{name:'应用数据'});
const dialog=page=>page.getByRole('dialog');
const row=(page,title)=>panel(page).getByRole('row').filter({hasText:title});
const databaseData=async(h,id,environment)=>(await h.pool.query(
  'SELECT revision,rows FROM app_data WHERE project_id=$1 AND environment=$2',[id,environment])).rows[0];

async function submit(page,path,action,expected=202){
  const [response]=await Promise.all([
    page.waitForResponse(reply=>reply.request().method()==='POST'&&new URL(reply.url()).pathname.endsWith(path)),action(),
  ]);
  const body=await response.json();
  if(response.status()!==expected)throw Error('HTTP_'+response.status()+'_'+(/^[A-Z0-9_]{1,48}$/.test(body.code??'')?body.code:'UNKNOWN'));
  return {body,request:response.request()};
}

async function completed(h,id){
  const job=await waitFor(async()=>(await h.pool.query(`SELECT id,phase,output_version,error_code FROM tasks WHERE id=$1
    AND phase IN ('succeeded','failed','cancelled')`,[id])).rows[0],'构建或发布终态',85000);
  assert.equal(job.phase,'succeeded',job.error_code);
  return job;
}

async function workbench(h,url=h.origin,viewport={width:1440,height:920}){
  const page=await h.browser.newPage({viewport,acceptDownloads:true});
  page.setDefaultTimeout(20000);
  page.on('dialog',prompt=>void prompt.accept());
  await page.goto(url);
  await login(page,h.credential);
  return page;
}

async function purchase(view,title){
  await view.getByLabel('采购项').fill(title);
  await view.getByRole('button',{name:'保存采购项'}).click();
  await view.getByText('后端已核验 '+title,{exact:true}).waitFor();
}

async function showData(page,environment){
  await page.getByRole('button',{name:'数据',exact:true}).click();
  if(environment==='published')await panel(page).getByRole('button',{name:'线上',exact:true}).click();
}

async function changeRecord(page,title,changes,expected=200){
  await row(page,title).getByRole('button',{name:'编辑',exact:true}).click();
  await dialog(page).getByLabel('记录字段（JSON）').fill(JSON.stringify(changes));
  const result=await submit(page,'/data',()=>dialog(page).getByRole('button',{name:'保存记录',exact:true}).click(),expected);
  if(expected===200)await panel(page).getByText('记录已保存',{exact:true}).waitFor();
  return result;
}

async function downloadCsv(page){
  const [download]=await Promise.all([page.waitForEvent('download'),panel(page).getByRole('link',{name:'导出 CSV'}).click()]);
  assert.ok(download.suggestedFilename().endsWith('.csv'));
  return parse(await readFile(await download.path()),{columns:true,bom:true});
}

let database,h,worker,step='通过应用预览和线上页面分别保存采购记录';
const checked=[],evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const provider=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const request=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const {example}=JSON.parse(request.messages[1].content);
    const artifact=example==='budget'?demoBudget(1):structuredClone(fullWorkspace);
    if(artifact.workspace){
      const files=artifact.workspace.files;
      files['server/index.ts']=files['server/index.ts'].replace("return {rows:operation==='read'",
        `if(operation==='save'&&input.rows.some(row=>row.data.title===${JSON.stringify(rejectedTitle)}))throw new Error('拒绝测试记录');
          return {rows:operation==='read'`);
    }
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'data-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(artifact)}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'project-data-fixture'});
  const studio=await workbench(h);
  await studio.getByLabel('描述你的应用').fill('做一个可持久保存和编辑采购记录的应用');
  const created=(await submit(studio,'/api/projects',()=>studio.getByRole('button',{name:'开始构建',exact:true}).click())).body;
  evidence.project=created.projectId;
  evidence.version=(await completed(h,created.taskId)).output_version;
  await frame(studio).getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  await purchase(frame(studio),devTitle);
  await showData(studio,'published');
  await panel(studio).getByText('发布应用后可管理线上数据。',{exact:true}).waitFor();
  await studio.getByRole('button',{name:'预览',exact:true}).click();
  const release=(await submit(studio,'/releases',()=>studio.getByRole('button',{name:'发布此版本'}).click())).body;
  await completed(h,release.taskId);
  const address=await studio.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await workbench(h,address);
  await purchase(frame(live),liveTitle);
  checked.push('unpublished-environment-explains-why-live-data-is-unavailable','actual-app-creates-distinct-preview-and-live-records');

  step='浏览各环境、字段详情和导出的 CSV';
  await showData(studio,'preview');
  await row(studio,devTitle).waitFor();
  assert.equal(await row(studio,liveTitle).count(),0);
  await panel(studio).getByRole('button',{name:'字段详情',exact:true}).click();
  await panel(studio).getByText('文本 · 主键',{exact:true}).waitFor();
  const previewCsv=await downloadCsv(studio);
  assert.match(previewCsv[0].data,/预览单独保存/);
  await panel(studio).getByRole('button',{name:'线上',exact:true}).click();
  await row(studio,liveTitle).waitFor();
  assert.equal(await row(studio,devTitle).count(),0);
  const liveCsv=await downloadCsv(studio);
  assert.match(liveCsv[0].data,/线上单独保存/);
  const scopeStatus=await live.evaluate(id=>fetch('/api/projects/'+id+'/data?environment=preview').then(result=>result.status),created.projectId);
  assert.equal(scopeStatus,404);
  const anonymous=await h.requestLocalHttps(h.origin,'/api/projects/'+created.projectId+'/data?environment=published');
  assert.equal(anonymous.status,401);
  checked.push('manager-and-csv-read-only-the-selected-environment','data-inspector-identifies-record-keys-and-fields',
    'anonymous-and-published-sessions-cannot-read-the-workbench-data-api');

  step='写入经应用后端处理，旧浏览器的编辑不会盖过已保存记录';
  const projectUrl=new URL('/?project='+created.projectId,h.origin).href;
  const peer=await workbench(h,projectUrl,{width:390,height:850});
  await showData(peer,'published');
  await row(peer,liveTitle).getByRole('button',{name:'编辑',exact:true}).click();
  await dialog(peer).getByLabel('记录字段（JSON）').fill(JSON.stringify({title:staleDraft}));

  const updated=await changeRecord(studio,liveTitle,{title:editedTitle,verified:true});
  const committed=await databaseData(h,created.projectId,'published');
  assert.equal(committed.rows[0].data.title,'后端已核验 '+editedTitle);
  assert.equal(committed.rows[0].data.verified,true);
  const posted=updated.request.postDataJSON();
  const key=updated.request.headers()['idempotency-key'];
  const replay=await studio.evaluate(async ({url,posted,key})=>{
    const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(posted)});
    return {status:response.status,revision:(await response.json()).revision};
  },{url:'/api/projects/'+created.projectId+'/data',posted,key});
  assert.deepEqual(replay,{status:200,revision:committed.revision});
  assert.deepEqual(await databaseData(h,created.projectId,'published'),committed);
  const conflict=await submit(peer,'/data',()=>dialog(peer).getByRole('button',{name:'保存记录',exact:true}).click(),409);
  assert.equal(conflict.body.code,'DATA_REVISION_CHANGED');
  assert.match(await dialog(peer).getByLabel('记录字段（JSON）').inputValue(),/旧页面草稿/);
  await dialog(peer).getByRole('button',{name:'关闭并刷新记录'}).click();
  await row(peer,editedTitle).waitFor();
  assert.equal(await peer.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
  await peer.screenshot({path:join(h.evidence,'data-mobile.png')});
  await live.reload();
  await frame(live).getByText('后端已核验 '+editedTitle,{exact:true}).waitFor();
  checked.push('workbench-edits-pass-through-the-same-app-backend','idempotent-write-replay-does-not-advance-the-data-revision',
    'stale-data-editor-retains-draft-and-cannot-overwrite-current-rows','live-browser-reloads-persisted-management-edits');

  step='应用后端拒绝编辑时保留 PostgreSQL 原值';
  await row(studio,editedTitle).waitFor();
  await changeRecord(studio,editedTitle,{title:rejectedTitle},422);
  await dialog(studio).getByRole('alert').waitFor();
  assert.deepEqual(await databaseData(h,created.projectId,'published'),committed);
  await dialog(studio).getByRole('button',{name:'取消',exact:true}).click();
  checked.push('backend-rejection-never-commits-a-management-edit');

  step='导入有类型的 CSV、搜索和分页，并确认删除一条线上记录';
  const imported=Array.from({length:25},(_,index)=>['managed-'+String(index).padStart(2,'0'),
    JSON.stringify({title:'导入项 '+index,amount:index,booked:false,tags:['测试',null]})]);
  await panel(studio).getByRole('button',{name:'导入 CSV'}).click();
  await dialog(studio).getByLabel('CSV 文件').setInputFiles({name:'purchases.csv',mimeType:'text/csv',
    buffer:Buffer.from(stringify([['id','data'],...imported],{record_delimiter:'windows'}))});
  await submit(studio,'/data',()=>dialog(studio).getByRole('button',{name:'确认导入'}).click(),200);
  await panel(studio).getByText('CSV 已导入',{exact:true}).waitFor();
  await panel(studio).getByRole('button',{name:'下一页',exact:true}).click();
  await panel(studio).getByText('2 / 2',{exact:true}).waitFor();
  await panel(studio).getByLabel('按字段搜索',{exact:true}).selectOption('id');
  await panel(studio).getByLabel('搜索记录').fill('managed-24');
  assert.equal(await panel(studio).getByRole('row').count(),2);
  const exported=await downloadCsv(studio);
  assert.equal(exported.length,26);
  assert.deepEqual(JSON.parse(exported.find(item=>item.id==='managed-24').data),
    {amount:24,booked:false,tags:['测试',null],title:'后端已核验 导入项 24'});
  await row(studio,'managed-24').getByRole('button',{name:'删除',exact:true}).click();
  await submit(studio,'/data',()=>dialog(studio).getByRole('button',{name:'确认删除',exact:true}).click(),200);
  await panel(studio).getByText('记录已删除',{exact:true}).waitFor();
  const durable=await databaseData(h,created.projectId,'published');
  assert.equal(durable.rows.length,25);
  assert.ok(!durable.rows.some(item=>item.id==='managed-24'));
  assert.equal((await databaseData(h,created.projectId,'preview')).rows.length,1);
  checked.push('csv-import-and-export-preserve-json-types-and-scope','data-table-search-and-pagination-use-real-records',
    'confirmed-delete-affects-only-the-selected-row-and-environment');

  step='线上下线后拒绝旧编辑，重新发布时从原地址读回数据';
  await panel(peer).getByRole('button',{name:'刷新应用数据'}).click();
  await row(peer,editedTitle).getByRole('button',{name:'编辑',exact:true}).click();
  await dialog(peer).getByLabel('记录字段（JSON）').fill(JSON.stringify({title:'下线前打开的另一条修改'}));
  await studio.getByRole('button',{name:'发布',exact:true}).click();
  const offline=(await submit(studio,'/releases',()=>studio.getByRole('button',{name:'下线应用',exact:true}).click())).body;
  await completed(h,offline.taskId);
  const outdated=await submit(peer,'/data',()=>dialog(peer).getByRole('button',{name:'保存记录',exact:true}).click(),409);
  assert.equal(outdated.body.code,'DATA_VERSION_CHANGED');
  await dialog(peer).getByRole('button',{name:'关闭并刷新记录'}).click();
  await panel(peer).getByText('发布应用后可管理线上数据。',{exact:true}).waitFor();
  await studio.getByRole('button',{name:'预览',exact:true}).click();
  const republish=(await submit(studio,'/releases',()=>studio.getByRole('button',{name:'发布此版本'}).click())).body;
  await completed(h,republish.taskId);
  assert.equal(await studio.getByRole('link',{name:'打开线上应用'}).getAttribute('href'),address);
  await live.reload();
  await frame(live).getByText('后端已核验 '+editedTitle,{exact:true}).waitFor();
  assert.deepEqual(await databaseData(h,created.projectId,'published'),durable);
  checked.push('unpublishing-rejects-an-open-live-edit-even-at-the-same-data-revision',
    'republishing-to-the-same-url-preserves-managed-records');

  step='在第二个应用使用预算专用字段，并检验 CSV 文本转义';
  const budgetPage=await workbench(h);
  await budgetPage.getByRole('button',{name:'试试活动预算台',exact:true}).click();
  const budget=(await submit(budgetPage,'/api/projects',()=>budgetPage.getByRole('button',{name:'开始构建',exact:true}).click())).body;
  await completed(h,budget.taskId);
  await showData(budgetPage,'preview');
  await panel(budgetPage).getByRole('button',{name:'添加记录',exact:true}).click();
  await dialog(budgetPage).getByLabel('名称',{exact:true}).fill('=预算演示');
  await dialog(budgetPage).getByLabel('分类',{exact:true}).fill('场地');
  await dialog(budgetPage).getByLabel('数量',{exact:true}).fill('2');
  await dialog(budgetPage).getByLabel('单价',{exact:true}).fill('30.25');
  await submit(budgetPage,'/data',()=>dialog(budgetPage).getByRole('button',{name:'保存记录'}).click(),200);
  await row(budgetPage,'=预算演示').waitFor();
  const budgetCsv=await downloadCsv(budgetPage);
  assert.equal(budgetCsv[0].name,"'=预算演示");
  assert.equal(budgetCsv[0].unitPrice,'30.25');
  await budgetPage.getByRole('button',{name:'预览',exact:true}).click();
  await frame(budgetPage).locator('[data-atoms-total]').filter({hasText:/60\.50/}).waitFor();
  assert.equal((await databaseData(h,budget.projectId,'preview')).rows[0].name,'=预算演示');
  checked.push('budget-manager-preserves-decimal-types-and-application-calculation','csv-download-escapes-formula-prefix-without-changing-stored-data');

  const path=await h.record({status:'passed',target:'project-data',checked,evidence,notCovered:['real-model','production-runsc']});
  console.log('应用数据管理验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'project-data',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/project-data\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
