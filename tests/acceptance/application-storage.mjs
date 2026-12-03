import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const devName='开发活动清单.txt';
const liveName='线上活动清单.txt';
const historyName='历史试用记录.txt';
const devText='开发环境资料';
const liveText='线上版本保留的资料';
const panel=page=>page.getByRole('region',{name:'应用存储'});
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
const dialog=page=>page.getByRole('dialog');
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

function workspace(edition){
  const artifact=structuredClone(fullWorkspace);
  artifact.workspace.files['index.html']=`<main><h1>活动附件 · V${edition}</h1>
    <label>选择业务附件<input id="attachment" type="file"></label><button id="upload">保存业务附件</button>
    <button id="refresh">刷新附件</button><p id="result" role="status"></p>
    <ul id="entries"></ul><pre id="content"></pre></main>`;
  artifact.workspace.files['src/index.tsx']=`
    const storage=(window as any).Atoms.storage;
    const bucket='uploads',folder='documents';
    const list=document.querySelector('#entries')!,content=document.querySelector('#content')!,result=document.querySelector('#result')!;
    const input=document.querySelector('#attachment') as HTMLInputElement;
    async function refresh(){
      const root=await storage.list(bucket);
      const entries=root.entries.some((item:any)=>item.path===folder&&item.kind==='folder')?(await storage.list(bucket,folder)).entries:[];
      list.replaceChildren(...entries.map((entry:any)=>{
        const li=document.createElement('li');
        const name=entry.path.split('/').at(-1);
        const read=document.createElement('button'),download=document.createElement('button');
        read.textContent='读取 '+name;download.textContent='请求下载 '+name;
        read.onclick=async()=>{try{content.textContent=await (await storage.get(bucket,entry.path)).text();}catch(error){result.textContent=String((error as Error).message);}};
        download.onclick=()=>storage.download(bucket,entry.path).catch((error:Error)=>{result.textContent=error.message;});
        li.append(read,download);return li;
      }));
    }
    const report=(error:Error)=>{result.textContent=error.message;};
    document.querySelector('#refresh')!.addEventListener('click',()=>void refresh().catch(report));
    document.querySelector('#upload')!.addEventListener('click',async()=>{
      const file=input.files?.[0];if(!file)return;
      result.textContent='';
      try{
        await storage.put(bucket,folder+'/'+file.name,file);
        await refresh();result.textContent='附件已保存';
      }catch(error){report(error as Error);}
    });
    void refresh().catch(report);
  `;
  return artifact;
}

async function submit(page,path,action){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),action()]);
  const body=await response.json();
  if(response.status()!==202)throw Error('STORAGE_HTTP_'+response.status());
  return body;
}
async function finished(h,id){
  const task=await waitFor(async()=>(await h.pool.query(`SELECT id,phase,error_code,output_version FROM tasks WHERE id=$1
    AND phase IN ('succeeded','failed','cancelled')`,[id])).rows[0],'应用构建或发布终态',80000);
  if(task.phase!=='succeeded')throw Error(task.error_code??'STORAGE_TASK_STATE');
  return task.output_version;
}
async function signIn(h,address=h.origin,viewport={width:1440,height:940}){
  const page=await h.browser.newPage({viewport,acceptDownloads:true});
  page.setDefaultTimeout(20000);
  page.on('dialog',item=>void item.accept());
  await page.goto(address);await login(page,h.credential);
  return page;
}
async function saveFromApp(page,name,value,expected='附件已保存'){
  const view=frame(page);
  await view.getByLabel('选择业务附件').setInputFiles({name,mimeType:'text/plain',buffer:Buffer.from(value)});
  await view.getByRole('button',{name:'保存业务附件',exact:true}).click();
  await view.getByRole('status').filter({hasText:expected}).waitFor();
}
async function readFromApp(page,name,expected){
  const view=frame(page);
  await view.getByRole('button',{name:'读取 '+name,exact:true}).click();
  await view.locator('#content').filter({hasText:expected}).waitFor();
}
async function fromDownload(page,link){
  const [download]=await Promise.all([page.waitForEvent('download'),link.click()]);
  return readFile(await download.path());
}
async function createFolderOrBucket(page,button,label,name){
  await panel(page).getByRole('button',{name:button,exact:true}).click();
  await dialog(page).getByLabel(label,{exact:true}).fill(name);
  await dialog(page).getByRole('button',{name:'保存',exact:true}).click();
  await dialog(page).waitFor({state:'hidden'});
}
async function publish(page){
  await page.getByRole('button',{name:'预览',exact:true}).click();
  return submit(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
}
const verdict={};
const checked=[];
let h,worker,database,step='通过真实应用创建并读回开发附件';
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const provider=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const bytes of req)chunks.push(bytes);
    const request=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const {base}=JSON.parse(request.messages[1].content);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'storage-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(workspace(base?2:1))}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'storage-fixture'});
  const page=await signIn(h);
  await page.getByLabel('描述你的应用').fill('创建支持保留项目文档的全栈活动附件台');
  const created=await submit(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click());
  verdict.project=created.projectId;
  verdict.first=await finished(h,created.taskId);
  await frame(page).getByRole('heading',{name:'活动附件 · V1'}).waitFor();
  await saveFromApp(page,devName,devText);
  await readFromApp(page,devName,devText);
  await saveFromApp(page,devName,devText);
  await saveFromApp(page,devName,'不得覆盖','该路径已存在，请使用其他文件名');
  await readFromApp(page,devName,devText);
  checked.push('candidate-can-start-with-storage-connected','browser-app-writes-and-reads-binary-through-the-bridge',
    'equal-content-retries-are-idempotent-and-do-not-overwrite-a-different-file');

  step='使用工作台的文件桶和目录上传多分块文件';
  await page.getByRole('button',{name:'存储',exact:true}).click();
  await panel(page).getByRole('button',{name:'documents',exact:true}).click();
  const initial=await fromDownload(page,panel(page).getByRole('link',{name:'下载 '+devName,exact:true}));
  assert.equal(initial.toString(),devText);
  await createFolderOrBucket(page,'新建文件桶','文件桶名称','release-notes');
  await createFolderOrBucket(page,'新建文件夹','文件夹名称','review');
  await panel(page).getByRole('button',{name:'review',exact:true}).click();
  const binary=Buffer.alloc(2*1024*1024+16385,29);
  await panel(page).getByLabel('选择上传文件').setInputFiles({name:'现场资料 (原件).bin',mimeType:'application/octet-stream',buffer:binary});
  await panel(page).getByText('已上传 1 个文件',{exact:true}).waitFor();
  await panel(page).getByRole('button',{name:'重命名 现场资料 (原件).bin',exact:true}).click();
  await dialog(page).getByLabel('新文件名').fill('留档资料.bin');
  await dialog(page).getByRole('button',{name:'保存',exact:true}).click();
  const output=await fromDownload(page,panel(page).getByRole('link',{name:'下载 留档资料.bin',exact:true}));
  assert.equal(digest(output),digest(binary));
  const {rows:[chunks]}=await h.pool.query(`SELECT count(*)::int AS count,max(e.sha256) AS sha256 FROM app_file_chunks c
    JOIN app_file_entries e ON e.id=c.entry_id JOIN app_file_buckets b ON b.id=e.bucket_id WHERE b.project_id=$1 AND e.path=$2`,
  [created.projectId,'review/留档资料.bin']);
  assert.deepEqual(chunks,{count:3,sha256:digest(binary)});
  verdict.chunked={bytes:binary.length,parts:chunks.count,sha256:chunks.sha256};
  await panel(page).getByRole('button',{name:'release-notes',exact:true}).click();
  await panel(page).getByRole('button',{name:'删除 review',exact:true}).click();
  await dialog(page).getByRole('button',{name:'确认删除',exact:true}).click();
  await dialog(page).getByRole('alert').getByText('请先清空文件夹',{exact:true}).waitFor();
  await dialog(page).getByRole('button',{name:'取消',exact:true}).click();
  checked.push('studio-can-create-private-buckets-and-empty-folders','streamed-download-and-rename-preserve-exact-uploaded-bytes',
    'nonempty-folder-cannot-be-deleted-through-folder-controls');

  step='独立发布会话保存文件并通过可见入口下载';
  const published=await publish(page);
  await finished(h,published.taskId);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await signIn(h,address,{width:390,height:820});
  await frame(live).getByRole('heading',{name:'活动附件 · V1'}).waitFor();
  await saveFromApp(live,liveName,liveText);
  await readFromApp(live,liveName,liveText);
  assert.equal(await frame(live).getByRole('button',{name:'读取 '+devName,exact:true}).count(),0);
  await frame(live).getByRole('button',{name:'请求下载 '+liveName,exact:true}).click();
  const download=await fromDownload(live,live.getByRole('link',{name:'下载 '+liveName,exact:true}));
  assert.equal(download.toString(),liveText);
  const unauthorized=await h.requestLocalHttps(h.origin,'/api/projects/'+created.projectId+'/storage?environment=published');
  assert.equal(unauthorized.status,401);
  const scope=await live.evaluate(project=>fetch('/api/projects/'+project+'/storage?environment=published').then(result=>result.status),created.projectId);
  assert.equal(scope,404);
  checked.push('published-browser-sees-its-own-attachments-only','sandbox-download-requires-the-parent-page-control',
    'anonymous-and-published-sessions-cannot-enter-the-studio-file-manager');

  step='再次构建和历史预览不污染开发或线上附件';
  await page.locator('#change').fill('更新附件台标题，保留现有业务文件');
  const update=await submit(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  verdict.second=await finished(h,update.taskId);
  await frame(page).getByRole('heading',{name:'活动附件 · V2'}).waitFor();
  await readFromApp(page,devName,devText);
  await page.getByRole('button',{name:'历史',exact:true}).click();
  const prior=page.locator('.versions article').filter({has:page.getByText('V1',{exact:true})});
  await prior.getByRole('button',{name:'预览',exact:true}).click();
  await frame(page).getByRole('heading',{name:'活动附件 · V1'}).waitFor();
  await saveFromApp(page,historyName,'临时文件');
  await readFromApp(page,historyName,'临时文件');
  assert.equal(await frame(page).getByRole('button',{name:'读取 '+devName,exact:true}).count(),0);
  const {rows:[scratch]}=await h.pool.query('SELECT id,preview_id FROM app_file_entries WHERE environment=$1 AND path=$2',['temporary','documents/'+historyName]);
  assert.ok(scratch?.preview_id);
  await page.getByRole('button',{name:'返回当前版本',exact:true}).click();
  await frame(page).getByRole('heading',{name:'活动附件 · V2'}).waitFor();
  await readFromApp(page,devName,devText);
  assert.equal(await frame(page).getByRole('button',{name:'读取 '+historyName,exact:true}).count(),0);
  await waitFor(async()=>(await h.pool.query('SELECT 1 FROM app_file_chunks WHERE entry_id=$1',[scratch.id])).rowCount===0,
    '历史预览关闭后的文件回收',16000);
  checked.push('historical-preview-writes-into-its-own-disposable-file-space','closing-historical-preview-removes-file-bytes');

  step='更新发布后拒绝旧预览请求，回滚保持同一套线上文件';
  await finished(h,(await publish(page)).taskId);
  await frame(live).getByRole('button',{name:'刷新附件',exact:true}).click();
  await frame(live).getByRole('status').filter({hasText:'版本已变化，请刷新'}).waitFor();
  await live.reload();
  await frame(live).getByRole('heading',{name:'活动附件 · V2'}).waitFor();
  await readFromApp(live,liveName,liveText);
  await page.getByRole('button',{name:'历史',exact:true}).click();
  const rollback=await submit(page,'/releases',()=>prior.getByRole('button',{name:'回滚线上',exact:true}).click());
  await finished(h,rollback.taskId);
  assert.equal(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href'),address);
  await live.reload();
  await frame(live).getByRole('heading',{name:'活动附件 · V1'}).waitFor();
  await readFromApp(live,liveName,liveText);
  await page.setViewportSize({width:390,height:850});
  await page.getByRole('button',{name:'存储',exact:true}).click();
  await panel(page).getByRole('button',{name:'线上',exact:true}).click();
  await panel(page).getByRole('button',{name:'documents',exact:true}).click();
  await panel(page).getByRole('link',{name:'下载 '+liveName,exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
  await page.screenshot({path:join(h.evidence,'application-storage-mobile.png')});
  checked.push('storage-bridge-rejects-a-stale-published-generation','fixed-release-url-and-file-bytes-survive-update-and-rollback',
    'mobile-studio-can-browse-the-published-folder');

  const report=await h.record({target:'application-storage',status:'passed',checked,evidence:verdict,notCovered:['real-model','production-runsc','standalone-zip-file-storage']});
  console.log('应用文件存储验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({target:'application-storage',status:'failed',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/application-storage\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
