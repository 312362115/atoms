import assert from 'node:assert/strict';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const firstName='组织验收采购台',renamed='组织验收采购台 · 改名',secondName='用于下线验收的台账';
const rowName='逻辑删除前的合成业务记录';
const fileName='组织验收资料.txt';
const app=page=>page.frameLocator('iframe[title="应用预览"]');
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const menu=(page,name)=>page.getByRole('button',{name:'项目操作 '+name,exact:true});
const card=(page,name)=>page.locator('.project-list > li').filter({has:menu(page,name)});

async function action(page,method,path,click,status){
  const [res]=await Promise.all([page.waitForResponse(reply=>reply.request().method()===method&&
    new URL(reply.url()).pathname.endsWith(path)),click()]);
  const data=await res.json().catch(()=>null);
  if(res.status()!==status)throw Error(data?.code??'ORGANIZATION_HTTP_'+res.status());
  return data;
}

async function done(h,id){
  const row=await waitFor(async()=>(await h.pool.query(`SELECT phase,error_code,output_version FROM tasks
    WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[id])).rows[0],'项目整理验收任务终态',65000);
  if(row.phase!=='succeeded')throw Error(row.error_code??'ORGANIZATION_TASK_FAILED');
  return row.output_version;
}

async function signIn(h,address=h.origin){
  const page=await h.browser.newPage({viewport:{width:1440,height:940}});
  page.setDefaultTimeout(24000);
  page.on('dialog',value=>{if(value.type()==='confirm')void value.accept();else void value.dismiss();});
  await page.goto(address);await login(page,h.credential);
  return page;
}

async function create(h,page,name){
  await page.getByLabel('描述你的应用').fill(name);
  const created=await action(page,'POST','/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click(),202);
  const version=await done(h,created.taskId);
  await app(page).getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  return {id:created.projectId,version};
}

async function publish(h,page){
  const result=await action(page,'POST','/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click(),202);
  await done(h,result.taskId);
  return page.getByRole('link',{name:'打开线上应用',exact:true}).getAttribute('href');
}

async function list(page){await page.getByRole('button',{name:'项目',exact:true}).click();}
async function archive(page,name,restore=false){
  await menu(page,name).click();
  return action(page,'PATCH','/archive',()=>dialog(page,'项目操作').getByRole('button',{name:restore?'恢复项目':'归档项目',exact:true}).click(),200);
}

let h,database,worker,gate,step='进入独立项目验收环境';
const checked=[],evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const provider=await h.modelServer(async(req,res)=>{
    for await(const _ of req){}
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(fullWorkspace)}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'organization-fixture'});
  const studio=await signIn(h);
  const other=await signIn(h);

  step='通过工作台创建独立项目、发布和准备保留数据';
  const primary=await create(h,studio,firstName);
  const secondary=await create(h,other,secondName);
  evidence.projects=[primary.id,secondary.id];
  await studio.getByRole('button',{name:'发布',exact:true}).click();
  await studio.getByRole('button',{name:'设置平台地址',exact:true}).click();
  const address=dialog(studio,'平台地址');
  await address.getByLabel('平台地址名称').fill('organization-demo');
  const hosted=await action(studio,'PATCH','/hosted-address',()=>address.getByRole('button',{name:'保存平台地址',exact:true}).click(),200);
  await address.getByRole('button',{name:'关闭',exact:true}).click();
  await studio.getByRole('button',{name:'预览',exact:true}).click();
  const primaryURL=await publish(h,studio);
  const secondaryURL=await publish(h,other);
  assert.equal(primaryURL,hosted.platformUrl);
  const live=await signIn(h,primaryURL);
  await app(live).getByLabel('采购项').fill(rowName);
  await app(live).getByRole('button',{name:'保存采购项',exact:true}).click();
  await app(live).getByText('后端已核验 '+rowName,{exact:true}).waitFor();
  const activeCookie=(await live.context().cookies(primaryURL)).find(item=>item.name==='__Host-atoms-session');
  assert.ok(activeCookie);
  await studio.getByRole('button',{name:'存储',exact:true}).click();
  const storage=studio.getByRole('region',{name:'应用存储',exact:true});
  await storage.getByLabel('选择上传文件').setInputFiles({name:fileName,mimeType:'text/plain',buffer:Buffer.from('保留内容')});
  await storage.getByText('已上传 1 个文件',{exact:true}).waitFor();

  step='新建、重命名和移除文件夹，项目保留在根列表';
  await studio.getByRole('button',{name:'返回首页',exact:true}).click();
  await list(studio);
  await studio.getByRole('button',{name:'创建文件夹',exact:true}).click();
  await studio.getByLabel('文件夹名称',{exact:true}).fill('验收文件夹');
  const createdFolder=await action(studio,'POST','/project-folders',()=>studio.getByRole('button',{name:'保存',exact:true}).click(),201);
  await studio.getByRole('button',{name:'项目',exact:true}).click();
  await card(studio,firstName).getByLabel('移动到文件夹').selectOption({label:'验收文件夹'});
  await studio.getByRole('button',{name:'验收文件夹',exact:true}).click();
  await menu(studio,firstName).waitFor();
  await studio.getByRole('button',{name:'管理文件夹',exact:true}).click();
  const folder=dialog(studio,'管理文件夹');
  await folder.getByLabel('文件夹名称',{exact:true}).fill('已改名的文件夹');
  await action(studio,'PATCH',createdFolder.id,
    ()=>folder.getByRole('button',{name:'保存名称',exact:true}).click(),200);
  await studio.getByRole('heading',{name:'已改名的文件夹',exact:true}).waitFor();
  await menu(studio,firstName).waitFor();
  await studio.getByRole('button',{name:'管理文件夹',exact:true}).click();
  await folder.getByRole('button',{name:'移除文件夹',exact:true}).click();
  await dialog(studio,'移除文件夹').getByRole('button',{name:'确认移除文件夹',exact:true}).click();
  await studio.getByRole('heading',{name:'项目',exact:true}).waitFor();
  await menu(studio,firstName).waitFor();
  assert.equal((await h.pool.query('SELECT folder_id FROM projects WHERE id=$1',[primary.id])).rows[0].folder_id,null);
  checked.push('folder-rename-keeps-assigned-projects','folder-removal-returns-projects-to-the-root-without-deleting-them');

  step='归档、恢复与重命名项目，维持发布应用和已保存数据';
  const archived=await archive(studio,firstName);
  assert.ok(archived.archived_at);
  await menu(studio,firstName).waitFor({state:'hidden'});
  await studio.getByRole('button',{name:'已归档',exact:true}).click();
  await menu(studio,firstName).waitFor();
  await live.reload();
  await app(live).getByText('后端已核验 '+rowName,{exact:true}).waitFor();
  assert.equal((await archive(studio,firstName,true)).archived_at,null);
  await studio.getByRole('button',{name:'全部',exact:true}).click();
  await menu(studio,firstName).click();
  await dialog(studio,'项目操作').getByRole('button',{name:'重命名项目',exact:true}).click();
  const rename=dialog(studio,'重命名项目');
  await rename.getByLabel('项目名称',{exact:true}).fill(renamed);
  await action(studio,'PATCH',primary.id,()=>rename.getByRole('button',{name:'保存',exact:true}).click(),200);
  await menu(studio,renamed).waitFor();
  await live.reload();
  await app(live).getByText('后端已核验 '+rowName,{exact:true}).waitFor();
  checked.push('archive-hides-project-from-active-list-and-keeps-the-live-app-available','restore-and-rename-preserve-the-live-site-and-data');

  step='从项目菜单对另一个应用下线';
  await menu(studio,secondName).click();
  await dialog(studio,'项目操作').getByRole('button',{name:'下线应用',exact:true}).click();
  await action(studio,'POST','/releases',()=>dialog(studio,'下线应用').getByRole('button',{name:'确认下线',exact:true}).click(),202);
  await dialog(studio,'下线应用').waitFor({state:'hidden'});
  const secondaryPage=await signIn(h,secondaryURL);
  await secondaryPage.getByText('应用尚未发布',{exact:true}).waitFor();
  checked.push('dashboard-unpublish-keeps-the-project-and-stops-the-app');

  step='阻止删除在途项目，完成后验证删除撤销全部发布访问';
  await other.goto(h.origin+'/?project='+primary.id);
  await app(other).getByRole('heading',{name:'采购记录 · 首版',exact:true}).waitFor();
  gate=h.holdNextCandidate();
  await other.locator('#change').fill('生成一个新版供删除并发保护验收');
  const ongoing=await action(other,'POST','/builds',()=>other.getByRole('button',{name:'提交需求',exact:true}).click(),202);
  await Promise.race([gate.entered,waitFor(()=>false,'隔离候选检查暂停',10000)]);
  await menu(studio,renamed).click();
  await dialog(studio,'项目操作').getByRole('button',{name:'删除项目',exact:true}).click();
  const deletion=dialog(studio,'删除项目');
  const confirm=deletion.getByRole('button',{name:'确认删除项目',exact:true});
  assert.equal(await confirm.isDisabled(),true);
  await deletion.getByLabel('输入项目名称以确认',{exact:true}).fill(renamed);
  const occupied=await action(studio,'DELETE',primary.id,()=>confirm.click(),409);
  assert.equal(occupied.code,'PROJECT_DELETE_BUSY');
  gate.release();gate=null;
  const newest=await done(h,ongoing.taskId);
  const {rows:[before]}=await h.pool.query(`SELECT current_version,published_version,
    (SELECT rows FROM app_data WHERE project_id=p.id AND environment='published') AS rows FROM projects p WHERE id=$1`,[primary.id]);
  assert.equal(before.current_version,newest);
  const previewURL=await waitFor(async()=>{
    const src=await other.locator('iframe[title="应用预览"]').getAttribute('src');
    if(!src)return false;
    const target=new URL(src);
    return (await h.requestLocalHttps(target.origin,target.pathname)).status===200?target:false;
  },'删除前仍可访问的预览租约');
  await studio.setViewportSize({width:390,height:850});
  assert.equal(await deletion.evaluate(node=>node.scrollWidth<=node.clientWidth+2),true);
  await studio.screenshot({path:join(h.evidence,'delete-project-confirmation-mobile.png')});
  await action(studio,'DELETE',primary.id,()=>confirm.click(),204);
  await menu(studio,renamed).waitFor({state:'hidden'});
  assert.equal((await h.requestLocalHttps(primaryURL,'/',{headers:{Cookie:activeCookie.name+'='+activeCookie.value}})).status,404);
  assert.equal((await h.requestLocalHttps(hosted.legacy,'/')).status,404);
  assert.equal((await h.requestLocalHttps(previewURL.origin,previewURL.pathname)).status,410);
  await other.getByRole('alert').filter({hasText:'项目不可访问'}).waitFor();
  const {rows:[after]}=await h.pool.query(`SELECT deleted_at,current_version,published_version,
    (SELECT rows FROM app_data WHERE project_id=p.id AND environment='published') AS rows,
    (SELECT count(*)::int FROM app_file_entries e JOIN app_file_buckets b ON b.id=e.bucket_id WHERE b.project_id=p.id AND e.path=$2) AS files
    FROM projects p WHERE id=$1`,[primary.id,fileName]);
  assert.ok(after.deleted_at);
  assert.equal(after.current_version,before.current_version);
  assert.equal(after.published_version,null);
  assert.deepEqual(after.rows,before.rows);
  assert.equal(after.files,1);
  checked.push('delete-requires-current-project-name-and-rejects-active-builds','confirmed-delete-retires-hosted-and-system-addresses-and-revokes-preview',
    'deleted-data-files-and-versions-remain-in-internal-storage');
  evidence.versions={before:primary.version,after:newest};
  const report=await h.record({status:'passed',target:'project-organization',checked,evidence,
    notCovered:['production-runsc','external-dns-propagation','permanent-storage-purge']});
  console.log('项目整理验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,85}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'project-organization',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/project-organization\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  gate?.release();
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
