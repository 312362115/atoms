import { readFile } from 'node:fs/promises';
import { measureSessionReads } from './capacity-probe.mjs';

class CapacityInputError extends Error {}

async function run() {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0') throw new CapacityInputError('容量验收需要启用 TLS 证书验证');
  const origin = new URL(process.env.ATOMS_CAPACITY_URL || 'invalid');
  if (origin.protocol !== 'https:' || origin.username || origin.password) throw new CapacityInputError('容量测试需要不含凭据的 HTTPS 应用地址');
  const sessionCount=Number(process.env.ATOMS_CAPACITY_SESSIONS??4);
  if (!Number.isInteger(sessionCount) || sessionCount<2 || sessionCount>10) throw new CapacityInputError('会话数量必须为 2 到 10');
  const file=process.env.ATOMS_CAPACITY_CREDENTIAL_FILE;
  if (!file) throw new Error('设置 ATOMS_CAPACITY_CREDENTIAL_FILE');
  const {username,password}=JSON.parse(await readFile(file,'utf8'));
  const route=(path)=>new URL(path,origin).href;
  const options=()=>({method:'POST',redirect:'error',signal:AbortSignal.timeout(10000)});
  const cookies=new Set();
  try {
    for(let i=0;i<sessionCount;i++){
      const login=await fetch(route('/api/session'),{...options(),
        headers:{origin:origin.origin,'content-type':'application/json'},body:JSON.stringify({username,password})});
      if (!login.ok) throw new Error('验收账号无法登录容量测试目标');
      const headers=login.headers.getSetCookie();
      const raw=headers.find(value=>value.startsWith('__Host-atoms-session='));
      const attributes=(raw?.split(';').slice(1)??[]).map(value=>value.trim().toLowerCase());
      if (!attributes.includes('secure') || !attributes.includes('httponly') || !attributes.includes('path=/') ||
          attributes.some(value=>value.startsWith('domain='))) {
        throw new CapacityInputError('容量验收需要生产应用会话');
      }
      const cookie=raw?.split(';')[0];
      if (!cookie || cookies.has(cookie)) throw new Error('每次登录都须得到独立应用会话');
      cookies.add(cookie);
    }
    const bootstrap=await fetch(route('/api/bootstrap'),{redirect:'error',headers:{cookie:[...cookies][0]},signal:AbortSignal.timeout(10000)});
    if (!bootstrap.ok) throw new Error('无法读取已发布应用');
    const {mode,project}=await bootstrap.json();
    if (mode!=='published'||!project?.version) throw new Error('容量测试地址必须是已发布的预算应用');
    const startedAt=new Date().toISOString();
    const result=await measureSessionReads(async cookie=>{
      const response=await fetch(route('/api/runtime/'+project.id),{...options(),
        headers:{origin:origin.origin,cookie,'content-type':'application/json'},
        body:JSON.stringify({version:project.version,generation:project.generation,operation:'read'})});
      await response.arrayBuffer();
      return response.status;
    },[...cookies]);
    console.log(JSON.stringify({...result,startedAt,finishedAt:new Date().toISOString()}));
    if (result.status!=='passed') process.exitCode=1;
  } finally {
    await Promise.allSettled([...cookies].map(cookie=>fetch(route('/api/session'),{method:'DELETE',redirect:'error',
      headers:{origin:origin.origin,cookie},signal:AbortSignal.timeout(10000)})));
  }
}

try { await run(); }
catch (error) {
  console.error(error instanceof CapacityInputError?error.message:'容量测试未运行或入口不可用。请检查私有 HTTPS 地址、证书和验收凭据文件。');
  process.exitCode=1;
}
