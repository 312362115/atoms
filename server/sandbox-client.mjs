import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { runnerSocket } from './config.mjs';
import { Problem } from './db.mjs';
import { MAX_BUILD_WIRE_BYTES } from './workspace-contract.mjs';
import { MAX_EXTRACT_WIRE_BYTES } from './attachment-contract.mjs';
import { MAX_PROJECT_IMPORT_RESULT_BYTES } from './project-import-contract.mjs';
import { MAX_VIDEO_RESULT_WIRE_BYTES } from './video-contract.mjs';

function signalRunner(id) {
  return new Promise(resolve=>{
    const req=http.request({socketPath:runnerSocket,path:'/execute/'+id,method:'DELETE',
      signal:AbortSignal.timeout(10000)},res=>{
      res.resume();
      res.on('end',()=>resolve(res.statusCode===204));
      res.on('error',()=>resolve(false));
    });
    req.on('error',()=>resolve(false));
    req.end();
  });
}

export function sandbox(payload,observe,signal) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const id=signal?randomUUID():null;
  let cancellation;
  const cancel=()=>{cancellation??=signalRunner(id);};
  signal?.addEventListener('abort',cancel,{once:true});
  const running=new Promise((resolve,reject)=>{
    const req=http.request({socketPath:runnerSocket,path:'/execute',method:'POST',
      headers:{'content-type':'application/json','X-Atoms-Operation':payload.operation,...(id?{'X-Atoms-Execution-Id':id}:{})},
      signal:AbortSignal.timeout(28000)},res=>{
      const timing=res.headers['x-atoms-runner-timing'];
      if (observe && typeof timing==='string') {
        try { observe(JSON.parse(timing)); } catch { /* Timing is diagnostic only. */ }
      }
      const chunks=[];
      let size=0;
      const limit=payload.operation==='compile'?MAX_BUILD_WIRE_BYTES:payload.operation==='extract'?MAX_EXTRACT_WIRE_BYTES:
        payload.operation==='inspect-project'?MAX_PROJECT_IMPORT_RESULT_BYTES:
        payload.operation==='normalize-video'?MAX_VIDEO_RESULT_WIRE_BYTES:512000;
      res.on('data',chunk=>{
        size+=chunk.length;
        if(size>limit){
          res.destroy(new Error('response limit'));
        }
        else chunks.push(chunk);
      });
      res.on('error',()=>reject(new Problem(503,'隔离运行器响应中断')));
      res.on('end',()=>{
        if (res.statusCode===429) return reject(new Problem(429,'隔离执行队列繁忙，请稍后重试'));
        if (res.statusCode!==200) return reject(new Problem(res.statusCode===422?422:503,'隔离执行未通过或运行器不可用'));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Problem(503,'隔离运行器返回无效结果')); }
      });
    });
    req.on('error',()=>reject(new Problem(503,'隔离运行器不可用')));
    req.end(JSON.stringify(payload));
  });
  return running.finally(async()=>{
    signal?.removeEventListener('abort',cancel);
    if (cancellation) await cancellation;
    signal?.throwIfAborted();
  });
}

export function sandboxReady() {
  return new Promise(resolve=>{
    const request=http.get({socketPath:runnerSocket,path:'/health/live',signal:AbortSignal.timeout(1200)},response=>{
      response.resume();
      resolve(response.statusCode===200);
    });
    request.on('error',()=>resolve(false));
  });
}

export function sandboxCapacity() {
  return new Promise(resolve=>{
    const request=http.get({socketPath:runnerSocket,path:'/health/capacity',signal:AbortSignal.timeout(1200)},response=>{
      if(response.statusCode!==200){response.resume();resolve(null);return;}
      let body='';
      response.setEncoding('utf8');
      response.on('data',chunk=>{
        body+=chunk;
        if(body.length>2048){response.destroy();resolve(null);}
      });
      response.on('end',()=>{
        try{
          const {active,limit,pending,pending_limit,checking,check_limit,warm_read}=JSON.parse(body);
          const numbers=[active,limit,pending,pending_limit,checking,check_limit];
          resolve(numbers.every(value=>Number.isSafeInteger(value)&&value>=0)&&typeof warm_read==='boolean'
            ?{active,limit,pending,pending_limit,checking,check_limit,warm_read}:null);
        }
        catch{resolve(null);}
      });
      response.on('error',()=>resolve(null));
    });
    request.on('error',()=>resolve(null));
  });
}
