export class RequestError extends Error {
  status: number;
  constructor(status: number,message: string,readonly code?:string) { super(message); this.status=status; }
}
let nextSession=0;
let authenticatedSession:number|null=null;
const sessionLossListeners=new Set<()=>void>();

export const beginApiSession=()=>{authenticatedSession=++nextSession;};
export const endApiSession=()=>{authenticatedSession=null;};
export function onSessionLoss(listener:()=>void){
  sessionLossListeners.add(listener);
  return ()=>{sessionLossListeners.delete(listener);};
}
export const isSessionFailure=(code:unknown)=>code==='SESSION_EXPIRED'||code==='SESSION_REQUIRED';

export function applicationPrefix(location=window.location):string {
  const ip=/^\d+(?:\.\d+){3}$/.test(location.hostname)||location.hostname.startsWith('[');
  return ip?(/^\/app\/[a-z0-9-]{6,38}(?=\/|$)/.exec(location.pathname)?.[0]??''):'';
}

export async function apiFetch(url:string,options?:RequestInit):Promise<Response>{
  const sentIn=authenticatedSession;
  const response=await fetch(url.startsWith('/api/')?applicationPrefix()+url:url,options);
  if(response.status===401&&sentIn!==null&&sentIn===authenticatedSession&&!options?.signal?.aborted){
    const failure=await response.clone().json().catch(()=>null);
    if(sentIn===authenticatedSession&&!options?.signal?.aborted&&isSessionFailure(failure?.code)){
      endApiSession();
      for(const listener of sessionLossListeners)listener();
    }
  }
  return response;
}
export async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await apiFetch(url,options);
  const body = await response.json().catch(()=>({}));
  if (!response.ok) throw new RequestError(response.status,body.message || '请求失败',body.code);
  return body as T;
}
export function post<T>(path:string,data:unknown,key?:string) {
  return api<T>(path,{method:'POST',headers:{'content-type':'application/json',
    ...(key?{'Idempotency-Key':key}:{})}, body:JSON.stringify(data)});
}
export function reason(error:unknown) { return error instanceof Error ? error.message : '请求失败'; }
export const validId=(value:unknown):value is string=>typeof value==='string' && /^[0-9a-f-]{36}$/i.test(value);
