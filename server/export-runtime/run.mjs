import http from 'node:http';
import {spawn,execFile,execFileSync} from 'node:child_process';
import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {lstat,mkdir,readFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {applicationRows,checkedApplicationRows,storedApplicationRows,visibleApplicationRows} from './runtime/application-data.mjs';
import {matchApplicationRoute,validateApplicationResult} from './runtime/application-routes.mjs';
import {Problem} from './runtime/problem.mjs';
import {sandboxContainer} from './runtime/sandbox-policy.mjs';
import {applicationPath,isPythonProfile,MAX_WORKSPACE_PAGES,normalizeDataTables,PYTHON_ASGI_PROFILE} from './runtime/workspace-contract.mjs';
import {localStorage} from './runtime/storage.mjs';
import {browserStorageRequest} from './runtime/storage-browser.mjs';

const relative=(path)=>new URL(path,import.meta.url);
const digest=value=>createHash('sha256').update(value).digest('hex');
const manifest=JSON.parse(await readFile(relative('./atoms-project.json'),'utf8'));
if(manifest.format!=='atoms-project-export-v1'||!['static','budget','data'].includes(manifest.kind)){
  throw new Error('本机运行器无法识别此导出清单');
}
const staticOnly=manifest.kind==='static';
const tables=normalizeDataTables(manifest.kind,manifest.tables);
async function checkedFile(path){
  const data=await readFile(relative('./'+path));
  if(digest(data)!==manifest.sha256?.[path])throw new Error('导出产物摘要不匹配');
  return data.toString('utf8');
}
const paths=manifest.pages??['/'];
if(!Array.isArray(paths)||paths.length>MAX_WORKSPACE_PAGES||paths[0]!=='/'||new Set(paths).size!==paths.length||!paths.every(applicationPath)){
  throw new Error('导出清单中的页面路由无效');
}
const python=isPythonProfile(manifest.profile);
const asgi=manifest.profile===PYTHON_ASGI_PROFILE;
if(asgi&&(!/^[a-f0-9]{64}$/.test(manifest.toolchain?.pythonDependencies)||!/^sha256:[a-f0-9]{64}$/.test(manifest.toolchain?.image))){
  throw new Error('导出清单缺少 Python ASGI 依赖锁摘要');
}
const [pages,backend,guest]=await Promise.all([
  Promise.all(paths.map(async path=>[path,await checkedFile(staticOnly?'dist'+(path==='/'?'':path)+'/index.html':
    path==='/'?'dist/application.html':'dist/pages'+path+'/index.html')])),
  staticOnly?null:checkedFile(python?'dist/backend.python.json':'dist/backend.mjs'),
  staticOnly?null:checkedFile(python?'runtime/python-web.py':'runtime/sandbox-guest.mjs'),
]);
const application=new Map(pages);
const runtime=process.env.ATOMS_EXPORT_RUNTIME||'docker';
const image=process.env.ATOMS_EXPORT_IMAGE||(asgi?manifest.toolchain.image:python?'python:3.12-slim':'node:22-bookworm-slim');
const port=Number(process.env.ATOMS_EXPORT_PORT||3000);
if(!Number.isInteger(port)||port<0||port>65535||
  (!staticOnly&&(!['docker','runsc'].includes(runtime)||!/^[a-zA-Z0-9][a-zA-Z0-9./:_@-]{0,240}$/.test(image)))){
  throw new Error('本机运行配置无效');
}

// Explicitly choose a local Docker context. The backend receives only its current record snapshot.
const dockerEnv={...process.env};
delete dockerEnv.DOCKER_HOST;
delete dockerEnv.DOCKER_CONTEXT;
const dockerArgs=[];
if(!staticOnly){
  const dockerContext=process.env.ATOMS_EXPORT_DOCKER_CONTEXT||execFileSync('docker',['context','show'],{
    encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:5000,
  }).trim();
  if(!/^[\w.-]{1,80}$/.test(dockerContext))throw new Error('Docker 上下文名称无效');
  dockerArgs.push('--context',dockerContext);
  const dockerRead=args=>execFileSync('docker',[...dockerArgs,...args],{
    env:dockerEnv,encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:6000,
  }).trim();
  const endpoint=dockerRead(['context','inspect',dockerContext,'--format','{{.Endpoints.docker.Host}}']);
  if(!endpoint.startsWith('unix://'))throw new Error('只允许本机 Unix Docker 套接字');
  dockerRead(['image','inspect',image,'--format','{{.Id}}']);
  if(runtime==='runsc'&&!JSON.parse(dockerRead(['info','--format','{{json .Runtimes}}'])).runsc){
    throw new Error('本机 Docker 没有注册 runsc');
  }
}

process.umask(0o077);
const stateDirectory=relative('./.atoms-data/');
const statePath=fileURLToPath(relative('./.atoms-data'));
await mkdir(statePath,{recursive:true,mode:0o700});
if(!(await lstat(statePath)).isDirectory())throw new Error('本机数据目录无效');
const db=new DatabaseSync(fileURLToPath(new URL('application.sqlite',stateDirectory)));
db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
  CREATE TABLE IF NOT EXISTS project(id TEXT NOT NULL,kind TEXT NOT NULL,slot INTEGER PRIMARY KEY CHECK(slot=1));
  CREATE TABLE IF NOT EXISTS snapshots(slot INTEGER PRIMARY KEY CHECK(slot=1), revision INTEGER NOT NULL, rows TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mutations(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result TEXT NOT NULL);`);
db.prepare('INSERT OR IGNORE INTO project(id,kind,slot) VALUES (?,?,1)').run(manifest.project.id,manifest.kind);
const owner=db.prepare('SELECT id,kind FROM project WHERE slot=1').get();
if(owner.id!==manifest.project.id||owner.kind!==manifest.kind)throw new Error('本地数据目录属于另一个项目或数据契约');
const handleStorage=localStorage(db,statePath,manifest.storageBuckets);
db.exec("INSERT OR IGNORE INTO snapshots VALUES (1,0,'[]')");
const readSnapshot=db.prepare('SELECT revision,rows FROM snapshots WHERE slot=1');
const readMutation=db.prepare('SELECT fingerprint,result FROM mutations WHERE id=?');
const saveSnapshot=db.prepare('UPDATE snapshots SET revision=revision+1, rows=? WHERE slot=1 AND revision=?');
const saveMutation=db.prepare('INSERT INTO mutations(id,fingerprint,result) VALUES (?,?,?)');
const readState=()=>{
  const snapshot=readSnapshot.get();
  const stored=JSON.parse(snapshot.rows);
  return {revision:snapshot.revision,stored,rows:visibleApplicationRows(manifest.kind,stored,tables)};
};
const requestId=value=>typeof value==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

const children=new Map();
const maxActive=3;
const run=randomUUID();
let stopping=false;
function execute(operation,rows,input,route){
  if(stopping||children.size>=maxActive)throw new Problem(429,'本机运行队列繁忙');
  const name='atoms-export-'+randomUUID();
  const args=sandboxContainer({name,image,runtime,language:python?'python':'node',labels:['atoms.export='+run]},guest);
  return new Promise((resolve,reject)=>{
    const child=spawn('docker',[...dockerArgs,...args],{env:dockerEnv,stdio:['pipe','pipe','ignore']});
    const output=[];
    let bytes=0,terminating=false;
    function abort(){
      if(terminating)return;
      terminating=true;
      execFile('docker',[...dockerArgs,'rm','-f',name],{env:dockerEnv,timeout:5000},()=>{child.kill('SIGKILL');});
    }
    children.set(name,abort);
    const timer=setTimeout(abort,8000);
    child.stdout.on('data',chunk=>{
      bytes+=chunk.length;
      if(bytes>512000)abort();else output.push(chunk);
    });
    child.on('error',()=>reject(new Problem(503,'隔离运行进程不可用')));
    child.stdin.on('error',()=>{});
    child.on('close',exit=>{
      clearTimeout(timer);
      children.delete(name);
      if(exit!==0||terminating)return reject(new Problem(422,'隔离后端未能执行请求'));
      try{resolve(JSON.parse(Buffer.concat(output).toString('utf8')));}
      catch{reject(new Problem(422,'隔离后端返回无效结果'));}
    });
    child.stdin.end(JSON.stringify({artifact:{kind:manifest.kind,backend,...(python?{profile:manifest.profile}:{}),
      ...(asgi?{pythonDependencies:manifest.toolchain.pythonDependencies}:{})},operation,rows,input,route}));
  });
}
async function jsonBody(req){
  const chunks=[];
  let bytes=0;
  for await(const part of req){
    bytes+=part.length;
    if(bytes>192*1024)throw new Problem(413,'请求超过大小限制');
    chunks.push(part);
  }
  try{return JSON.parse(Buffer.concat(chunks));}
  catch{throw new Problem(400,'请求 JSON 无效');}
}
async function operation(body){
  if(staticOnly)throw new Problem(422,'此静态应用没有业务后端');
  const {action,input={},key}=body||{};
  const custom=action==='route'?matchApplicationRoute(manifest.routes,body.route,input):null;
  if(action==='read'||custom?.route.mode==='read'){
    const current=readState();
    const result=await execute('read',current.rows,custom?.input??{},custom?.route);
    const value=custom?validateApplicationResult(manifest.kind,custom.route,result):{rows:checkedApplicationRows(manifest.kind,result?.rows,tables)};
    return {revision:current.revision,...value};
  }
  const revision=custom?body.revision:input?.revision;
  if((!custom&&action!=='save')||!requestId(key)||!Number.isSafeInteger(revision)||revision<0){
    throw new Problem(422,'保存请求或数据版本无效');
  }
  const normalized=custom?custom.input:{rows:checkedApplicationRows(manifest.kind,input.rows,tables),revision};
  const fingerprint=digest(JSON.stringify([manifest.artifactHash,normalized,...(custom?[revision,custom.route.method,custom.route.path]:[])]));
  function prior(){
    const outcome=readMutation.get(key);
    if(!outcome)return null;
    if(outcome.fingerprint!==fingerprint)throw new Problem(409,'请求已用于其他修改');
    return JSON.parse(outcome.result);
  }
  const completed=prior();
  if(completed)return completed;
  const current=readState();
  if(current.revision!==revision)throw new Problem(409,'数据已变化，请刷新后重试');
  const result=await execute('save',current.rows,normalized,custom?.route);
  const validated=custom?validateApplicationResult(manifest.kind,custom.route,result):{rows:applicationRows(manifest.kind,result?.rows)};
  const packed=storedApplicationRows(manifest.kind,validated.rows,current.stored,tables);
  db.exec('BEGIN IMMEDIATE');
  try{
    const recorded=prior();
    if(recorded){db.exec('COMMIT');return recorded;}
    if(!saveSnapshot.run(JSON.stringify(packed),revision).changes)throw new Problem(409,'数据已变化，请刷新后重试');
    const next=custom?{data:validated.data,revision:revision+1}:{rows:visibleApplicationRows(manifest.kind,packed,tables),revision:revision+1};
    saveMutation.run(key,fingerprint,JSON.stringify(next));
    db.exec('COMMIT');
    return next;
  }catch(error){db.exec('ROLLBACK');throw error;}
}

const secret=randomBytes(32).toString('base64url');
const channel=manifest.channel;
const nonce=randomBytes(18).toString('base64');
const trusted=({channel,secret,paths},storageRequest)=>{
  const iframe=document.querySelector('iframe');
  const page=location.pathname;
  const offer=document.querySelector('#download-offer');
  const download=document.querySelector('#download-file');
  const close=document.querySelector('#download-close');
  const detail=document.querySelector('#download-status');
  const headers={'X-Atoms-Export-Token':secret};
  let pendingDownload;
  function offerDownload(file){
    pendingDownload=file;
    download.textContent='下载 '+file.name;
    detail.textContent='';
    offer.hidden=false;
  }
  close.addEventListener('click',()=>{offer.hidden=true;pendingDownload=null;});
  download.addEventListener('click',async()=>{
    const file=pendingDownload;
    if(!file)return;
    download.disabled=true;
    detail.textContent='正在读取文件…';
    try{
      const result=await storageRequest('/storage',{}, {action:'get',bucket:file.bucket,key:file.key},{headers});
      const url=URL.createObjectURL(result);
      const link=document.createElement('a');
      link.href=url;link.download=file.name;link.click();
      setTimeout(()=>URL.revokeObjectURL(url),5000);
      if(pendingDownload===file){offer.hidden=true;pendingDownload=null;}
    }catch(error){if(pendingDownload===file)detail.textContent=error.message||'下载失败';}
    finally{download.disabled=false;}
  });
  addEventListener('message',async event=>{
    const value=event.data;
    if(event.source!==iframe.contentWindow||value?.atoms!==channel||(value.page??'/')!==page)return;
    if(typeof value.navigate==='string'&&paths.includes(value.navigate)){
      location.assign(value.navigate);return;
    }
    if(typeof value.id!=='string')return;
    try{
      if(value.operation==='storage'){
        const result=await storageRequest('/storage',{},value.input,{headers,offerDownload});
        iframe.contentWindow.postMessage({atoms:channel,id:value.id,result},'*');
        return;
      }
      const response=await fetch('/runtime',{method:'POST',headers:{'content-type':'application/json','x-atoms-export-token':secret},
        body:JSON.stringify({action:value.operation,key:value.key,input:value.input,route:value.route,revision:value.revision})});
      const body=await response.json();
      iframe.contentWindow.postMessage({atoms:channel,id:value.id,...(response.ok?{result:body}:{error:body.message,status:response.status})},'*');
    }catch(error){iframe.contentWindow.postMessage({atoms:channel,id:value.id,error:error.message||'本机应用服务不可用',status:error.status??503},'*');}
  });
  iframe.src='/__atoms_application?page='+encodeURIComponent(page);
};
const html='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">'+
  '<title>Atoms 应用本机运行</title><style nonce="'+nonce+'">html,body{height:100%;margin:0}body{display:flex;flex-direction:column}'+
  'iframe{border:0;width:100%;flex:1}#download-offer{padding:9px 12px;background:#e9f3e7;color:#182a1c;font:14px system-ui}'+
  '#download-offer button{margin-right:8px}</style>'+
  '<div id="download-offer" hidden><button id="download-file" type="button"></button><button id="download-close" type="button">取消</button>'+
  '<span id="download-status" role="status"></span></div><iframe title="应用预览" sandbox="allow-scripts"></iframe>'+
  '<script nonce="'+nonce+'">('+trusted.toString()+')('+
  JSON.stringify({channel,secret,paths}).replaceAll('<','\\u003c')+',('+browserStorageRequest.toString()+'));</script></html>';
let host;
function requireRuntimeSession(req){
  const supplied=req.headers['x-atoms-export-token'];
  const origin=req.headers.origin;
  if(((req.method!=='GET'||origin!==undefined)&&origin!=='http://'+host)||typeof supplied!=='string'||supplied.length!==secret.length||
    !/^[A-Za-z0-9_-]+$/.test(supplied)||!timingSafeEqual(Buffer.from(supplied),Buffer.from(secret))){
    throw new Problem(403,'请求来源不受信任');
  }
}
const server=http.createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  function reply(code,value){res.writeHead(code,{'Content-Type':'application/json;charset=utf-8'}).end(JSON.stringify(value));}
  try{
    if(!host||req.headers.host!==host)throw new Problem(403,'只接受本机运行入口');
    if(!req.url?.startsWith('/')||req.url.startsWith('//'))throw new Problem(404,'本机应用路由不可用');
    const url=new URL(req.url,'http://'+host);
    if(req.method==='GET'&&application.has(url.pathname)){
      res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Content-Security-Policy':
        "default-src 'none';frame-ancestors 'none';frame-src 'self';connect-src 'self';base-uri 'none';script-src 'nonce-"+nonce+"';style-src 'nonce-"+nonce+"'"}).end(html);
    }else if(req.method==='GET'&&url.pathname==='/__atoms_application'){
      const page=application.get(url.searchParams.get('page'));
      if(page===undefined)throw new Problem(404,'本机应用路由不可用');
      res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Content-Security-Policy':"sandbox allow-scripts;frame-ancestors 'self'"}).end(page);
    }else if(req.method==='POST'&&url.pathname==='/runtime'){
      requireRuntimeSession(req);
      reply(200,await operation(await jsonBody(req)));
    }else if(url.pathname.startsWith('/storage/')){
      requireRuntimeSession(req);
      await handleStorage(req,res,url,reply,jsonBody);
    }else{
      reply(404,{message:'本机应用路由不可用'});
    }
  }catch(error){
    if(!res.destroyed&&!res.headersSent)reply(error instanceof Problem?error.status:500,
      {message:error instanceof Problem?error.message:'本机应用运行失败'});
  }
});
server.requestTimeout=100000;
server.listen(port,'127.0.0.1',()=>{
  host='127.0.0.1:'+server.address().port;
  console.log('Atoms 本机应用 http://'+host);
});
for(const name of ['SIGINT','SIGTERM'])process.once(name,()=>{
  stopping=true;
  for(const halt of children.values())halt();
  server.close(()=>db.close());
});
