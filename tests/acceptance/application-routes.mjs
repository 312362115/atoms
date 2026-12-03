import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {unzipSync} from 'fflate';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

function projectFixture(path,invalid=false){
  const artifact=structuredClone(fullWorkspace);
  const {files,entries}=artifact.workspace;
  files[entries.html]='<main><h1>业务路由工单</h1><label>事项<input id="title"></label>'+
    '<button id="save" disabled>创建事项</button><ul id="tickets"></ul><output id="status"></output></main>';
  files[entries.frontend]=`declare const Atoms:any;
    const path=${JSON.stringify(path)};
    const list=document.getElementById('tickets')!;
    const title=document.getElementById('title') as HTMLInputElement;
    const button=document.getElementById('save') as HTMLButtonElement;
    const status=document.getElementById('status')!;
    let revision=0;
    async function load(){
      const result=await Atoms.call('GET',path,{prefix:''});
      revision=result.revision;
      list.replaceChildren(...result.data.titles.map((value:string)=>{
        const item=document.createElement('li');item.textContent=value;return item;
      }));
      button.disabled=false;
    }
    button.onclick=async()=>{
      button.disabled=true;
      try{
        await Atoms.call('POST',path,{title:title.value},{revision});
        title.value='';status.textContent='已保存';
        await load();
      }catch(error){status.textContent=String(error);button.disabled=false;}
    };
    void load().catch(error=>{status.textContent=String(error);});`;
  files[entries.backend]=`type Ticket={id:string,collection:string,data:{title:string}};
    export function handle({operation,rows,input}:{operation:string,rows:Ticket[],input:{rows:Ticket[]}}){
      return {rows:operation==='read'?rows:input.rows};
    }
    export function list({rows,input}:{rows:Ticket[],input:{prefix:string}}){
      return {${invalid?'rows,':''}data:{titles:rows.filter(row=>row.collection==='tickets'&&row.data.title.startsWith(input.prefix))
        .map(row=>row.data.title)}};
    }
    export function create({rows,input}:{rows:Ticket[],input:{title:string}}){
      const title='后端已确认 '+input.title.trim();
      return {rows:[...rows,{id:crypto.randomUUID(),collection:'tickets',data:{title}}],data:{title}};
    }
    export function quote({input}:{input:{quantity:number}}){
      return {data:{total:input.quantity*3}};
    }`;
  artifact.workspace.routes=[
    {method:'GET',path,handler:'list',mode:'read',input:{prefix:'string'},output:{titles:'array'},probe:{input:{prefix:''},
      rows:[{id:'probe',collection:'tickets',data:{title:'合成样例'}}]}},
    {method:'POST',path,handler:'create',mode:'write',input:{title:'string'},output:{title:'string'},probe:{input:{title:'合成样例'}}},
    {method:'POST',path:'/quote',handler:'quote',mode:'read',input:{quantity:'integer'},output:{total:'integer'},probe:{input:{quantity:2}}},
  ];
  return artifact;
}

async function accepted(page,path,click){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),click()]);
  if(response.status()!==202)throw new Error('SUBMISSION_HTTP_'+response.status());
  return response.json();
}
async function finished(h,id,expected='succeeded'){
  const task=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query(`SELECT phase,output_version,error_code FROM tasks WHERE id=$1
      AND phase IN ('succeeded','failed','cancelled')`,[id]);
    return item||false;
  },'业务路由任务',65000);
  if(task.phase!==expected)throw new Error(task.error_code||'WORKFLOW_NOT_READY');
  return task;
}
async function save(frame,title){
  await frame.getByLabel('事项',{exact:true}).fill(title);
  await frame.getByRole('button',{name:'创建事项',exact:true}).click();
  await frame.getByText('后端已确认 '+title,{exact:true}).waitFor();
}

let database,h,worker,standalone;
let step='初始化隔离环境';
const checked=[];
const directory=await mkdtemp('/tmp/atoms-routes-');
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const model=await h.modelServer(async(req,res)=>{
    try{
      const chunks=[];
      for await(const part of req)chunks.push(part);
      const {messages}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const {requirement}=JSON.parse(messages.at(-1).content);
      const content=projectFixture(requirement.includes('迁移到新路由')?'/entries':'/tickets',requirement.includes('无效读取输出'));
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'application-routes-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(content)}}]}));
    }catch{res.writeHead(422).end();}
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'application-routes-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(19000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  const preview=page.frameLocator('iframe[title="应用预览"]');

  step='编译并探测业务路由，写入开发预览';
  await page.getByLabel('描述你的应用').fill('生成业务路由工单');
  const project=await accepted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  const first=(await finished(h,project.taskId)).output_version;
  await save(preview,'开发记录');
  checked.push('compiled-named-handlers','successful-candidate-probes','current-preview-sdk');

  step='发布并从浏览器调用读写路由';
  const publication=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  await finished(h,publication.taskId);
  const link=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const origin=new URL(link).origin;
  const live=await h.browser.newPage({viewport:{width:390,height:780}});
  await live.goto(link);
  await login(live,h.credential);
  const app=live.frameLocator('iframe[title="应用预览"]');
  await app.getByRole('heading',{name:'业务路由工单'}).waitFor();
  assert.equal(await app.getByText('后端已确认 开发记录',{exact:true}).count(),0);
  await save(app,'线上记录');
  const cookie=(await live.context().cookies(link)).map(value=>value.name+'='+value.value).join('; ');
  const getLive=async()=>{
    const data=await h.requestLocalHttps(origin,'/api/live',{headers:{Cookie:cookie}});
    assert.equal(data.status,200);
    return JSON.parse(data.body);
  };
  const baseline=await getLive();
  const headers=(release=baseline,more={})=>({Cookie:cookie,'X-Atoms-Version':release.version,
    'X-Atoms-Generation':String(release.generation),...more});
  const request=(method,path,options={})=>h.requestLocalHttps(origin,'/api/app'+path,{
    method,headers:headers(options.release,options.headers),body:options.body,
  });
  const query='?'+new URLSearchParams({input:JSON.stringify({prefix:''})});
  const initial=await request('GET','/tickets'+query);
  assert.equal(initial.status,200);
  const original=JSON.parse(initial.body);
  assert.deepEqual(original.data.titles,['后端已确认 线上记录']);
  assert.equal((await h.requestLocalHttps(origin,'/api/app/tickets'+query)).status,401);
  assert.equal((await request('DELETE','/tickets')).status,404);
  assert.equal((await request('GET','/tickets')).status,422);
  assert.equal((await request('POST','/tickets',{headers:{'Idempotency-Key':randomUUID()},
    body:{input:{title:'valid',unlisted:'not declared'},revision:original.revision}})).status,422);
  const quote=await request('POST','/quote',{body:{input:{quantity:3}}});
  assert.deepEqual(JSON.parse(quote.body),{revision:original.revision,data:{total:9}});
  checked.push('published-sdk','native-http-contract','method-and-input-allowlist','post-read-only','preview-published-data-isolation');

  step='幂等写入与并发版本冲突';
  const key=randomUUID();
  const saved={input:{title:'幂等记录'},revision:original.revision};
  const committed=await request('POST','/tickets',{headers:{'Idempotency-Key':key},body:saved});
  assert.equal(committed.status,200);
  const duplicate=await request('POST','/tickets',{headers:{'Idempotency-Key':key},body:saved});
  assert.equal(duplicate.status,200);
  assert.deepEqual(JSON.parse(duplicate.body),JSON.parse(committed.body));
  const occupied=await request('POST','/tickets',{headers:{'Idempotency-Key':key},body:{...saved,input:{title:'不同记录'}}});
  assert.equal(occupied.status,409);
  const revision=JSON.parse(committed.body).revision;
  const writes=await Promise.all(['并发记录 A','并发记录 B'].map(title=>request('POST','/tickets',{
    headers:{'Idempotency-Key':randomUUID()},body:{revision,input:{title}},
  })));
  assert.deepEqual(writes.map(result=>result.status).sort(),[200,409]);
  checked.push('idempotent-write','idempotency-key-binding','concurrent-revision-compare-and-swap');

  step='读取路由返回写入结果时拒绝候选版本';
  await page.getByLabel('描述修改').fill('制造无效读取输出进行检查');
  const invalid=await accepted(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  assert.equal((await finished(h,invalid.taskId,'failed')).error_code,'APP_ROUTE_CHECK_FAILED');
  assert.equal((await request('GET','/tickets'+query)).status,200);
  checked.push('read-handler-cannot-return-mutations','failed-candidate-keeps-active-api');

  step='路由更新与历史预览独立试填';
  await page.getByLabel('描述修改').fill('把工单迁移到新路由');
  const changed=await accepted(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  const second=(await finished(h,changed.taskId)).output_version;
  const update=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal((await finished(h,update.taskId)).output_version,second);
  const updated=await getLive();
  const stale=await request('POST','/tickets',{headers:{'Idempotency-Key':randomUUID()},body:{revision,input:{title:'过期客户端'}}});
  assert.equal(stale.status,409);
  assert.equal(JSON.parse(stale.body).code,'RELEASE_CHANGED');
  assert.equal((await request('GET','/tickets'+query,{release:updated})).status,404);
  const updatedResult=JSON.parse((await request('GET','/entries'+query,{release:updated})).body);
  assert.ok(updatedResult.data.titles.includes('后端已确认 线上记录'));
  await page.getByRole('button',{name:'历史',exact:true}).click();
  const old=page.locator('.versions article').filter({has:page.getByText('V1',{exact:true})});
  await old.getByRole('button',{name:'预览',exact:true}).click();
  await page.getByText('历史预览',{exact:true}).first().waitFor();
  assert.equal(await preview.getByText('后端已确认 开发记录',{exact:true}).count(),0);
  await save(preview,'历史临时记录');
  await page.getByRole('button',{name:'返回当前版本',exact:true}).click();
  await preview.getByText('后端已确认 开发记录',{exact:true}).waitFor();
  assert.equal(await preview.getByText('后端已确认 历史临时记录',{exact:true}).count(),0);
  const afterTrial=JSON.parse((await request('GET','/entries'+query,{release:updated})).body);
  assert.deepEqual(afterTrial,updatedResult);
  checked.push('release-generation-fence','route-manifest-replacement','historical-routes-use-scratch-data');

  step='回滚恢复 API 并导出独立运行';
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const panel=page.getByRole('region',{name:'发布',exact:true});
  const rollback=await accepted(page,'/releases',()=>panel.getByRole('button',{name:'回滚至 V1',exact:true}).click());
  assert.equal((await finished(h,rollback.taskId)).output_version,first,'ROLLBACK_TASK_VERSION');
  const restored=await getLive();
  assert.equal(restored.version,first,'ROLLBACK_ACTIVE_VERSION');
  const restoredResponse=await request('GET','/tickets'+query,{release:restored});
  assert.equal(restoredResponse.status,200,'ROLLBACK_ROUTE_STATUS');
  assert.deepEqual(JSON.parse(restoredResponse.body),updatedResult,'ROLLBACK_ROUTE_DATA');
  checked.push('rollback-restores-api-and-data');

  step='下载回滚版本并读取业务路由清单';
  const publishedDownload=panel.getByRole('link',{name:'下载线上版本',exact:true});
  await waitFor(async()=>{
    const href=await publishedDownload.getAttribute('href');
    return href?.includes('/'+first+'/')||false;
  },'下载链接切换至回滚版本');
  const [download]=await Promise.all([page.waitForEvent('download'),publishedDownload.click()]);
  const files=unzipSync(await readFile(await download.path()));
  await download.delete();
  const manifest=JSON.parse(Buffer.from(files['atoms-project.json']));
  assert.equal(manifest.version.id,first,'EXPORTED_ROLLBACK_VERSION');
  assert.ok(manifest.routes.some(route=>route.method==='POST'&&route.path==='/tickets'),'EXPORTED_ROUTE_MISSING');
  checked.push('export-preserves-route-manifest');

  step='独立运行导出的业务接口并刷新存档';
  for(const [path,content] of Object.entries(files)){
    assert.ok(path.split('/').every(part=>/^[\w-][\w.-]{0,79}$/.test(part)),'EXPORT_PATH_INVALID');
    const target=join(directory,path);
    await mkdir(dirname(target),{recursive:true,mode:0o700});
    await writeFile(target,content,{mode:0o600,flag:'wx'});
  }
  const env={...process.env,ATOMS_EXPORT_PORT:'0',ATOMS_EXPORT_IMAGE:process.env.ATOMS_SANDBOX_IMAGE||'atoms-sandbox:routes'};
  if(process.env.DOCKER_CONTEXT)env.ATOMS_EXPORT_DOCKER_CONTEXT=process.env.DOCKER_CONTEXT;
  standalone=spawn(process.execPath,['run.mjs'],{cwd:directory,env,stdio:['ignore','pipe','pipe']});
  standalone.on('error',()=>{});
  standalone.stderr.resume();
  let output='';
  standalone.stdout.setEncoding('utf8').on('data',part=>output+=part);
  const url=await waitFor(()=>{
    if(standalone.exitCode!==null)throw new Error('STANDALONE_EXITED');
    return output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]||false;
  },'导出业务接口独立启动',15000);
  const exported=await h.browser.newPage();
  await exported.goto(url);
  await save(exported.frameLocator('iframe[title="应用预览"]'),'导出记录');
  await exported.reload();
  await exported.frameLocator('iframe[title="应用预览"]').getByText('后端已确认 导出记录',{exact:true}).waitFor();
  checked.push('standalone-custom-route');
  const path=await h.record({status:'passed',target:'application-routes',checked,first,second,
    notCovered:['real-model','production-runsc-and-https']});
  console.log('业务路由验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,65}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'application-routes',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason);
  process.exitCode=1;
}finally{
  if(standalone)await stop(standalone);
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  await rm(directory,{recursive:true,force:true});
}
