import {apiFetch,RequestError} from './requests';
import {browserStorageRequest} from '../server/storage-browser.mjs';

export type StoredEntry={
  id:string;path:string;kind:'file'|'folder';size:number;sha256:string|null;media_type:string|null;created_at:string;updated_at:string;
};
export type StorageDownload={href:string;name:string};
export const maxObjectBytes=100*1024*1024;

export function storageUrl(base:string,bucket:string,query:Record<string,string>,suffix=''){
  return base+'/buckets/'+encodeURIComponent(bucket)+suffix+'?'+new URLSearchParams(query);
}

async function binaryResponse(response:Response){
  if(response.ok)return response;
  const error=await response.json().catch(()=>({}));
  throw new RequestError(response.status,error.message??'文件传输失败',error.code);
}

export async function uploadObject(url:string,data:Blob){
  if(data.size>maxObjectBytes)throw new Error('文件超过 100 MiB');
  const response=await binaryResponse(await apiFetch(url,{method:'PUT',headers:{'Content-Type':'application/octet-stream'},body:data,
    signal:AbortSignal.timeout(110000)}));
  return response.json() as Promise<StoredEntry>;
}

type Scope={project:string;version:string;generation?:number;previewId?:string};
export async function appStorageRequest(value:unknown,{project,version,generation,previewId}:Scope,
  offerDownload:(file:StorageDownload)=>void){
  const base=previewId?'/api/previews/'+previewId+'/storage':'/api/runtime/'+project+'/storage';
  const scope:Record<string,string>=previewId?{}:{version,generation:String(generation)};
  try{return await browserStorageRequest(base,scope,value,{offerDownload,request:apiFetch});}
  catch(error){
    if(error instanceof Error&&'status' in error&&typeof error.status==='number'){
      throw new RequestError(error.status,error.message,'code' in error&&typeof error.code==='string'?error.code:undefined);
    }
    throw error;
  }
}
