import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { mkdir, chmod, readFile, lstat, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { production, runnerSocket } from './config.mjs';
import { runnerQueue } from './runner-queue.mjs';
import { isId } from './db.mjs';
import { sandboxContainer } from './sandbox-policy.mjs';
import {buildOperation,isPythonProfile,MAX_BUILD_WIRE_BYTES,MAX_RUNTIME_WIRE_BYTES,MAX_WORKSPACE_BYTES} from './workspace-contract.mjs';
import {MAX_ATTACHMENT_WIRE_BYTES,MAX_EXTRACT_WIRE_BYTES} from './attachment-contract.mjs';
import {MAX_PROJECT_IMPORT_RESULT_BYTES,MAX_PROJECT_IMPORT_WIRE_BYTES} from './project-import-contract.mjs';
import {MAX_VISUAL_ASSET_WIRE_BYTES} from './visual-assets.mjs';
import {MAX_VIDEO_RESULT_WIRE_BYTES,MAX_VIDEO_UPLOAD_WIRE_BYTES} from './video-contract.mjs';

const mode = process.env.SANDBOX_PROVIDER || 'docker';
if (!['docker','runsc'].includes(mode) || (production && mode !== 'runsc')) {
  throw new Error('生产运行器必须使用 runsc');
}
let releaseImage;
try{
  const release=JSON.parse(await readFile(new URL('../release-manifest.json',import.meta.url),'utf8'));
  releaseImage=release?.sandbox?.id;
  if (!/^sha256:[a-f0-9]{64}$/.test(releaseImage??'')) throw new Error('部署包缺少有效的沙箱镜像 ID');
}catch(error){if(error?.code!=='ENOENT')throw error;}
const configuredImage = process.env.ATOMS_SANDBOX_IMAGE || releaseImage || 'atoms-sandbox:local';
const source = await readFile(new URL('./sandbox-guest.mjs',import.meta.url),'utf8');
const pythonSource = await readFile(new URL('./python-web.py',import.meta.url),'utf8');
const timing = process.env.ATOMS_RUNTIME_TIMING === '1';
const guestMarker = 'atoms-guest-start\n';
await mkdir(dirname(runnerSocket), {recursive:true,mode:0o700});
const docker = promisify(execFile);
const { stdout: runtimes } = await docker('docker',['info','--format','{{json .Runtimes}}'],{timeout:12000});
if (mode === 'runsc' && !JSON.parse(runtimes).runsc) throw new Error('Docker 未配置 runsc runtime');
const imageId=(await docker('docker',['image','inspect',configuredImage,'--format','{{.Id}}'],{timeout:5000})).stdout.trim();
if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error('沙箱镜像 ID 无效');
if (releaseImage&&releaseImage!==imageId) throw new Error('沙箱镜像与部署包清单不一致');
try {
  const entry=await lstat(runnerSocket);
  if (!entry.isSocket()) throw new Error('Runner 路径已被非套接字文件占用');
  await new Promise((resolve,reject)=>{
    const ping=createConnection(runnerSocket);
    ping.on('connect',()=>{ping.end();reject(new Error('已有运行中的 Runner'));});
    ping.on('error',error=>error.code==='ECONNREFUSED'?resolve():reject(error));
  });
  await unlink(runnerSocket);
} catch(error) {
  if (error.code !== 'ENOENT') throw error;
}

const queue = runnerQueue();
const active = new Map();
const owner=createHash('sha256').update(runnerSocket).digest('hex').slice(0,32);
let ready=false;
const jobs=new Map();
const preCancelled=new Map();
function destroy(name) {
  return docker('docker',['rm','-f',name],{timeout:5000}).catch(error=>{
    if (!/No such container/i.test(error.stderr||'')) console.error('隔离实例清理待对账',name);
  });
}
// A prepared process waits at the same stdin boundary as a cold execution.
// It is given one request and then exits; it never sees another request's data.
function createGuest(operation,language='node') {
  const check=buildOperation(operation);
  const importing=operation==='inspect-project';
  const video=operation==='normalize-video';
  const document=operation==='extract'||importing||video;
  const name='atoms-exec-'+randomUUID();
  const args=sandboxContainer({name,image:imageId,runtime:mode,candidate:check,document,language,
    labels:['atoms.sandbox=1','atoms.runner='+owner]},language==='python'?pythonSource:source);

  const started=performance.now();
  const child=spawn('docker',args,{stdio:['pipe','pipe','pipe']});
  active.set(name,child);
  const output=[];
  let outputSize=0;
  let markerBuffer='';
  let readyAt;
  let stopped=false;
  let cleanup;
  let closed=false;
  const kill=()=>{
    if (closed||stopped) return;
    stopped=true;
    cleanup=destroy(name);
    child.kill('SIGKILL');
  };
  child.stdin.on('error',()=>{});
  child.stderr.setEncoding('utf8').on('data',chunk=>{
    if (readyAt!==undefined) return;
    markerBuffer=(markerBuffer+chunk).slice(-512);
    if (markerBuffer.includes(guestMarker)) readyAt=performance.now();
  });
  child.stdout.on('data',chunk=>{
    outputSize+=chunk.length;
    const limit=check?MAX_BUILD_WIRE_BYTES:importing?MAX_PROJECT_IMPORT_RESULT_BYTES:video?MAX_VIDEO_RESULT_WIRE_BYTES:document?MAX_EXTRACT_WIRE_BYTES:512000;
    if (outputSize>limit)kill();
    else output.push(chunk);
  });
  child.on('error',()=>{stopped=true;});
  const done=new Promise(resolve=>child.on('close',async status=>{
    closed=true;
    if (cleanup) await cleanup;
    active.delete(name);
    resolve(status);
  }));
  return {
    done,kill,
    async execute(payload,metrics,prepared=false,response,signal) {
      const dispatched=performance.now();
      metrics.prepared=prepared;
      metrics.warmReady=prepared&&readyAt!==undefined;
      const timeout=setTimeout(kill,video?25000:check?23000:document?17000:7500);
      response.once('close',kill);
      signal?.addEventListener('abort',kill,{once:true});
      if (response.destroyed || signal?.aborted) kill();
      else child.stdin.end(JSON.stringify(payload));
      try {
        const status=await done;
        metrics.executionMs=performance.now()-dispatched;
        if (readyAt!==undefined) {
          metrics.guestStartMs=Math.max(0,readyAt-dispatched);
          metrics.guestPreparationMs=readyAt-started;
        }
        if (status!==0 || stopped) throw new Error('guest failed');
        return JSON.parse(Buffer.concat(output).toString('utf8'));
      } finally { clearTimeout(timeout); response.off('close',kill); signal?.removeEventListener('abort',kill); }
    },
  };
}

let preparedRead;
function prepareRead(language='node') {
  if (preparedRead) return;
  const slot=queue.tryPrepareRead();
  if (!slot) return;
  const guest=createGuest('read',language);
  const reserved={guest,language,timer:undefined};
  preparedRead=reserved;
  reserved.timer=setTimeout(()=>{
    if (preparedRead===reserved) preparedRead=undefined;
    guest.kill();
  },12000);
  guest.done.then(()=>{
    clearTimeout(reserved.timer);
    if (preparedRead===reserved) preparedRead=undefined;
    slot.release();
  });
}

const sharedSocket = process.env.ATOMS_RUNNER_SOCKET_SHARED === '1';
process.umask(sharedSocket ? 0o007 : 0o077);
const server = http.createServer(async (req,res)=>{
  res.setHeader('content-type','application/json');
  if (req.method === 'GET' && req.url === '/health/live') {
    res.writeHead(ready?200:503).end(JSON.stringify({ok:ready}));
    return;
  }
  if (req.method === 'GET' && req.url === '/health/capacity') {
    res.writeHead(ready?200:503).end(JSON.stringify({...queue.capacity(),warm_read:Boolean(preparedRead)}));
    return;
  }
  if (!ready) { res.writeHead(503).end('{}'); return; }
  const cancellation=req.method==='DELETE' && req.url?.startsWith('/execute/') ? req.url.slice(9) : null;
  if (cancellation && isId(cancellation)) {
    const target=jobs.get(cancellation);
    if (target) {
      target.controller.abort();
      await target.done;
    } else {
      const now=Date.now();
      for (const [key,expires] of preCancelled) if (expires<=now) preCancelled.delete(key);
      if (preCancelled.size>=128) preCancelled.delete(preCancelled.keys().next().value);
      preCancelled.set(cancellation,now+30000);
    }
    res.writeHead(204).end();
    return;
  }
  if (req.method !== 'POST' || req.url !== '/execute') { res.writeHead(404).end('{}'); return; }
  const id=req.headers['x-atoms-execution-id'];
  const declared=req.headers['x-atoms-operation'];
  const operations=['compile','check','read','save','extract','inspect-project','normalize-video'];
  if(declared!==undefined&&!operations.includes(declared)){res.writeHead(422).end('{}');return;}
  if (id!==undefined && (!isId(id) || jobs.has(id))) { res.writeHead(409).end('{}'); return; }
  let complete;
  const job=id?{controller:new AbortController(),done:new Promise(resolve=>{complete=resolve;})}:null;
  if (job) {
    jobs.set(id,job);
    if ((preCancelled.get(id)||0)>Date.now()) job.controller.abort();
    preCancelled.delete(id);
  }
  const signal=job?.controller.signal;
  let slot;
  let read=false;
  let language='node';
  const metrics={queueMs:0};
  const timingHeader=()=>{ if (timing) res.setHeader('X-Atoms-Runner-Timing',JSON.stringify(metrics)); };
  try {
    const limit=declared==='inspect-project'?MAX_PROJECT_IMPORT_WIRE_BYTES:declared==='extract'?MAX_ATTACHMENT_WIRE_BYTES:
      declared==='normalize-video'?MAX_VIDEO_UPLOAD_WIRE_BYTES:
      declared==='compile'?MAX_WORKSPACE_BYTES+128*1024:declared==='check'?MAX_BUILD_WIRE_BYTES+MAX_VISUAL_ASSET_WIRE_BYTES:
      declared?MAX_RUNTIME_WIRE_BYTES:768000;
    const chunks=[];
    let size=0;
    for await (const chunk of req) {
      size+=chunk.length;
      if(size>limit){res.writeHead(413).end('{}');return;}
      chunks.push(chunk);
    }
    const payload=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (signal?.aborted) { res.writeHead(409).end('{}'); return; }
    if(!operations.includes(payload.operation)||(declared&&declared!==payload.operation)){res.writeHead(422).end('{}');return;}
    read=payload.operation==='read';
    if((read||payload.operation==='save')&&isPythonProfile(payload.artifact?.profile))language='python';
    if(read&&preparedRead&&preparedRead.language!==language){
      const previous=preparedRead;
      preparedRead=undefined;
      clearTimeout(previous.timer);
      previous.guest.kill();
    }
    if (read && preparedRead) {
      const prepared=preparedRead;
      preparedRead=undefined;
      clearTimeout(prepared.timer);
      const result=await prepared.guest.execute(payload,metrics,true,res,signal);
      metrics.outcome='executed';
      timingHeader();
      res.end(JSON.stringify(result));
      return;
    }
    slot=await queue.acquire(payload.operation,res,signal);
    metrics.queueMs=slot.queueMs;
    if (slot.kind==='aborted') { if(!res.destroyed)res.writeHead(409).end('{}'); return; }
    if (slot.kind!=='granted') {
      metrics.outcome=slot.kind;
      timingHeader();
      res.writeHead(slot.kind==='stopping'?503:429).end('{}');
      return;
    }
    const result=await createGuest(payload.operation,language).execute(payload,metrics,false,res,signal);
    metrics.outcome='executed';
    timingHeader();
    res.end(JSON.stringify(payload.operation==='compile'?{...result,image:imageId}:result));
  } catch {
    metrics.outcome='failed';
    if (!res.destroyed) { timingHeader(); res.writeHead(422).end('{}'); }
  } finally {
    slot?.release?.();
    if (job) { jobs.delete(id);complete(); }
    if (read) prepareRead(language);
  }
});
server.listen(runnerSocket,async()=>{
  try {
    await chmod(runnerSocket,sharedSocket?0o660:0o600);
    // Recover only containers owned by this socket, while the socket is held.
    const {stdout}=await docker('docker',['ps','-aq','--filter','label=atoms.runner='+owner],{timeout:10000});
    const orphans=stdout.split(/\s+/).filter(Boolean);
    if(orphans.some(id=>!/^[a-f0-9]{12,64}$/.test(id)))throw new Error('实例标识无效');
    if(orphans.length)await docker('docker',['rm','-f',...orphans],{timeout:15000});
    ready=true;
    prepareRead();
    console.log('Atoms 隔离运行器已就绪。');
  } catch {
    console.error('隔离运行器无法完成启动或清理旧实例');
    process.exitCode=1;
    server.close();
  }
});
for (const signal of ['SIGTERM','SIGINT']) process.on(signal,()=>{
  ready=false;
  queue.stop();
  for (const job of jobs.values()) job.controller.abort();
  server.close();
  for (const [name,child] of active) { destroy(name); child.kill('SIGKILL'); }
});
