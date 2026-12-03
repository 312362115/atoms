import {createHash} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {Problem} from './problem.mjs';

export const defaultBucket='uploads';
export const maxBuckets=10;
export const chunkSize=1024*1024;
export const maxFileBytes=100*chunkSize;
export const maxEnvironmentBytes=512*chunkSize;
export const maxEntries=600;
export const entryFields='id,path,kind,size,sha256,media_type,created_at,updated_at';
const maximumTransfers=3;
let transfers=0;

export function bucketName(value){
  if(typeof value!=='string'||!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value)){
    throw new Problem(422,'文件桶名称需为 3 至 63 个小写字母、数字或连字符');
  }
  return value;
}

export function storageBucketNames(value=[]){
  if(!Array.isArray(value)||value.length>maxBuckets||new Set(value).size!==value.length){
    throw new Problem(422,'导出清单中的文件桶无效');
  }
  const names=value.map(bucketName);
  if(new Set([defaultBucket,...names]).size>maxBuckets)throw new Problem(422,'导出清单中的文件桶超过上限');
  return names;
}

export function objectKey(value,{root=false}={}){
  if(root&&(value===undefined||value===''))return '';
  if(typeof value!=='string'||Buffer.byteLength(value)>600||value!==value.normalize('NFC')){
    throw new Problem(422,'文件或文件夹路径无效');
  }
  const pieces=value.split('/');
  if(pieces.length>8||pieces.some(piece=>!piece||piece.length>100||piece!==piece.trim()||
    /[\p{Cc}\p{Cf}\\]/u.test(piece)||/[.]$/.test(piece))){
    throw new Problem(422,'文件或文件夹路径无效');
  }
  return value;
}

export function directoryOf(key){return key.slice(0,Math.max(0,key.lastIndexOf('/')));}
function displayName(key){return key.slice(key.lastIndexOf('/')+1);}
function fileMedia(header,key){
  const ascii=(start,end)=>header.toString('ascii',start,end);
  if(header.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))return 'image/png';
  if(header[0]===255&&header[1]===216&&header[2]===255)return 'image/jpeg';
  if(ascii(0,4)==='RIFF'&&ascii(8,12)==='WEBP')return 'image/webp';
  if(['GIF87a','GIF89a'].includes(ascii(0,6)))return 'image/gif';
  if(ascii(4,8)==='ftyp')return 'video/mp4';
  if(ascii(0,4)==='RIFF'&&ascii(8,12)==='WAVE')return 'audio/wav';
  if(header.subarray(0,4).equals(Buffer.from('1a45dfa3','hex'))&&/\.webm$/i.test(key))return 'video/webm';
  if(ascii(0,3)==='ID3'&&/\.mp3$/i.test(key))return 'audio/mpeg';
  if(/\.(?:txt|md|csv|json)$/i.test(key))return 'text/plain';
  return 'application/octet-stream';
}

export async function transfer(action){
  if(transfers>=maximumTransfers)throw new Problem(429,'文件传输繁忙，请稍后重试');
  transfers++;
  try{return await action();}
  finally{transfers--;}
}

export async function receiveUpload(req,key,save,stagingRoot=tmpdir()){
  if(req.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/octet-stream'||
    (req.headers['content-encoding']??'identity')!=='identity')throw new Problem(415,'请使用原始文件流上传');
  const length=req.headers['content-length'];
  if(length!==undefined&&(!/^\d{1,12}$/.test(length)||Number(length)>maxFileBytes))throw new Problem(413,'文件超过 100 MiB');
  return transfer(async()=>{
    const directory=await mkdtemp(join(stagingRoot,'atoms-object-'));
    const file=join(directory,'body');
    const hash=createHash('sha256');
    let size=0,header=Buffer.alloc(0);
    const stream=new Transform({transform(bytes,_encoding,done){
      size+=bytes.length;
      if(size>maxFileBytes){done(new Problem(413,'文件超过 100 MiB'));return;}
      if(header.length<18)header=Buffer.concat([header,bytes.subarray(0,18-header.length)]);
      hash.update(bytes);
      done(null,bytes);
    }});
    try{
      await pipeline(req,stream,createWriteStream(file,{flags:'wx',mode:0o600}),{signal:AbortSignal.timeout(90000)});
      if(length!==undefined&&size!==Number(length))throw new Problem(422,'文件未完整上传');
      return await save({file,size,sha256:hash.digest('hex'),mediaType:fileMedia(header,key)});
    }catch(error){
      if(error.name==='AbortError'||error.code==='ERR_STREAM_PREMATURE_CLOSE')throw new Problem(408,'文件上传中断，请重新上传');
      throw error;
    }finally{await rm(directory,{recursive:true,force:true});}
  });
}

export function checkEntryId(entry,id){
  if(id===undefined)return;
  if(typeof id!=='string'||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))throw new Problem(422,'请选择有效的文件或文件夹');
  if(entry.id!==id)throw new Problem(409,'该路径的文件已变化，请刷新后重试','STORAGE_FILE_CHANGED');
}

export async function streamObject(res,entry,readChunk){
  const stop=new AbortController();
  const disconnect=()=>stop.abort();
  const signal=AbortSignal.any([stop.signal,AbortSignal.timeout(90000)]);
  res.once('close',disconnect);
  try{
    const name=displayName(entry.path);
    const fallback=name.replace(/[^\x20-\x7e]|["\\]/g,'_');
    const utf8=encodeURIComponent(name).replace(/['()*]/g,value=>'%'+value.charCodeAt(0).toString(16));
    res.setHeader('Content-Disposition','attachment; filename="'+fallback+'"; filename*=UTF-8\'\''+utf8);
    res.setHeader('Content-Type','application/octet-stream');
    res.setHeader('Content-Length',String(entry.size));
    res.setHeader('X-Atoms-File-Media',entry.media_type);
    for(let part=0;part<Math.ceil(entry.size/chunkSize);part++){
      signal.throwIfAborted();
      const length=Math.min(chunkSize,entry.size-part*chunkSize);
      const bytes=await readChunk(part,length);
      if(bytes?.length!==length)throw new Problem(500,'已保存文件不完整');
      if(!res.write(bytes))await once(res,'drain',{signal});
    }
    res.end();
  }catch(error){
    if(res.headersSent||signal.aborted){res.destroy();return;}
    res.removeHeader('Content-Length');
    res.removeHeader('Content-Disposition');
    res.removeHeader('X-Atoms-File-Media');
    throw error;
  }finally{res.off('close',disconnect);}
}
