import {readFileSync,statSync} from 'node:fs';
import {digest,Problem} from './db.mjs';
import {canonicalJson} from './workspace-contract.mjs';
import {MAX_ATTACHMENT_BYTES} from './attachment-contract.mjs';
import {MAX_VIDEO_UPLOAD_BYTES} from './video-contract.mjs';

const configLimit=256*1024;
const responseLimit=2*1024*1024;
const loopback=new Set(['localhost','127.0.0.1','[::1]']);
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const nodeId=value=>typeof value==='string'&&/^[A-Za-z0-9:._-]{1,90}$/.test(value);
const providerError=(code='MEDIA_PROVIDER_UNAVAILABLE')=>new Problem(503,'媒体生成服务暂不可用',code);
const outputError=()=>new Problem(422,'生成服务未返回可用的媒体文件','MEDIA_OUTPUT_INVALID');
const allowedOutputs={image:/\.(?:png|jpe?g|webp)$/i,video:/\.(?:mp4|webm)$/i};

function workflow(kind,definition){
  if(!object(definition)||!object(definition.graph)||!object(definition.instruction))throw new Error('Invalid workflow');
  const {graph,source,output,instruction}=definition;
  if(Object.keys(graph).length>400||Object.entries(graph).some(([id,node])=>!nodeId(id)||!object(node?.inputs)||typeof node.class_type!=='string')){
    throw new Error('Invalid workflow nodes');
  }
  const hasNode=id=>nodeId(id)&&Object.hasOwn(graph,id);
  const sourceKey=kind==='image'?'image':'file';
  const sourceType=kind==='image'?'LoadImage':'LoadVideo';
  const outputType=kind==='image'?'SaveImage':'SaveVideo';
  if(![source,output,instruction.node].every(hasNode)||source===output||
    graph[source].class_type!==sourceType||graph[output].class_type!==outputType||
    typeof graph[source].inputs[sourceKey]!=='string'||typeof graph[output].inputs.filename_prefix!=='string'||
    typeof instruction.input!=='string'||!Object.hasOwn(graph[instruction.node].inputs,instruction.input)||
    typeof graph[instruction.node].inputs[instruction.input]!=='string')throw new Error('Invalid workflow fields');
  const reached=new Set();
  const pending=[output];
  while(pending.length){
    const id=pending.pop();
    if(reached.has(id))continue;
    reached.add(id);
    for(const value of Object.values(graph[id].inputs)){
      if(Array.isArray(value)&&value.length===2&&hasNode(value[0])&&Number.isInteger(value[1]))pending.push(value[0]);
    }
  }
  if(!reached.has(source)||!reached.has(instruction.node))throw new Error('Disconnected workflow');
  return {graph,source,sourceKey,output,instruction:{node:instruction.node,input:instruction.input}};
}

export function loadMediaConfig(env=process.env){
  if(!env.ATOMS_COMFY_ORIGIN&&!env.ATOMS_COMFY_WORKFLOWS)return {recipes:{},status:'disabled'};
  try{
    const base=new URL(env.ATOMS_COMFY_ORIGIN);
    if((base.protocol!=='https:'&&!(base.protocol==='http:'&&loopback.has(base.hostname)))||
      base.username||base.password||base.search||base.hash)throw new Error('Invalid endpoint');
    base.pathname=base.pathname.replace(/\/+$/,'')+'/';
    const path=env.ATOMS_COMFY_WORKFLOWS;
    const info=statSync(path);
    if(!info.isFile()||info.size>configLimit)throw new Error('Invalid workflow file');
    const definitions=JSON.parse(readFileSync(path,'utf8'));
    if(!object(definitions)||!Object.keys(definitions).length||Object.keys(definitions).some(kind=>!['image','video'].includes(kind))){
      throw new Error('Invalid workflow types');
    }
    const recipes=Object.fromEntries(Object.entries(definitions).map(([kind,definition])=>{
      const recipe=workflow(kind,definition);
      const provider=digest(base.href);
      return [kind,{...recipe,provider,hash:digest(JSON.stringify(canonicalJson(recipe)))}];
    }));
    return {base,token:env.ATOMS_COMFY_TOKEN?.trim(),recipes,status:'ready'};
  }catch{return {recipes:{},status:'invalid'};}
}

async function bytes(response,limit){
  if(Number(response.headers.get('content-length'))>limit){await response.body?.cancel();throw outputError();}
  if(!response.body)return Buffer.alloc(0);
  const reader=response.body.getReader();
  let total=0;
  const pieces=[];
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      total+=value.byteLength;
      if(total>limit){await reader.cancel();throw outputError();}
      pieces.push(Buffer.from(value));
    }
  }finally{reader.releaseLock();}
  return Buffer.concat(pieces,total);
}

async function request(config,route,{signal,body,limit=responseLimit,binary=false,missing=false,timeout=12000}={}){
  const headers=config.token?{Authorization:'Bearer '+config.token}:{};
  const asJson=body!==undefined&&!(body instanceof FormData);
  if(asJson)headers['Content-Type']='application/json';
  try{
    const response=await fetch(new URL(route,config.base),{method:body===undefined?'GET':'POST',headers,
      body:asJson?JSON.stringify(body):body,redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(timeout)])});
    if(!response.ok){
      await response.body?.cancel();
      if(response.status===404&&missing)return null;
      if([400,413,415,422].includes(response.status))throw new Problem(422,'媒体生成服务拒绝了输入或工作流','MEDIA_PROVIDER_REJECTED');
      if(response.status===401||response.status===403)throw new Problem(422,'媒体生成服务未授权当前请求','MEDIA_PROVIDER_AUTH');
      throw providerError();
    }
    const data=await bytes(response,limit);
    return binary?data:JSON.parse(data.toString('utf8'));
  }catch(error){
    signal.throwIfAborted();
    if(error instanceof Problem)throw error;
    throw providerError();
  }
}

const directory=id=>'atoms-remake/'+id;

export async function uploadRemakeSource(config,job,prepared,signal){
  const video=job.kind==='video';
  const filename=video?'source.webm':'source.webp';
  const subfolder=directory(job.id);
  const form=new FormData();
  form.set('image',new Blob([video?prepared.video:prepared.image],{type:prepared.mediaType}),filename);
  form.set('type','input');form.set('subfolder',subfolder);form.set('overwrite','true');
  const reply=await request(config,'upload/image',{body:form,signal,timeout:20000});
  if(reply?.name!==filename||reply?.type!=='input'||reply?.subfolder?.replaceAll?.('\\','/')!==subfolder){
    throw new Problem(422,'媒体生成服务未确认原素材','MEDIA_PROVIDER_INPUT');
  }
  return subfolder+'/'+filename;
}

export async function submitRemake(config,job,source,signal){
  const recipe=config.recipes[job.kind];
  const graph=structuredClone(recipe.graph);
  graph[recipe.source].inputs[recipe.sourceKey]=source;
  graph[recipe.instruction.node].inputs[recipe.instruction.input]=job.instruction||
    (job.kind==='image'?'基于原图重制。保持主体和构图。':'基于原视频重制。保持主体和镜头连续性。');
  graph[recipe.output].inputs.filename_prefix=directory(job.id)+'/result';
  const result=await request(config,'prompt',{body:{prompt_id:job.id,client_id:job.id,prompt:graph},signal});
  if(result?.prompt_id!==job.id)throw new Problem(422,'媒体生成服务未确认任务编号','MEDIA_PROVIDER_INCOMPATIBLE');
}

export async function readRemake(config,job,signal){
  const result=await request(config,'api/jobs/'+job.id,{missing:true,signal});
  if(result===null)return null;
  if(result.id!==job.id||!['pending','in_progress','completed','failed','cancelled'].includes(result.status)){
    throw new Problem(422,'媒体生成服务返回无法识别的任务','MEDIA_PROVIDER_INCOMPATIBLE');
  }
  return result;
}

export async function cancelRemake(config,id,signal){
  const response=await request(config,'api/jobs/'+id+'/cancel',{body:{},signal});
  if(typeof response?.cancelled!=='boolean')throw new Problem(422,'媒体生成服务未确认取消','MEDIA_PROVIDER_INCOMPATIBLE');
  return response.cancelled;
}

export async function downloadRemake(config,job,completed,signal){
  const output=completed.outputs?.[config.recipes[job.kind].output];
  const files=(job.kind==='video'?['images','video','videos','gifs']:['images']).flatMap(key=>Array.isArray(output?.[key])?output[key]:[]);
  const subfolder=directory(job.id);
  const file=files.find(item=>item?.type==='output'&&item.subfolder?.replaceAll?.('\\','/')===subfolder&&
    typeof item.filename==='string'&&/^result[_-][A-Za-z0-9_.-]{1,92}$/.test(item.filename)&&allowedOutputs[job.kind].test(item.filename));
  if(!file)throw outputError();
  const parameters=new URLSearchParams({filename:file.filename,subfolder,type:'output'});
  const limit=job.kind==='video'?MAX_VIDEO_UPLOAD_BYTES:MAX_ATTACHMENT_BYTES;
  const data=await request(config,'view?'+parameters,{binary:true,limit,signal,timeout:20000});
  return {data,extension:file.filename.split('.').at(-1).toLowerCase()};
}
