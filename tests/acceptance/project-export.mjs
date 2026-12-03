import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {unzipSync,zipSync} from 'fflate';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace,staticWorkspace} from './workspace-fixtures.mjs';

const originalRecord='工作区私有数据标记';
const localRecord='导出后独立保存';
const sharedBucket='purchase-docs';
const liveFilename='线上附件.txt';
const liveFile=Buffer.from('工作区线上附件标记，仅留在原项目。');
const localFilename='独立运行附件.bin';
const localBytes=Buffer.alloc(2*1024*1024+31,64);
const digest=data=>createHash('sha256').update(data).digest('hex');
let database,h,worker,standalone;
let step='创建独立验收环境';
const checked=[];
const temp=await mkdtemp('/tmp/atoms-export-');

async function submit(page,path,action){
  const pending=page.waitForResponse(reply=>reply.request().method()==='POST'&&new URL(reply.url()).pathname.endsWith(path));
  await action();
  assert.equal((await pending).status(),202);
  return (await pending).json();
}

async function finished(taskId){
  const result=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query("SELECT phase,output_version,error_code FROM tasks WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')",[taskId]);
    return item||false;
  },'项目版本',55000);
  if(result.phase!=='succeeded')throw new Error(result.error_code||'TASK_FAILED');
  return result.output_version;
}

async function download(page,link){
  const [item]=await Promise.all([page.waitForEvent('download'),link.click()]);
  const archive=unzipSync(await readFile(await item.path()));
  await item.delete();
  return archive;
}
async function extract(archive,directory){
  for(const [path,data] of Object.entries(archive)){
    assert.ok(path.split('/').every(part=>/^[\w-][\w.-]{0,79}$/.test(part)));
    const file=join(directory,path);
    await mkdir(dirname(file),{recursive:true,mode:0o700});
    await writeFile(file,data,{mode:0o600,flag:'wx'});
  }
}

async function serve(directory,options={}){
  const env={...process.env,ATOMS_EXPORT_PORT:'0',ATOMS_EXPORT_IMAGE:process.env.ATOMS_SANDBOX_IMAGE||'atoms-sandbox:workspace'};
  if(process.env.DOCKER_CONTEXT)env.ATOMS_EXPORT_DOCKER_CONTEXT=process.env.DOCKER_CONTEXT;
  Object.assign(env,options);
  standalone=spawn(process.execPath,['run.mjs'],{cwd:directory,env,stdio:['ignore','pipe','pipe']});
  let output='';
  standalone.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk;});
  standalone.stderr.resume();
  standalone.on('error',()=>{});
  return waitFor(()=>{
    if(standalone.exitCode!==null)throw new Error('EXPORTED_PROCESS_EXITED');
    return output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]||false;
  },'独立应用启动',18000);
}

function withStorage(base,bucket){
  const content=structuredClone(base);
  const {workspace}=content;
  workspace.files[workspace.entries.html]+=`<section><h2>业务附件</h2>
    <label>选择附件<input id="object-input" type="file"></label><button id="object-upload">保存附件</button>
    <p id="object-status" role="status"></p><ol id="objects"></ol></section>`;
  workspace.files[workspace.entries.frontend]+=`
    {
      const storage=(window as any).Atoms.storage;
      const bucket=${JSON.stringify(bucket)};
      const input:any=document.querySelector('#object-input');
      const status=document.querySelector('#object-status')!;
      const listing=document.querySelector('#objects')!;
      const button=document.querySelector('#object-upload')!;
      const report=(error:any)=>{status.textContent=error.message;};
      async function renderFiles(){
        const root=await storage.list(bucket);
        const entries=root.entries.some((item:any)=>item.path==='records')?(await storage.list(bucket,'records')).entries:[];
        listing.replaceChildren(...entries.map((item:any)=>{
          const row=document.createElement('li');
          const name=item.path.split('/').at(-1);
          for(const [label,handler] of [
            ['读取 ',async()=>{
              const file=await storage.get(bucket,item.path);
              status.textContent='已读取 '+file.size+' 字节';
            }],
            ['请求下载 ',()=>storage.download(bucket,item.path)],
            ['重命名 ',async()=>{
              await storage.rename(bucket,item.path,'records/本机归档.bin',item.id);
              await renderFiles();
            }],
            ['移除 ',async()=>{await storage.remove(bucket,item.path,item.id);await renderFiles();}],
          ] as [string,()=>Promise<unknown>][]){
            const control=document.createElement('button');control.textContent=label+name;
            control.onclick=()=>void handler().catch(report);
            row.append(control);
          }
          return row;
        }));
      }
      button.addEventListener('click',async()=>{
        const file=input.files?.[0];if(!file)return;
        try{await storage.put(bucket,'records/'+file.name,file);await renderFiles();status.textContent='附件已保存';}
        catch(error){report(error);}
      });
      void renderFiles().catch(report);
    }`;
  return content;
}
async function saveAttachment(frame,name,bytes){
  await frame.getByLabel('选择附件',{exact:true}).setInputFiles({
    name,mimeType:'application/octet-stream',buffer:typeof bytes==='string'?Buffer.from(bytes):bytes,
  });
  await frame.getByRole('button',{name:'保存附件',exact:true}).click();
  await frame.locator('#object-status').filter({hasText:'附件已保存'}).waitFor();
}
async function downloadAttachment(page,frame,name){
  await frame.getByRole('button',{name:'请求下载 '+name,exact:true}).click();
  const [item]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'下载 '+name,exact:true}).click()]);
  assert.equal(item.suggestedFilename(),name);
  return readFile(await item.path());
}

try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const model=await h.modelServer(async(req,res)=>{
    try{
      const chunks=[];
      for await(const part of req)chunks.push(part);
      const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const {requirement}=JSON.parse(input.messages.at(-1).content);
      const content=requirement.includes('静态工作区')?withStorage(staticWorkspace,'uploads'):withStorage(fullWorkspace,sharedBucket);
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'export-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(content)}}]}));
    }catch{res.writeHead(422).end();}
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'export-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(17000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  const preview=page.frameLocator('iframe[title="应用预览"]');

  step='构建全栈项目并发布业务数据';
  await page.getByLabel('描述你的应用').fill('导出完整采购记录项目');
  const created=await submit(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  const version=await finished(created.taskId);
  await preview.getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  const exportedPath='/api/projects/'+created.projectId+'/versions/'+version+'/export.zip';
  const absent=await h.requestLocalHttps(h.origin,exportedPath);
  assert.equal(absent.status,401);
  await page.getByRole('button',{name:'存储',exact:true}).click();
  await page.getByRole('button',{name:'新建文件桶',exact:true}).click();
  const setBucket=page.getByRole('dialog',{name:'新建文件桶'});
  await setBucket.getByLabel('文件桶名称',{exact:true}).fill(sharedBucket);
  await setBucket.getByRole('button',{name:'保存',exact:true}).click();
  await setBucket.waitFor({state:'hidden'});
  await page.getByRole('button',{name:'预览',exact:true}).click();
  const publish=await submit(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  await finished(publish.taskId);
  const liveUrl=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage({viewport:{width:390,height:780}});
  await live.goto(liveUrl);
  await login(live,h.credential);
  const liveState=live.frameLocator('iframe[title="应用预览"]');
  await liveState.getByLabel('采购项').fill(originalRecord);
  await liveState.getByRole('button',{name:'保存采购项'}).click();
  await liveState.getByText('后端已核验 '+originalRecord,{exact:true}).waitFor();
  await saveAttachment(liveState,liveFilename,liveFile);
  const cookie=(await live.context().cookies(liveUrl)).map(item=>item.name+'='+item.value).join('; ');
  const restricted=await h.requestLocalHttps(liveUrl,exportedPath,{headers:{Cookie:cookie}});
  assert.equal(restricted.status,404);
  checked.push('anonymous-denied','published-session-denied');

  step='从文件树下载源码文件夹';
  await page.getByRole('button',{name:'源码',exact:true}).click();
  const folder=await download(page,page.getByRole('link',{name:'下载文件夹 src',exact:true}));
  assert.ok(folder['index.tsx']);
  assert.ok(folder['assets/crest.svg']);
  assert.ok(!folder['dist/backend.mjs']);
  step='下载完整项目及运行文件';
  const archive=await download(page,page.getByRole('link',{name:'下载项目',exact:true}));
  const metadata=JSON.parse(Buffer.from(archive['atoms-project.json']).toString('utf8'));
  assert.equal(metadata.version.id,version);
  assert.equal(metadata.project.id,created.projectId);
  assert.equal(metadata.profile,'node-web-v1');
  assert.deepEqual(metadata.storageBuckets,[sharedBucket]);
  assert.ok(archive['source/src/index.tsx']);
  assert.ok(archive['source/server/policy.ts']);
  assert.ok(archive['dist/backend.mjs']);
  assert.ok(archive['runtime/sandbox-policy.mjs']);
  assert.match(Buffer.from(archive['notices/react-runtime-LICENSE.txt']).toString('utf8'),/MIT License/);
  assert.ok(Object.keys(archive).every(path=>!path.endsWith('.sqlite')&&path!=='.env'));
  for(const file of Object.values(archive)){
    assert.ok(!Buffer.from(file).includes(Buffer.from(originalRecord)));
    assert.ok(!Buffer.from(file).includes(Buffer.from(h.credential.password)));
    assert.ok(!Buffer.from(file).includes(liveFile));
    assert.ok(!Buffer.from(file).includes(Buffer.from(liveFilename)));
  }
  checked.push('folder-archive','project-source-and-compiled-archive','export-excludes-records-and-credentials',
    'export-includes-bucket-configuration-and-excludes-live-file-paths-and-bytes');

  step='发布页面导出准确的线上版本';
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const online=await download(page,page.getByRole('link',{name:'下载线上版本',exact:true}));
  assert.equal(JSON.parse(Buffer.from(online['atoms-project.json']).toString('utf8')).artifactHash,metadata.artifactHash);
  checked.push('export-points-to-published-version');

  step='解压和独立运行全栈应用';
  const destination=join(temp,'full');
  await extract(archive,destination);
  execFileSync(process.execPath,['verify.mjs'],{cwd:destination,stdio:'ignore'});
  const origin=await serve(destination);
  const other=await h.browser.newPage();
  await other.goto(origin);
  const detached=other.frameLocator('iframe[title="应用预览"]');
  await detached.getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  assert.equal(await detached.getByText('后端已核验 '+originalRecord,{exact:true}).count(),0);
  await detached.getByLabel('采购项').fill(localRecord);
  await detached.getByRole('button',{name:'保存采购项'}).click();
  await detached.getByText('后端已核验 '+localRecord,{exact:true}).waitFor();
  const unauthorized=await fetch(origin+'/runtime',{method:'POST',headers:{'content-type':'application/json',origin:'https://untrusted.test'},
    body:JSON.stringify({action:'read'})});
  assert.equal(unauthorized.status,403);
  checked.push('integrity-verification','standalone-sandbox-backend','standalone-origin-boundary');

  step='使用导出的命名文件桶，读写和下载多分块本地文件';
  assert.equal(await detached.getByRole('button',{name:'读取 '+liveFilename,exact:true}).count(),0);
  await saveAttachment(detached,localFilename,localBytes);
  await detached.getByRole('button',{name:'读取 '+localFilename,exact:true}).click();
  await detached.locator('#object-status').filter({hasText:'已读取 '+localBytes.length+' 字节'}).waitFor();
  assert.equal(digest(await downloadAttachment(other,detached,localFilename)),digest(localBytes));
  assert.equal((await fetch(origin+'/storage/buckets/'+sharedBucket)).status,403);
  checked.push('offline-named-bucket-starts-empty-and-accepts-storage-sdk-uploads','offline-file-download-preserves-the-byte-digest',
    'local-file-http-routes-require-the-parent-session');

  step='独立应用重启并保留新数据';
  await stop(standalone);
  standalone=null;
  const reopened=await serve(destination);
  await other.goto(reopened);
  await detached.getByText('后端已核验 '+localRecord,{exact:true}).waitFor();
  assert.equal(digest(await downloadAttachment(other,detached,localFilename)),digest(localBytes));
  await detached.getByRole('button',{name:'重命名 '+localFilename,exact:true}).click();
  await detached.getByRole('button',{name:'读取 本机归档.bin',exact:true}).waitFor();
  assert.equal(digest(await downloadAttachment(other,detached,'本机归档.bin')),digest(localBytes));
  await detached.getByRole('button',{name:'移除 本机归档.bin',exact:true}).click();
  await detached.getByRole('button',{name:'读取 本机归档.bin',exact:true}).waitFor({state:'detached'});
  await live.reload();
  await liveState.getByText('后端已核验 '+originalRecord,{exact:true}).waitFor();
  assert.equal(await liveState.getByText('后端已核验 '+localRecord,{exact:true}).count(),0);
  assert.equal(await liveState.getByRole('button',{name:'读取 '+localFilename,exact:true}).count(),0);
  await liveState.getByRole('button',{name:'读取 '+liveFilename,exact:true}).waitFor();
  await other.screenshot({path:join(h.evidence,'exported-application.png')});
  checked.push('independent-persistence-after-restart','export-data-isolation','standalone-file-retained-after-restart-and-can-be-renamed-and-removed');

  step='ZIP 复导保留配置的文件桶并初始化空空间';
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await page.getByRole('button',{name:'导入项目',exact:true}).click();
  const importer=page.getByRole('dialog',{name:'导入项目',exact:true});
  await importer.getByLabel('选择 ZIP 项目包',{exact:true}).setInputFiles({
    name:'procurement-storage.zip',mimeType:'application/zip',buffer:Buffer.from(zipSync(archive)),
  });
  await importer.getByLabel('新项目名称',{exact:true}).fill('复导采购记录和文件桶');
  const imported=await submit(page,'/confirm',()=>importer.getByRole('button',{name:'导入并构建',exact:true}).click());
  await finished(imported.taskId);
  await page.getByRole('button',{name:'存储',exact:true}).click();
  await page.getByRole('combobox',{name:'文件桶',exact:true}).selectOption(sharedBucket);
  await page.getByText('这个文件夹还没有文件。',{exact:true}).waitFor();
  checked.push('reimport-restores-private-bucket-names-with-empty-contents');

  step='静态项目下载后直接打开';
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await page.getByLabel('描述你的应用').fill('构建静态工作区并下载');
  const staticProject=await submit(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  await finished(staticProject.taskId);
  await preview.getByText('已加载相对模块',{exact:true}).waitFor();
  await page.getByRole('button',{name:'源码',exact:true}).click();
  const staticZip=await download(page,page.getByRole('link',{name:'下载项目',exact:true}));
  assert.ok(staticZip['dist/index.html']);
  assert.ok(staticZip['run.mjs']);
  const staticDirectory=join(temp,'static');
  await extract(staticZip,staticDirectory);
  execFileSync(process.execPath,['verify.mjs'],{cwd:staticDirectory,stdio:'ignore'});
  await other.goto(pathToFileURL(join(staticDirectory,'dist/index.html')).href);
  await other.getByText('已加载相对模块',{exact:true}).waitFor();
  checked.push('static-export-opens-without-server');

  step='静态 ZIP 启动本机存储时不依赖 Docker';
  await stop(standalone);
  standalone=null;
  const staticOrigin=await serve(staticDirectory,{ATOMS_EXPORT_DOCKER_CONTEXT:'fixture-with-no-docker',
    ATOMS_EXPORT_RUNTIME:'docker-is-unavailable',ATOMS_EXPORT_IMAGE:'no local image'});
  await other.goto(staticOrigin);
  await detached.getByText('已加载相对模块',{exact:true}).waitFor();
  await saveAttachment(detached,'静态项目附件.txt','静态项目在本机模式下的文件');
  const staticBytes=await downloadAttachment(other,detached,'静态项目附件.txt');
  assert.equal(staticBytes.toString(),'静态项目在本机模式下的文件');
  checked.push('static-export-runs-an-optional-file-store-without-docker');

  const result=await h.record({status:'passed',target:'project-export',checked,artifactHash:metadata.artifactHash,
    notCovered:['real-model','production-release']});
  console.log('项目导出验收通过 '+result);
}catch(error){
  const reason=/^[A-Z0-9_]{3,65}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'project-export',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/project-export\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(standalone)await stop(standalone);
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  await rm(temp,{recursive:true,force:true});
}
