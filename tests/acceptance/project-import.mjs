import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {unzipSync,zipSync} from 'fflate';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const archive=files=>Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([path,data])=>[path,
  typeof data==='string'?Buffer.from(data):data,
]))));
const localProject=archive({
  'local-app/index.html':'<!doctype html><html><head><style>main{padding:24px}</style></head><body><main id="root"></main><script type="module" src="/src/start.tsx"></script></body></html>',
  'local-app/src/start.tsx':`import {createRoot} from 'react-dom/client';import {useState} from 'react';
    import brief from '/README.md';import '/src/base.css';
    function App(){const [count,setCount]=useState(0);return <section><h1>本地 React 源码</h1><p>{brief}</p>
      <button onClick={()=>setCount(count+1)}>累计 {count}</button></section>};createRoot(document.getElementById('root')!).render(<App/>);`,
  'local-app/src/base.css':'h1{color:rgb(27,87,131)}',
  'local-app/README.md':'本地 README 保留并参与构建',
  'local-app/.env':'SYNTHETIC_EXCLUDED=isolated-test',
  'local-app/package.json':'{"scripts":{"build":"exit 91"}}',
  'local-app/dist/index.html':'<main>包内缓存产物</main>',
});

const originalName='来源项目含业务路由';
const originalRecord='来源库里的采购行';
const importedRecord='导入项目自己的采购行';
const rootHeading='采购记录 · 首版';
const subpage='/reports';
const reportHtml='panels/ledger.html';
const reportJs='widgets/count.ts';
const fixture=structuredClone(fullWorkspace);
fixture.workspace.pages={[subpage]:{html:reportHtml,frontend:reportJs}};
fixture.workspace.files[reportHtml]='<main><h1>采购统计子页</h1><output id="result">等待业务接口</output></main>';
fixture.workspace.files[reportJs]=`async function render(){const result=await (window as any).Atoms.call('GET','/purchase-count',{});
  document.getElementById('result')!.textContent='采购行数 '+result.data.count;}void render();`;
fixture.workspace.files['server/index.ts']+='\nexport function purchaseCount({rows}:{rows:unknown[]}){return {data:{count:rows.length}};}';
fixture.workspace.routes=[{method:'GET',path:'/purchase-count',handler:'purchaseCount',mode:'read',input:{},
  output:{count:'integer'},probe:{input:{},rows:[]}}];

async function submitted(page,path,click){
  const [res]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),click()]);
  if(res.status()!==202)throw Error('SUBMISSION_HTTP_'+res.status());
  return {body:res.request().postDataJSON(),key:res.request().headers()['idempotency-key'],result:await res.json()};
}
async function finished(h,id,expected='succeeded'){
  const task=await waitFor(async()=>{
    const {rows:[row]}=await h.pool.query(`SELECT phase,error_code,output_version,kind,import_source IS NOT NULL AS stored_source FROM tasks
      WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[id]);
    return row||false;
  },'项目导入任务终态',56000);
  if(task.phase!==expected)throw Error(task.error_code||'UNEXPECTED_IMPORT_TASK');
  return task;
}
const dialogFor=page=>page.getByRole('dialog',{name:'导入项目',exact:true});
async function openImport(page){
  await page.getByRole('button',{name:'导入项目',exact:true}).click();
  return dialogFor(page);
}
async function upload(page,name,buffer,status=201){
  const dialog=dialogFor(page);
  const [res]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname==='/api/project-imports'),dialog.locator('input[type=file][aria-label="选择 ZIP 项目包"]')
    .setInputFiles({name,mimeType:'application/zip',buffer})]);
  if(res.status()!==status){
    const body=await res.json();
    throw Error(body.code||'IMPORT_UPLOAD_HTTP_'+res.status());
  }
  return res.json();
}
async function confirm(page,draft,name){
  const dialog=dialogFor(page);
  await dialog.getByLabel('新项目名称').fill(name);
  return submitted(page,'/project-imports/'+draft.id+'/confirm',()=>dialog.getByRole('button',{name:'导入并构建'}).click());
}
async function rawConfirm(page,draftId,key,body){
  return page.evaluate(async ({path,key,body})=>{
    const response=await fetch(path,{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)});
    return {status:response.status,data:await response.json()};
  },{path:'/api/project-imports/'+draftId+'/confirm',key,body});
}
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
const record=(app,text)=>app.getByText('后端已核验 '+text,{exact:true});
async function saveRecord(app,text){
  await app.getByLabel('采购项').fill(text);
  await app.getByRole('button',{name:'保存采购项'}).click();
  await record(app,text).waitFor();
}

let database,h,worker,step='初始化离线项目导入环境';
const checked=[];
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const page=await h.browser.newPage({viewport:{width:1440,height:980}});
  page.setDefaultTimeout(21000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);

  step='预检拒绝越界路径并识别本地 React 项目';
  await openImport(page);
  const bad=await upload(page,'错误路径.zip',archive({'../outside.js':'export {};'}),422);
  assert.equal(bad.code,'IMPORT_ARCHIVE_PATH');
  const draft=await upload(page,'local-app.zip',localProject);
  assert.deepEqual(draft.files,['README.md','atoms-entry.css','index.html','package.json','src/base.css','src/start.tsx']);
  assert.equal(draft.entries.frontend,'src/start.tsx');
  assert.ok(draft.skipped>=2);
  const secondSession=await h.browser.newPage();
  await secondSession.goto(h.origin);
  await login(secondSession,h.credential);
  const foreign=await rawConfirm(secondSession,draft.id,randomUUID(),{name:'不可见的会话草稿',kind:draft.kind,entries:draft.entries,pages:draft.pages});
  assert.equal(foreign.status,404);
  await secondSession.close();
  checked.push('archive-path-boundary','local-entry-inferred','secret-and-generated-files-excluded','draft-bound-to-session');

  step='无模型配置时导入构建并处理幂等重放';
  const local=await confirm(page,draft,'本地源码验证');
  const {rows:[queued]}=await h.pool.query('SELECT phase FROM tasks WHERE id=$1',[local.result.taskId]);
  assert.equal(queued.phase,'accepted');
  const repeated=await rawConfirm(page,draft.id,local.key,local.body);
  assert.deepEqual(repeated,{status:202,data:local.result});
  worker=await h.worker({});
  const created=await finished(h,local.result.taskId);
  assert.equal(created.kind,'import');assert.equal(created.stored_source,false);
  const localFrame=frame(page);
  await localFrame.getByRole('heading',{name:'本地 React 源码'}).waitFor();
  await localFrame.getByText('本地 README 保留并参与构建',{exact:true}).waitFor();
  assert.equal(await localFrame.getByRole('heading',{name:'本地 React 源码'}).evaluate(node=>getComputedStyle(node).color),'rgb(27, 87, 131)');
  await localFrame.getByRole('button',{name:'累计 0'}).click();
  await localFrame.getByRole('button',{name:'累计 1'}).waitFor();
  await page.getByRole('complementary',{name:'导入来源'}).getByText('导入自 local-app.zip',{exact:true}).waitFor();
  checked.push('accepted-source-survives-worker-start','consumed-draft-idempotency','build-needs-no-model','imported-react-app-interacts',
    'root-relative-assets-and-readme','staging-source-released-after-build');

  step='生成并下载带业务接口的多页来源项目';
  const model=await h.modelServer(async(req,res)=>{
    try{
      const parts=[];
      for await(const part of req)parts.push(part);
      assert.equal(JSON.parse(JSON.parse(Buffer.concat(parts).toString('utf8')).messages[1].content).requirement,originalName);
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'project-import-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(fixture)}}]}));
    }catch{res.writeHead(422).end();}
  });
  await stop(worker);
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'project-import-fixture'});
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await page.getByLabel('描述你的应用').fill(originalName);
  const original=await submitted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  await finished(h,original.result.taskId);
  await frame(page).getByRole('heading',{name:rootHeading}).waitFor();
  await saveRecord(frame(page),originalRecord);
  await page.getByRole('button',{name:'源码',exact:true}).click();
  const [file]=await Promise.all([page.waitForEvent('download'),page.getByRole('link',{name:'下载项目',exact:true}).click()]);
  const exported=unzipSync(await readFile(await file.path()));
  await file.delete();
  const manifest=JSON.parse(Buffer.from(exported['atoms-project.json']));
  assert.equal(manifest.pageEntries[subpage].frontend,reportJs);
  assert.equal(manifest.pageEntries[subpage].html,reportHtml);
  assert.equal(manifest.routes[0].path,'/purchase-count');

  step='复导校验摘要并重新编译源码';
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await openImport(page);
  const tampered=await upload(page,'tampered.zip',archive({...exported,'source/README.md':'摘要未更新的篡改'}),422);
  assert.equal(tampered.code,'IMPORT_INTEGRITY');
  const canned='<main><h1>不应加载的包内产物</h1></main>';
  const stableManifest=structuredClone(manifest);
  stableManifest.sha256['dist/application.html']=createHash('sha256').update(canned).digest('hex');
  const bundle=archive({...exported,'dist/application.html':canned,'atoms-project.json':JSON.stringify(stableManifest)});
  const reimport=await upload(page,'sealed-workspace.zip',bundle);
  assert.equal(reimport.routeCount,1);
  assert.deepEqual(reimport.pages[subpage],{html:reportHtml,frontend:reportJs,styles:null});
  const restored=await confirm(page,reimport,'独立导入的多页项目');
  await finished(h,restored.result.taskId);
  await frame(page).getByRole('heading',{name:rootHeading}).waitFor();
  await page.getByLabel('应用页面').selectOption(subpage);
  await frame(page).getByRole('heading',{name:'采购统计子页'}).waitFor();
  await frame(page).getByText('采购行数 0',{exact:true}).waitFor();
  assert.equal(await frame(page).getByText('不应加载的包内产物',{exact:true}).count(),0);
  checked.push('sha256-mismatch-rejected','export-includes-page-entry-map','compiled-output-ignored',
    'reimport-restores-custom-page-and-route','source-project-business-data-not-imported');

  step='导入项目独立发布，路由和数据均可用';
  const release=await submitted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  await finished(h,release.result.taskId);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage();
  await live.goto(address);
  await login(live,h.credential);
  await saveRecord(frame(live),importedRecord);
  await live.goto(new URL(subpage,address).href);
  await frame(live).getByText('采购行数 1',{exact:true}).waitFor();
  await live.reload();
  await frame(live).getByText('采购行数 1',{exact:true}).waitFor();
  await live.close();
  checked.push('imported-application-publishes-with-its-own-data');

  step='旧多页导出包手动映射入口，失败后重试';
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await openImport(page);
  const legacy=structuredClone(manifest);delete legacy.pageEntries;
  const older=await upload(page,'legacy-workspace.zip',archive({...exported,'atoms-project.json':JSON.stringify(legacy)}));
  assert.equal(older.pages[subpage].frontend,null);
  const dialog=dialogFor(page);
  const section=dialog.getByRole('group',{name:'子页 1'});
  await section.getByLabel('页面路径').waitFor();
  assert.equal(await dialog.getByRole('button',{name:'导入并构建'}).isEnabled(),false);
  await section.getByLabel('HTML 入口').selectOption(reportHtml);
  await section.getByLabel('前端入口').selectOption(reportJs);
  h.failNextCandidate();
  const legacyProject=await confirm(page,older,'旧包导入重试');
  const failed=await finished(h,legacyProject.result.taskId,'failed');
  assert.equal(failed.output_version,null);assert.equal(failed.stored_source,true);
  const retry=await submitted(page,'/retry',()=>page.getByRole('button',{name:'重试',exact:true}).click());
  const revived=await finished(h,retry.result.taskId);
  assert.equal(revived.stored_source,false);
  await page.getByLabel('应用页面').selectOption(subpage);
  await frame(page).getByText('采购行数 0',{exact:true}).waitFor();
  await page.screenshot({path:join(h.evidence,'imported-project.png')});
  checked.push('legacy-multipage-preserves-manual-entry-mapping','failed-import-does-not-create-version','retry-rebuilds-the-approved-source');

  const result=await h.record({status:'passed',target:'project-import',checked,
    notCovered:['real-model','production-runsc','arbitrary-framework-dependencies']});
  console.log('项目导入验收通过 '+result);
}catch(error){
  const reason=/^[A-Z0-9_]{3,65}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'project-import',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/project-import\.mjs:\d+/)?.[0]??''));process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
