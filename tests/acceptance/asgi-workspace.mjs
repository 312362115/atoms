import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {unzipSync,zipSync} from 'fflate';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';

const v1Label='FastAPI 0.165.0 · ASGI 首版';
const v2Label='FastAPI 0.165.0 · ASGI 改版';
const packageDigest=createHash('sha256').update(await readFile(new URL('../../deploy/sandbox/requirements-asgi.lock',import.meta.url))).digest('hex');
const source={kind:'data',workspace:{profile:'python-asgi-v1',entries:{html:'index.html',frontend:'src/app.ts',backend:'server/main.py'},files:{
  'index.html':'<main><h1>订单工作台</h1><p id="label"></p><ul id="items"></ul><label>订单名<input id="title"></label>'+
      '<label>件数<input id="units" type="number" value="1"></label><button id="submit" disabled>创建订单</button><p id="error" role="alert"></p></main>',
  'src/app.ts':`declare const Atoms:any;
    const title=document.querySelector<HTMLInputElement>('#title')!;
    const units=document.querySelector<HTMLInputElement>('#units')!;
    const button=document.querySelector<HTMLButtonElement>('#submit')!;
    const error=document.querySelector('#error')!;
    let revision=0;
    async function read(){
      const result=await Atoms.call('GET','/orders',{});
      revision=result.revision;document.querySelector('#label')!.textContent=result.data.label;
      document.querySelector('#items')!.replaceChildren(...result.data.items.map((text:string)=>{
        const row=document.createElement('li');row.textContent=text;return row;
      }));button.disabled=false;
    }
    button.onclick=async()=>{
      button.disabled=true;error.textContent='';
      try{await Atoms.call('POST','/orders',{title:title.value,units:Number(units.value)},{revision});await read();}
      catch{error.textContent='订单未保存';button.disabled=false;}
    };void read().catch(message=>{error.textContent=String(message);});`,
  'server/main.py':`from contextlib import asynccontextmanager
from pathlib import Path
from uuid import uuid4
import json
import fastapi
from fastapi import FastAPI, Request, Response
from pydantic import BaseModel, Field

@asynccontextmanager
async def lifespan(_app):
    config = json.loads(Path(__file__).with_name('settings.json').read_text(encoding='utf-8'))
    yield {'label': f'FastAPI {fastapi.__version__} · {config["label"]}'}
    if config.get('reject_shutdown'):
        raise RuntimeError('synthetic shutdown refusal')

app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

class Snapshot(BaseModel):
    rows: list[dict]

class Order(BaseModel):
    title: str = Field(min_length=1)
    units: int = Field(ge=1)

@app.get('/_atoms/records')
async def read(request: Request):
    return {'rows': request.scope['atoms.rows']}

@app.put('/_atoms/records')
async def write(payload: Snapshot):
    return {'rows': payload.rows}

@app.get('/orders')
async def orders(request: Request, response: Response):
    response.headers['set-cookie'] = 'fixture_asgi=ignored'
    items = [f'{row["data"]["title"]} × {row["data"]["units"]}' for row in request.scope['atoms.rows'] if row['collection'] == 'orders']
    return {'data': {'label': request.state.label, 'items': items}}

@app.post('/orders')
async def add(payload: Order, request: Request):
    row = {'id': str(uuid4()), 'collection': 'orders', 'data': payload.model_dump()}
    return {'data': {'title': payload.title}, 'rows': [*request.scope['atoms.rows'], row]}
`,
  'server/settings.json':JSON.stringify({label:'ASGI 首版'}),
},routes:[
  {method:'GET',path:'/orders',mode:'read',input:{},output:{label:'string',items:'array'},probe:{input:{},rows:[]}},
  {method:'POST',path:'/orders',mode:'write',input:{title:'string',units:'integer'},output:{title:'string'},probe:{input:{title:'检查订单',units:2}}},
]}};

async function accepted(page,path,act){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),act()]);
  if(response.status()!==202)throw Error('SUBMIT_HTTP_'+response.status());
  return response.json();
}

async function finished(h,taskId,expected='succeeded'){
  const result=await waitFor(async()=>{
    const {rows:[task]}=await h.pool.query(`SELECT phase,failed_phase,error_code,output_version FROM tasks WHERE id=$1
      AND phase IN ('succeeded','failed','cancelled')`,[taskId]);
    return task||false;
  },'ASGI 任务进入终态',60000);
  if(result.phase!==expected)throw Error(result.error_code||'ASGI_TASK_STATE');
  return result;
}

const frame=page=>page.frameLocator('iframe[title="应用预览"]');
async function send(app,title,units){
  await app.getByLabel('订单名').fill(title);
  await app.getByLabel('件数').fill(String(units));
  await app.getByRole('button',{name:'创建订单'}).click();
}

const checked=[];
const temp=await mkdtemp('/tmp/atoms-asgi-');
let database,h,worker,standalone,step='启动专用 ASGI 验收环境';
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const endpoint=await h.modelServer(async(req,res)=>{
    try{
      const chunks=[];
      for await(const part of req)chunks.push(part);
      const {messages}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const {requirement}=JSON.parse(messages[1].content);
      let result=source;
      if(requirement==='验证 ASGI 关闭失败'){
        result={changes:{files:{'server/settings.json':JSON.stringify({label:'ASGI 首版',reject_shutdown:true})}}};
      }else if(requirement==='修改 ASGI 订单标签'){
        result={changes:{files:{'server/settings.json':JSON.stringify({label:'ASGI 改版'})}}};
      }
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'fastapi-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(result)}}]}));
    }catch{res.writeHead(422).end();}
  });
  worker=await h.worker({OPENAI_BASE_URL:endpoint,OPENAI_MODEL:'asgi-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(20000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);

  step='真实 FastAPI 入参校验、生命周期和依赖绑定';
  await page.getByLabel('描述你的应用').fill('制作 FastAPI ASGI 订单工作台');
  const created=await accepted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  const first=(await finished(h,created.taskId)).output_version;
  await frame(page).getByText(v1Label,{exact:true}).waitFor();
  const {rows:[{artifact}]}=await h.pool.query('SELECT artifact FROM versions WHERE id=$1',[first]);
  assert.equal(artifact.workspace.profile,'python-asgi-v1');
  assert.equal(artifact.toolchain.pythonDependencies,packageDigest);
  const mismatch=await h.probeRunner({operation:'read',artifact:{kind:'data',profile:'python-asgi-v1',backend:artifact.backend,
    pythonDependencies:'0'.repeat(64)},rows:[],input:{}});
  assert.equal(mismatch.status,422);
  await send(frame(page),'无效件数',-1);
  await frame(page).getByRole('alert').filter({hasText:'订单未保存'}).waitFor();
  await send(frame(page),'开发订单',2);
  await frame(page).getByText('开发订单 × 2',{exact:true}).waitFor();
  const {rows:[data]}=await h.pool.query("SELECT rows FROM app_data WHERE project_id=$1 AND environment='preview'",[created.projectId]);
  assert.deepEqual(data.rows.map(row=>row.data.title),['开发订单']);
  checked.push('fastapi-wheel-and-lifespan','sealed-dependency-lock','wrong-lock-rejected','fastapi-pydantic-validation','asgi-preview-postgres');

  step='独立发布并读回 ASGI 应用数据';
  const firstRelease=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal((await finished(h,firstRelease.taskId)).output_version,first);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage();
  await live.goto(address);
  await login(live,h.credential);
  await frame(live).getByText(v1Label,{exact:true}).waitFor();
  assert.equal(await frame(live).getByText('开发订单 × 2',{exact:true}).count(),0);
  await send(frame(live),'线上订单',4);
  await frame(live).getByText('线上订单 × 4',{exact:true}).waitFor();
  await live.reload();
  await frame(live).getByText('线上订单 × 4',{exact:true}).waitFor();
  assert.ok(!(await live.context().cookies(address)).some(cookie=>cookie.name==='fixture_asgi'));
  checked.push('published-asgi-postgres-isolation','published-data-survives-reload','asgi-headers-discarded-by-gateway');

  step='关闭失败保留旧版本，更新后回滚';
  const followup=async text=>{
    await page.getByLabel('描述修改').fill(text);
    return accepted(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  };
  const bad=await followup('验证 ASGI 关闭失败');
  const failed=await finished(h,bad.taskId,'failed');
  assert.equal(failed.failed_phase,'checking');assert.equal(failed.output_version,null);
  await frame(live).getByText(v1Label,{exact:true}).waitFor();
  const newer=await followup('修改 ASGI 订单标签');
  await finished(h,newer.taskId);
  await frame(page).getByText(v2Label,{exact:true}).waitFor();
  const update=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  await finished(h,update.taskId);
  await live.reload();
  await frame(live).getByText(v2Label,{exact:true}).waitFor();
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const panel=page.getByRole('region',{name:'发布',exact:true});
  const rollback=await accepted(page,'/releases',()=>panel.getByRole('button',{name:'回滚至 V1'}).click());
  assert.equal((await finished(h,rollback.taskId)).output_version,first);
  await live.reload();
  await frame(live).getByText(v1Label,{exact:true}).waitFor();
  await frame(live).getByText('线上订单 × 4',{exact:true}).waitFor();
  checked.push('lifespan-shutdown-failure-rejects-candidate','rollback-restores-asgi-with-data');

  step='使用同一依赖镜像独立运行导出项目';
  await panel.getByText('已发布 · V1',{exact:true}).waitFor();
  const [download]=await Promise.all([page.waitForEvent('download'),panel.getByRole('link',{name:'下载线上版本'}).click()]);
  const archive=unzipSync(await readFile(await download.path()));
  await download.delete();
  const manifest=JSON.parse(Buffer.from(archive['atoms-project.json']));
  assert.equal(manifest.profile,'python-asgi-v1');
  assert.equal(manifest.toolchain.pythonDependencies,packageDigest);
  for(const [path,content] of Object.entries(archive)){
    assert.ok(path.split('/').every(part=>/^[\w-][\w.-]{0,79}$/.test(part)));
    const target=join(temp,path);
    await mkdir(dirname(target),{recursive:true,mode:0o700});
    await writeFile(target,content,{mode:0o600,flag:'wx'});
  }
  execFileSync(process.execPath,['verify.mjs'],{cwd:temp,stdio:'ignore'});
  const env={...process.env,ATOMS_EXPORT_PORT:'0'};
  delete env.ATOMS_EXPORT_IMAGE;
  if(process.env.DOCKER_CONTEXT)env.ATOMS_EXPORT_DOCKER_CONTEXT=process.env.DOCKER_CONTEXT;
  standalone=spawn(process.execPath,['run.mjs'],{cwd:temp,env,stdio:['ignore','pipe','pipe']});
  let output='';standalone.stdout.setEncoding('utf8').on('data',part=>{output+=part;});
  standalone.stderr.resume();standalone.on('error',()=>{});
  const standaloneUrl=await waitFor(()=>{
    if(standalone.exitCode!==null)throw Error('ASGI_EXPORT_EXITED');
    return output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]??false;
  },'ASGI 导出项目运行');
  const offline=await h.browser.newPage();
  await offline.goto(standaloneUrl);
  await frame(offline).getByText(v1Label,{exact:true}).waitFor();
  await send(frame(offline),'离线订单',5);
  await frame(offline).getByText('离线订单 × 5',{exact:true}).waitFor();
  await offline.reload();
  await frame(offline).getByText('离线订单 × 5',{exact:true}).waitFor();
  assert.equal(await frame(offline).getByText('线上订单 × 4',{exact:true}).count(),0);
  checked.push('asgi-archive-pins-dependency-image','asgi-export-runs-from-cached-image');

  step='从普通源码 ZIP 识别 FastAPI 并重建';
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await page.getByRole('button',{name:'导入项目',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'导入项目',exact:true});
  const rawInputs=Object.fromEntries(Object.entries(source.workspace.files).map(([path,value])=>[path,Buffer.from(value)]));
  await dialog.locator('input[type=file]').setInputFiles({name:'raw-fastapi.zip',mimeType:'application/zip',buffer:Buffer.from(zipSync(rawInputs))});
  await dialog.getByLabel('Python 运行方式').waitFor();
  assert.equal(await dialog.getByLabel('Python 运行方式').inputValue(),'python-asgi-v1');
  await dialog.getByRole('button',{name:'取消',exact:true}).click();
  await page.getByRole('button',{name:'导入项目',exact:true}).click();
  const inputs={'atoms.workspace.json':Buffer.from(JSON.stringify({kind:'data',profile:'python-asgi-v1',entries:source.workspace.entries,
    routes:source.workspace.routes})),...rawInputs};
  await dialog.locator('input[type=file]').setInputFiles({name:'fastapi-source.zip',mimeType:'application/zip',buffer:Buffer.from(zipSync(inputs))});
  await dialog.getByLabel('Python 运行方式').waitFor();
  assert.equal(await dialog.getByLabel('Python 运行方式').inputValue(),'python-asgi-v1');
  await dialog.getByLabel('新项目名称').fill('导入的 FastAPI 订单工作台');
  const imported=await accepted(page,'/confirm',()=>dialog.getByRole('button',{name:'导入并构建'}).click());
  await finished(h,imported.taskId);
  await frame(page).getByText(v1Label,{exact:true}).waitFor();
  assert.equal(await frame(page).getByText('线上订单 × 4',{exact:true}).count(),0);
  await page.getByRole('button',{name:'源码',exact:true}).click();
  await page.getByText(/Python 3\.12\.\d+ · ASGI/).waitFor();
  await page.screenshot({path:join(h.evidence,'asgi-workspace.png')});
  checked.push('raw-fastapi-detected','asgi-source-import-rebuilds-with-profile');

  const report=await h.record({target:'asgi-workspace',status:'passed',checked,python:artifact.toolchain.python,
    fastapi:'0.165.0',dependencyHash:packageDigest,notCovered:['real-model','production-runsc','user-installed-dependencies','websockets']});
  console.log('FastAPI 应用验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,65}$/.test(error.message)?error.message:error.name;
  await h?.record({target:'asgi-workspace',status:'failed',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/asgi-workspace\.mjs:\d+/)?.[0]??''));process.exitCode=1;
}finally{
  if(standalone)await stop(standalone);
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  await rm(temp,{recursive:true,force:true});
}
