import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {unzipSync} from 'fflate';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const projectName='创建 Python WSGI 库存应用';
const previewRecord='开发预览库存';
const publishedRecord='线上仓库库存';
const localRecord='离线库存';
const initialLabel='Python V1 库存';
const updatedLabel='Python V2 库存';
const applicationTitle='仓库控制台';

const pythonProject={kind:'data',workspace:{profile:'python-web-v1',entries:{html:'index.html',frontend:'src/app.ts',backend:'server/main.py'},
  files:{
    'index.html':'<main><h1>'+applicationTitle+'</h1><p id="label">正在读取</p><p id="units"></p><ul id="entries"></ul>'+
      '<label>条目名称<input id="title"></label><label>库存数量<input id="quantity" type="number" value="1"></label><button id="add" disabled>登记库存</button></main>',
    'src/app.ts':`declare const Atoms:any;
      const title=document.querySelector<HTMLInputElement>('#title')!;
      const quantity=document.querySelector<HTMLInputElement>('#quantity')!;
      const button=document.querySelector<HTMLButtonElement>('#add')!;
      const label=document.querySelector('#label')!;
      const units=document.querySelector('#units')!;
      const entries=document.querySelector('#entries')!;
      let revision=0;
      async function load(){
        const {data,revision:next}=await Atoms.call('GET','/inventory',{});
        revision=next;label.textContent=data.label;units.textContent='合计 '+data.units;
        entries.replaceChildren(...data.titles.map((title:string)=>{const node=document.createElement('li');node.textContent=title;return node;}));
        button.disabled=false;
      }
      button.onclick=async()=>{
        button.disabled=true;
        try{await Atoms.call('POST','/inventory',{title:title.value,units:Number(quantity.value)},{revision});title.value='';await load();}
        catch(error){label.textContent=String(error);button.disabled=false;}
      };
      void load().catch(error=>{label.textContent=String(error);});`,
    'server/main.py':`import json
from io import BytesIO
from pathlib import Path
from .policy import summarize, add_record

settings = json.loads(Path(__file__).with_name('settings.json').read_text(encoding='utf-8'))

def application(environ, start_response):
    method = environ['REQUEST_METHOD']
    path = environ['PATH_INFO']
    rows = environ['atoms.rows']
    assert isinstance(environ['wsgi.input'], BytesIO)
    payload = json.load(environ['wsgi.input'])
    if path == '/_atoms/records':
        result = {'rows': rows if method == 'GET' else payload['rows']}
    elif path == '/inventory' and method == 'GET':
        result = {'data': summarize(rows, settings['label'])}
    elif path == '/inventory' and method == 'POST':
        result = add_record(rows, payload)
    else:
        start_response('404 Not Found', [('Content-Type', 'application/json')])
        return [b'{}']
    start_response('200 OK', [('Content-Type', 'application/json; charset=utf-8'), ('Set-Cookie', 'standalone_test=ignored')])
    return [json.dumps(result, ensure_ascii=False).encode('utf-8')]
`,
    'server/policy.py':`from uuid import uuid4

def summarize(rows, label):
    stock = [row['data'] for row in rows if row['collection'] == 'stock']
    return {'label': label, 'units': sum(item['units'] for item in stock), 'titles': [item['title'] for item in stock]}

def add_record(rows, payload):
    title = payload['title'].strip()
    units = payload['units']
    if not title or units <= 0:
        raise ValueError('invalid inventory entry')
    item = {'id': str(uuid4()), 'collection': 'stock', 'data': {'title': title, 'units': units}}
    return {'data': {'title': title}, 'rows': [*rows, item]}
`,
    'server/settings.json':JSON.stringify({label:initialLabel}),
  },routes:[
    {method:'GET',path:'/inventory',mode:'read',input:{},output:{label:'string',units:'integer',titles:'array'},probe:{input:{},rows:[]}},
    {method:'POST',path:'/inventory',mode:'write',input:{title:'string',units:'integer'},output:{title:'string'},probe:{input:{title:'合成条目',units:1}}},
  ],
}};

async function accepted(page,path,click){
  const [res]=await Promise.all([page.waitForResponse(response=>response.request().method()==='POST'&&
    new URL(response.url()).pathname.endsWith(path)),click()]);
  if(res.status()!==202)throw Error('SUBMISSION_HTTP_'+res.status());
  return res.json();
}
async function finished(h,id,expected='succeeded'){
  const row=await waitFor(async()=>{
    const {rows:[task]}=await h.pool.query(`SELECT phase,error_code,error,output_version FROM tasks WHERE id=$1
      AND phase IN ('succeeded','failed','cancelled')`,[id]);
    return task||false;
  },'Python 应用任务终态',65000);
  if(row.phase!==expected)throw Error(row.error_code||'PYTHON_TASK_STATE');
  return row;
}
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
async function save(app,title,units){
  await app.getByLabel('条目名称').fill(title);
  await app.getByLabel('库存数量').fill(String(units));
  await app.getByRole('button',{name:'登记库存'}).click();
  await app.getByText(title,{exact:true}).waitFor();
}

let database,h,worker,standalone,step='初始化 Python 应用验收环境';
const checked=[];
const directory=await mkdtemp('/tmp/atoms-python-');
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const provider=await h.modelServer(async(req,res)=>{
    try{
      const parts=[];
      for await(const part of req)parts.push(part);
      const {messages}=JSON.parse(Buffer.concat(parts).toString('utf8'));
      const requirement=JSON.parse(messages[1].content).requirement;
      let content=pythonProject;
      if(requirement==='更新 Python 库存标签')content={changes:{files:{'server/settings.json':JSON.stringify({label:updatedLabel})}}};
      if(requirement==='验收无效 Python 源码')content={changes:{files:{'server/policy.py':'def broken(:\n    pass\n'}}};
      if(requirement==='创建独立 Node 项目')content=fullWorkspace;
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'python-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(content)}}]}));
    }catch{res.writeHead(422).end();}
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'python-wsgi-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(20000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);

  step='构建 Python 多文件后端并从浏览器写入';
  await page.getByLabel('描述你的应用').fill(projectName);
  const project=await accepted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  const first=(await finished(h,project.taskId)).output_version;
  const preview=frame(page);
  await preview.getByText(initialLabel,{exact:true}).waitFor();
  const {rows:[sealed]}=await h.pool.query('SELECT artifact FROM versions WHERE id=$1',[first]);
  assert.equal(sealed.artifact.workspace.profile,'python-web-v1');
  assert.match(sealed.artifact.toolchain.python,/^3\.12\.\d+$/);
  assert.equal(JSON.parse(sealed.artifact.backend).files['server/settings.json'],JSON.stringify({label:initialLabel}));
  await save(preview,previewRecord,3);
  await page.getByRole('button',{name:'刷新预览'}).click();
  await preview.getByText(previewRecord,{exact:true}).waitFor();
  await preview.getByText('合计 3',{exact:true}).waitFor();
  checked.push('python-multifile-package','version-bound-python-toolchain','wsgi-json-routes','preview-postgres-roundtrip');

  step='发布 Python 应用并隔离开发数据';
  const publish=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal((await finished(h,publish.taskId)).output_version,first);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage();
  await live.goto(address);
  await login(live,h.credential);
  const app=frame(live);
  await app.getByText('合计 0',{exact:true}).waitFor();
  assert.equal(await app.getByText(previewRecord,{exact:true}).count(),0);
  await save(app,publishedRecord,7);
  await live.reload();
  await app.getByText(publishedRecord,{exact:true}).waitFor();
  await app.getByText('合计 7',{exact:true}).waitFor();
  assert.equal((await live.context().cookies(address)).some(item=>item.name==='standalone_test'),false);
  checked.push('published-python-data-isolated','published-python-postgres-roundtrip','app-headers-not-forwarded');

  step='Python 语法错误保留旧版，验证更新和回滚';
  const followup=async requirement=>{
    await page.getByLabel('描述修改').fill(requirement);
    return accepted(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  };
  const rejected=await followup('验收无效 Python 源码');
  const failed=await finished(h,rejected.taskId,'failed');
  assert.equal(failed.error_code,'WORKSPACE_BUILD_FAILED');
  assert.match(failed.error,/server\/policy\.py:1:/);
  assert.equal(failed.output_version,null);
  await app.getByText(initialLabel,{exact:true}).waitFor();
  const updated=await followup('更新 Python 库存标签');
  const second=(await finished(h,updated.taskId)).output_version;
  await preview.getByText(updatedLabel,{exact:true}).waitFor();
  await preview.getByText(previewRecord,{exact:true}).waitFor();
  const deploy=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal((await finished(h,deploy.taskId)).output_version,second);
  await live.reload();
  await app.getByText(updatedLabel,{exact:true}).waitFor();
  await app.getByText(publishedRecord,{exact:true}).waitFor();
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const releasePanel=page.getByRole('region',{name:'发布',exact:true});
  const rolled=await accepted(page,'/releases',()=>releasePanel.getByRole('button',{name:'回滚至 V1',exact:true}).click());
  assert.equal((await finished(h,rolled.taskId)).output_version,first);
  await live.reload();
  await app.getByText(initialLabel,{exact:true}).waitFor();
  await app.getByText(publishedRecord,{exact:true}).waitFor();
  checked.push('invalid-python-never-becomes-version','python-release-update-and-rollback','published-records-survive-rollback');

  step='导出 Python 版本并使用本机独立沙箱运行';
  await releasePanel.getByText('已发布 · V1',{exact:true}).waitFor();
  const [file]=await Promise.all([page.waitForEvent('download'),releasePanel.getByRole('link',{name:'下载线上版本'}).click()]);
  const raw=await readFile(await file.path());
  const archive=unzipSync(raw);
  await file.delete();
  const metadata=JSON.parse(Buffer.from(archive['atoms-project.json']));
  assert.equal(metadata.profile,'python-web-v1');assert.equal(metadata.version.id,first);
  assert.match(metadata.toolchain.python,/^3\.12\.\d+$/);
  assert.ok(archive['source/server/policy.py']&&archive['dist/backend.python.json']&&archive['runtime/python-web.py']);
  for(const [path,data] of Object.entries(archive)){
    assert.ok(path.split('/').every(part=>/^[\w-][\w.-]{0,79}$/.test(part)));
    const target=join(directory,path);
    await mkdir(dirname(target),{recursive:true,mode:0o700});
    await writeFile(target,data,{mode:0o600,flag:'wx'});
  }
  execFileSync(process.execPath,['verify.mjs'],{cwd:directory,stdio:'ignore'});
  const env={...process.env,ATOMS_EXPORT_PORT:'0',ATOMS_EXPORT_IMAGE:process.env.ATOMS_SANDBOX_IMAGE||'atoms-sandbox:python-web'};
  if(process.env.DOCKER_CONTEXT)env.ATOMS_EXPORT_DOCKER_CONTEXT=process.env.DOCKER_CONTEXT;
  standalone=spawn(process.execPath,['run.mjs'],{cwd:directory,env,stdio:['ignore','pipe','pipe']});
  let stdout='';
  standalone.stdout.setEncoding('utf8').on('data',chunk=>{stdout+=chunk;});
  standalone.stderr.resume();standalone.on('error',()=>{});
  const localUrl=await waitFor(()=>{
    if(standalone.exitCode!==null)throw Error('PYTHON_EXPORT_EXITED');
    return stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]??false;
  },'Python 导出项目回环启动');
  const local=await h.browser.newPage();
  await local.goto(localUrl);
  await frame(local).getByText('合计 0',{exact:true}).waitFor();
  await save(frame(local),localRecord,5);
  await local.reload();
  await frame(local).getByText(localRecord,{exact:true}).waitFor();
  await frame(local).getByText('合计 5',{exact:true}).waitFor();
  checked.push('python-export-has-verified-adapter','exported-python-runs-with-independent-sqlite');

  step='同机运行 Node 和 Python，再从 ZIP 导入 Python';
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await page.getByLabel('描述你的应用').fill('创建独立 Node 项目');
  const node=await accepted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  await finished(h,node.taskId);
  await frame(page).getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  for(let i=0;i<2;i++){
    await live.reload();await app.getByText('合计 7',{exact:true}).waitFor();
    await page.getByRole('button',{name:'刷新预览'}).click();
    await frame(page).getByText('来自独立 JSON 模块',{exact:true}).waitFor();
  }
  checked.push('python-and-node-share-runner-without-mixing-backends');
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await page.getByRole('button',{name:'导入项目',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'导入项目',exact:true});
  await dialog.locator('input[type=file]').setInputFiles({name:'python-workspace.zip',mimeType:'application/zip',buffer:raw});
  await dialog.getByLabel('后端入口').waitFor();
  assert.equal(await dialog.getByLabel('后端入口').inputValue(),'server/main.py');
  await dialog.getByLabel('新项目名称').fill('导入的独立 Python 库存');
  const imported=await accepted(page,'/confirm',()=>dialog.getByRole('button',{name:'导入并构建'}).click());
  await finished(h,imported.taskId);
  await frame(page).getByText(initialLabel,{exact:true}).waitFor();
  await frame(page).getByText('合计 0',{exact:true}).waitFor();
  await page.getByRole('button',{name:'源码',exact:true}).click();
  await page.getByText(/Python 3\.12\.\d+/).waitFor();
  await page.screenshot({path:join(h.evidence,'python-workspace.png')});
  checked.push('python-zip-reimport-preserves-runtime-and-routes','python-runtime-visible-in-source');

  const path=await h.record({status:'passed',target:'python-workspace',checked,python:sealed.artifact.toolchain.python,
    notCovered:['real-model','production-runsc','third-party-python-frameworks']});
  console.log('Python 应用验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,65}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'python-workspace',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/python-workspace\.mjs:\d+/)?.[0]??''));process.exitCode=1;
}finally{
  if(standalone)await stop(standalone);
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  await rm(directory,{recursive:true,force:true});
}
