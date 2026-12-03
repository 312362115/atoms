import {MAX_PROJECT_IMPORT_BYTES} from './project-import-contract.mjs';
import {Problem} from './problem.mjs';

const ownerPattern=/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
const namePattern=/^[a-z0-9_.-]{1,100}$/i;
const revisionPattern=/^[a-f0-9]{40}$/i;
const origin='https://github.com';
const acceptJson='application/vnd.github+json';
const invalidSource=()=>new Problem(422,'请输入有效的 GitHub 仓库和分支，或完整的提交 SHA','GITHUB_SOURCE_INVALID');
const invalidReply=()=>new Problem(502,'GitHub 返回了无法识别的仓库响应','GITHUB_RESPONSE_INVALID');

export function githubSource(repository,ref){
  if(typeof repository!=='string'||repository.length>240||typeof ref!=='string'||ref.length>200)throw invalidSource();
  let path=repository.trim();
  if(path.includes('://')){
    let url;
    try{url=new URL(path);}catch{throw invalidSource();}
    if(url.origin!==origin||url.username||url.password||url.hash||url.search||/[\\%]/.test(path))throw invalidSource();
    // Use the supplied path so URL normalization never turns a different path into a repository.
    const supplied=/^https:\/\/github\.com\/([^#?]+)$/i.exec(path);
    if(!supplied)throw invalidSource();
    path=supplied[1];
  }
  const [owner,name,...rest]=path.replace(/\/$/,'').replace(/\.git$/i,'').split('/');
  if(rest.length||!ownerPattern.test(owner??'')||!namePattern.test(name??'')||name==='.'||name==='..')throw invalidSource();
  const selection=ref.trim();
  if(revisionPattern.test(selection))return {owner,name,ref:selection.toLowerCase(),tracking:false};
  if(selection&&(selection==='@'||selection.startsWith('-')||/[\x00-\x20\x7f~^:?*\[\\]/.test(selection)||
    selection.includes('..')||selection.includes('@{')||selection.endsWith('.')||
    selection.split('/').some(segment=>!segment||segment.startsWith('.')||segment.endsWith('.lock')))){
    throw invalidSource();
  }
  return {owner,name,ref:selection,tracking:true};
}

export function githubEndpoint(raw,otherwise){
  const url=new URL(raw||otherwise);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)throw new Error('GitHub 源码服务配置无效');
  return url;
}

export async function boundedGitHubBytes(response,max,error){
  if(Number(response.headers.get('content-length'))>max){await response.body?.cancel();throw error();}
  if(!response.body)throw invalidReply();
  const reader=response.body.getReader();
  const chunks=[];
  let total=0;
  try{
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      total+=value.byteLength;
      if(total>max){await reader.cancel();throw error();}
      chunks.push(value);
    }
  }finally{reader.releaseLock();}
  return Buffer.concat(chunks,total);
}

export function githubSourceClient({env=process.env,request=fetch}={}){
  const api=githubEndpoint(env.ATOMS_GITHUB_API_URL,'https://api.github.com');
  const archiveService=githubEndpoint(env.ATOMS_GITHUB_ARCHIVE_URL,'https://codeload.github.com');
  const configured=(env.ATOMS_GITHUB_READ_REPOSITORIES??'').split(',').map(value=>value.trim()).filter(Boolean);
  const repositories=new Set(configured.map(value=>{
    const {owner,name}=githubSource(value,'');
    return `${owner}/${name}`.toLowerCase();
  }));

  async function get(url,signal,headers){
    try{return await request(url,{method:'GET',headers,redirect:'manual',signal});}
    catch(error){
      if(signal.aborted&&signal.reason instanceof Problem)throw signal.reason;
      throw new Problem(502,error.name==='TimeoutError'?'读取 GitHub 超时':'暂时无法连接 GitHub','GITHUB_UNAVAILABLE');
    }
  }

  async function check(response){
    if(response.ok)return;
    await response.body?.cancel();
    if(response.status===404)throw new Problem(404,'找不到此仓库或分支，请检查名称和访问权限','GITHUB_SOURCE_UNAVAILABLE');
    if(response.status===429||response.status===403&&response.headers.get('x-ratelimit-remaining')==='0'){
      throw new Problem(429,'GitHub 请求额度已用完，请稍后再试','GITHUB_RATE_LIMIT');
    }
    if([401,403].includes(response.status))throw new Problem(403,'GitHub 未授予此仓库的读取权限','GITHUB_ACCESS_DENIED');
    throw new Problem(502,'GitHub 暂时无法提供源码','GITHUB_UNAVAILABLE');
  }

  async function download(source,signal,previous){
    const deadline=AbortSignal.any([AbortSignal.timeout(22000),...(signal?[signal]:[])]);
    const key=`${source.owner}/${source.name}`.toLowerCase();
    const token=repositories.has(key)?env.ATOMS_GITHUB_READ_TOKEN:undefined;
    const headers={'Accept':acceptJson,'X-GitHub-Api-Version':'2022-11-28','User-Agent':'atoms-workbench',
      ...(token?{Authorization:'Bearer '+token}:{})};
    const repositoryUrl=api.href.replace(/\/$/,'')+'/repos/'+encodeURIComponent(source.owner)+'/'+encodeURIComponent(source.name);
    const reply=await get(repositoryUrl,deadline,headers);
    await check(reply);
    let info;
    try{info=JSON.parse(await boundedGitHubBytes(reply,128*1024,invalidReply));}
    catch(error){if(error instanceof Problem)throw error;throw invalidReply();}
    if(!Number.isSafeInteger(info?.id)||info.id<=0||typeof info.private!=='boolean'||typeof info.full_name!=='string'||
      info.full_name.toLowerCase()!==key||(info.private&&!token))throw invalidReply();
    if(previous&&previous.id!==info.id)throw new Problem(409,'该仓库地址已指向另一个仓库','GITHUB_REPOSITORY_CHANGED');
    const resolved=githubSource(info.full_name,source.ref||info.default_branch);
    if(!resolved.ref)throw invalidReply();
    const refPath=source.tracking?'heads/'+resolved.ref:resolved.ref;
    const shaResponse=await get(repositoryUrl+'/commits/'+encodeURIComponent(refPath),deadline,{...headers,Accept:'application/vnd.github.sha'});
    await check(shaResponse);
    const revision=(await boundedGitHubBytes(shaResponse,128,invalidReply)).toString('utf8').trim().toLowerCase();
    if(!revisionPattern.test(revision)||(!source.tracking&&revision!==resolved.ref))throw invalidReply();
    if(revision===previous?.revision)throw new Problem(409,'此分支暂无尚未获取的提交','GITHUB_ALREADY_CURRENT');
    const archiveReply=await get(repositoryUrl+'/zipball/'+revision,deadline,headers);
    let contents=archiveReply;
    if(archiveReply.status===302){
      const location=archiveReply.headers.get('location');
      await archiveReply.body?.cancel();
      let redirect;
      try{redirect=new URL(location);}catch{throw invalidReply();}
      const normalized=redirect.pathname.toLowerCase();
      const base=archiveService.pathname.replace(/\/$/,'').toLowerCase();
      const prefix=base+'/'+key+'/';
      if(redirect.origin!==archiveService.origin||redirect.username||redirect.password||redirect.hash||
        ![prefix+'zip/'+revision,prefix+'legacy.zip/'+revision].includes(normalized))throw invalidReply();
      contents=await get(redirect,deadline,{'User-Agent':'atoms-workbench'});
    }
    await check(contents);
    const archive=await boundedGitHubBytes(contents,MAX_PROJECT_IMPORT_BYTES,
      ()=>new Problem(413,'GitHub 源码 ZIP 超过 48 MiB','IMPORT_ARCHIVE_LIMIT'));
    return {archive,filename:`${resolved.name}-${revision.slice(0,8)}.zip`,source:{id:info.id,owner:resolved.owner,name:resolved.name,
      ref:resolved.ref,revision,tracking:source.tracking}};
  }

  return {download};
}
