import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {unzipSync} from 'fflate';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace,staticWorkspace} from './workspace-fixtures.mjs';

const liveRecord='子页面线上验收';
const previewRecord='仅预览记录';

function withPage(source,path,title,broken=false){
  const artifact=structuredClone(source);
  const {files,entries}=artifact.workspace;
  files[entries.html]+='<nav><a href="'+path+'">查看子页面</a><a href="//example.invalid/">未登记入口</a></nav>';
  files['panel.html']='<main><h1>'+title+'</h1><ul id="page-list"></ul><a href="/">返回应用首页</a></main>';
  files['src/panel.ts']=broken?'document.body.replaceChildren();':source.kind==='static'?
    'document.getElementById("page-list")!.textContent="静态子页已加载";':
    `declare const Atoms:any;
      Atoms.request('read').then((data:{rows:{data:{title:string}}[]})=>{
        const list=document.getElementById('page-list')!;
        for(const item of data.rows){const row=document.createElement('li');row.textContent=item.data.title;list.append(row);}
      });`;
  artifact.workspace.pages={[path]:{html:'panel.html',frontend:'src/panel.ts'}};
  return artifact;
}

async function submit(page,path,action){
  const [response]=await Promise.all([page.waitForResponse(result=>result.request().method()==='POST'&&
    new URL(result.url()).pathname.endsWith(path)),action()]);
  if(response.status()!==202)throw new Error('SUBMISSION_HTTP_'+response.status());
  return response.json();
}
async function task(h,id,expected='succeeded'){
  const item=await waitFor(async()=>{
    const {rows:[row]}=await h.pool.query(`SELECT phase,output_version,error_code FROM tasks
      WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[id]);
    return row||false;
  },'多页面项目任务',55000);
  if(item.phase!==expected)throw new Error(item.error_code||'TASK_PHASE');
  return item;
}
async function save(frame,name){
  await frame.getByLabel('采购项',{exact:true}).fill(name);
  await frame.getByRole('button',{name:'保存采购项',exact:true}).click();
  await frame.getByText('后端已核验 '+name,{exact:true}).waitFor();
}
async function archive(page,link){
  const [item]=await Promise.all([page.waitForEvent('download'),link.click()]);
  const data=unzipSync(await readFile(await item.path()));
  await item.delete();
  return data;
}
async function extract(files,path){
  for(const [name,value] of Object.entries(files)){
    assert.ok(name.split('/').every(part=>/^[\w-][\w.-]{0,79}$/.test(part)));
    const destination=join(path,name);
    await mkdir(dirname(destination),{recursive:true,mode:0o700});
    await writeFile(destination,value,{mode:0o600,flag:'wx'});
  }
}
async function localServer(path){
  const env={...process.env,ATOMS_EXPORT_PORT:'0',ATOMS_EXPORT_IMAGE:process.env.ATOMS_SANDBOX_IMAGE||'atoms-sandbox:pages'};
  if(process.env.DOCKER_CONTEXT)env.ATOMS_EXPORT_DOCKER_CONTEXT=process.env.DOCKER_CONTEXT;
  const child=spawn(process.execPath,['run.mjs'],{cwd:path,env,stdio:['ignore','pipe','pipe']});
  child.on('error',()=>{});
  child.stderr.resume();
  let output='';
  child.stdout.setEncoding('utf8').on('data',data=>output+=data);
  try {
    const origin=await waitFor(()=>{
      if(child.exitCode!==null)throw new Error('STANDALONE_EXITED');
      return output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]||false;
    },'本机多页面运行器',15000);
    return {child,origin};
  }catch(error){await stop(child);throw error;}
}

let h,database,worker,standalone;
let step='初始化隔离环境';
const checked=[];
const temp=await mkdtemp('/tmp/atoms-pages-');
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const model=await h.modelServer(async(req,res)=>{
    try {
      const chunks=[];
      for await(const part of req)chunks.push(part);
      const {messages}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const {requirement}=JSON.parse(messages.at(-1).content);
      const content=requirement.includes('静态多页验收')?withPage(staticWorkspace,'/details','静态详情页'):
        requirement.includes('改为明细路由')?withPage(fullWorkspace,'/ledger','采购明细'):
        withPage(fullWorkspace,'/reports','采购报表',requirement.includes('空白子页'));
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'pages-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(content)}}]}));
    } catch {res.writeHead(422).end();}
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'pages-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(18000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  const preview=page.frameLocator('iframe[title="应用预览"]');

  step='预览子页并复用开发数据';
  await page.getByLabel('描述你的应用').fill('多页采购应用，含报表页');
  const project=await submit(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  const first=(await task(h,project.taskId)).output_version;
  await save(preview,previewRecord);
  await page.getByLabel('应用页面').selectOption('/reports');
  await preview.getByRole('heading',{name:'采购报表'}).waitFor();
  await preview.getByText('后端已核验 '+previewRecord,{exact:true}).waitFor();
  await preview.getByRole('link',{name:'返回应用首页'}).click();
  await preview.getByLabel('采购项',{exact:true}).waitFor();
  assert.equal(await preview.getByText('未登记入口',{exact:true}).getAttribute('href'),null);
  checked.push('isolated-page-compilation','preview-page-selector','preview-link-navigation','preview-data-shared','undeclared-link-inert');

  step='直达线上子页，验证登录和共享数据';
  const publication=await submit(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  await task(h,publication.taskId);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const appOrigin=new URL(address).origin;
  const live=await h.browser.newPage({viewport:{width:390,height:780}});
  await live.goto(appOrigin+'/reports');
  await login(live,h.credential);
  assert.equal(new URL(live.url()).pathname,'/reports');
  const app=live.frameLocator('iframe[title="应用预览"]');
  await app.getByRole('heading',{name:'采购报表'}).waitFor();
  assert.equal(await app.getByText('后端已核验 '+previewRecord,{exact:true}).count(),0);
  await app.getByRole('link',{name:'返回应用首页'}).click();
  await live.waitForURL(appOrigin+'/');
  await save(app,liveRecord);
  await app.getByRole('link',{name:'查看子页面'}).click();
  await live.waitForURL(appOrigin+'/reports');
  await app.getByText('后端已核验 '+liveRecord,{exact:true}).waitFor();
  await live.reload();
  await app.getByText('后端已核验 '+liveRecord,{exact:true}).waitFor();
  await live.goBack();
  await live.waitForURL(appOrigin+'/');
  await app.getByText('后端已核验 '+liveRecord,{exact:true}).waitFor();
  checked.push('authenticated-subpage-deep-link','preview-published-data-separation','published-data-shared',
    'subpage-refresh-and-browser-back');

  step='未通过检查的子页无法成为版本';
  await page.getByLabel('描述修改').fill('生成一个空白子页进行候选检查');
  const broken=await submit(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  assert.equal((await task(h,broken.taskId,'failed')).error_code,'WORKSPACE_PAGE_CHECK_FAILED');
  await live.goto(appOrigin+'/reports');
  await app.getByText('后端已核验 '+liveRecord,{exact:true}).waitFor();
  checked.push('all-subpages-checked-before-version-commit');

  step='更新移除旧路由，回滚恢复旧路由与数据';
  await page.getByLabel('描述修改').fill('把报表改为明细路由');
  const changed=await submit(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  const second=(await task(h,changed.taskId)).output_version;
  const update=await submit(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal((await task(h,update.taskId)).output_version,second);
  await live.reload();
  await live.getByRole('alert').filter({hasText:'当前版本没有这个页面'}).waitFor();
  await live.getByRole('button',{name:'返回应用首页',exact:true}).click();
  await app.getByRole('link',{name:'查看子页面'}).click();
  await live.waitForURL(appOrigin+'/ledger');
  await app.getByRole('heading',{name:'采购明细'}).waitFor();
  await app.getByText('后端已核验 '+liveRecord,{exact:true}).waitFor();
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const panel=page.getByRole('region',{name:'发布',exact:true});
  const rollback=await submit(page,'/releases',()=>panel.getByRole('button',{name:'回滚至 V1',exact:true}).click());
  assert.equal((await task(h,rollback.taskId)).output_version,first);
  await live.goto(appOrigin+'/reports');
  await app.getByRole('heading',{name:'采购报表'}).waitFor();
  await app.getByText('后端已核验 '+liveRecord,{exact:true}).waitFor();
  assert.equal(new URL(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href')).origin,appOrigin);
  await live.screenshot({path:join(h.evidence,'published-subpage.png')});
  checked.push('routes-switch-with-published-version','removed-route-explicit-error','rollback-restores-route-and-data');

  step='导出独立运行的全栈子页';
  const bundle=await archive(page,page.getByRole('link',{name:'下载线上版本',exact:true}));
  const manifest=JSON.parse(Buffer.from(bundle['atoms-project.json']));
  assert.deepEqual(manifest.pages,['/','/reports']);
  assert.ok(bundle['dist/pages/reports/index.html']);
  const unpacked=join(temp,'full');
  await extract(bundle,unpacked);
  standalone=await localServer(unpacked);
  const portable=await h.browser.newPage();
  await portable.goto(standalone.origin+'/reports');
  const local=portable.frameLocator('iframe[title="应用预览"]');
  await local.getByRole('heading',{name:'采购报表'}).waitFor();
  assert.equal(await local.getByText('后端已核验 '+liveRecord,{exact:true}).count(),0);
  await local.getByRole('link',{name:'返回应用首页'}).click();
  await save(local,'独立运行多页面');
  await local.getByRole('link',{name:'查看子页面'}).click();
  await local.getByText('后端已核验 独立运行多页面',{exact:true}).waitFor();
  checked.push('portable-backend-subpage-and-navigation');

  step='静态导出保持多页导航';
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await page.getByLabel('描述你的应用').fill('静态多页验收');
  const staticProject=await submit(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  await task(h,staticProject.taskId);
  await page.getByRole('button',{name:'源码',exact:true}).click();
  const staticZip=await archive(page,page.getByRole('link',{name:'下载项目',exact:true}));
  assert.ok(staticZip['dist/details/index.html']);
  const directory=join(temp,'static');
  await extract(staticZip,directory);
  await portable.goto(pathToFileURL(join(directory,'dist/index.html')).href);
  await portable.getByRole('link',{name:'查看子页面'}).click();
  await portable.getByText('静态子页已加载',{exact:true}).waitFor();
  checked.push('static-archive-offline-relative-navigation');

  const evidence=await h.record({status:'passed',target:'multi-page',checked,first,second,
    notCovered:['real-model','production-runsc-and-https']});
  console.log('多页面验收通过 '+evidence);
}catch(error){
  const reason=/^[A-Z0-9_]{3,65}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'multi-page',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason);
  process.exitCode=1;
}finally{
  if(standalone)await stop(standalone.child);
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  await rm(temp,{recursive:true,force:true});
}
