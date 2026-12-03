export function browserStorageRequest(base:string,scope:Record<string,string>,value:unknown,options:{
  headers?:Record<string,string>;
  request?:(url:string,options?:RequestInit)=>Promise<Response>;
  offerDownload:(file:{href:string;name:string;bucket:string;key:string})=>void;
}):Promise<unknown>;
