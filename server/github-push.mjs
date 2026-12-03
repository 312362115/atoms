import {createHash,randomUUID} from 'node:crypto';
import {artifactDigest,projectSourceFiles,restoreArtifact} from './artifact.mjs';
import {digest,isId,Problem,transaction} from './db.mjs';
import {boundedGitHubBytes,githubEndpoint,githubSource} from './github-source.mjs';
import {canonicalJson,workspacePath} from './workspace-contract.mjs';
import {MAX_VISUAL_ASSET_WIRE_BYTES,visualAssetBytes,visualAssetPath,visualMediaEntries} from './visual-assets.mjs';
import {queuePresence} from './followups.mjs';

const commitId=/^[0-9a-f]{40}$/;
const writable=new Set(['ADMIN','MAINTAIN','WRITE']);
const media=/\.(?:png|jpe?g|gif|webp|webm|mp4)$/;
const manifestPath='atoms.workspace.json';
const remoteChanged=()=>new Problem(409,'GitHub 分支已经有新提交，请先获取更新并审阅差异','GITHUB_REMOTE_ADVANCED');
const unavailable=()=>new Problem(503,'部署方尚未为该仓库启用推送','GITHUB_PUSH_UNCONFIGURED');
const unexpected=()=>new Problem(502,'GitHub 返回了无法确认的响应','GITHUB_PUSH_RESPONSE');
const uncertain=()=>new Problem(502,'推送结果待核对，请先检查远端结果','GITHUB_PUSH_UNKNOWN');
const busy=()=>new Problem(409,'有一项 GitHub 推送正在处理或等待核对','GITHUB_PUSH_BUSY');
const mediaConflict=()=>new Problem(409,'仓库中的可视化素材与其内容摘要不一致，请核对仓库文件','GITHUB_PUSH_MEDIA_CONFLICT');

const refQuery=`query AtomsSyncBranch($owner:String!,$name:String!,$ref:String!,$history:Boolean!){
  repository(owner:$owner,name:$name){databaseId isPrivate isArchived viewerPermission
    ref(qualifiedName:$ref){id target{oid ... on Commit {tree{oid}
      history(first:20) @include(if:$history){nodes{oid message parents(first:1){nodes{oid}}}}
    }}}
  }
}`;
const pushMutation=`mutation AtomsCommit($input:CreateCommitOnBranchInput!){
  createCommitOnBranch(input:$input){clientMutationId commit{oid} ref{ id }}
}`;

const sourceKey=source=>`${source.owner}/${source.name}`.toLowerCase();
const repoPaths=source=>[source.owner,source.name].map(encodeURIComponent).join('/');
const knownProblem=error=>error instanceof Problem&&error.status<500;

export async function requireGitHubPushIdle(db,project,except=null){
  const active=await db.query(`SELECT 1 FROM github_project_pushes WHERE project_id=$1
    AND phase IN ('sending','unknown') AND ($2::uuid IS NULL OR id<>$2)`,[project,except]);
  if(active.rowCount)throw busy();
}

export function githubPushClient({env=process.env,request=fetch}={}){
  const api=githubEndpoint(env.ATOMS_GITHUB_API_URL,'https://api.github.com').href.replace(/\/$/,'');
  const graph=githubEndpoint(env.ATOMS_GITHUB_GRAPHQL_URL,'https://api.github.com/graphql').href;
  const allowed=new Set((env.ATOMS_GITHUB_WRITE_REPOSITORIES??'').split(',').map(value=>value.trim()).filter(Boolean)
    .map(value=>sourceKey(githubSource(value,''))));
  function canPush(source){return Boolean(source?.tracking&&source.revision&&env.ATOMS_GITHUB_WRITE_TOKEN&&allowed.has(sourceKey(source)));}

  async function json(url,source,body,{signal,write=false,max=512*1024}={}){
    if(!canPush(source))throw unavailable();
    const deadline=AbortSignal.timeout(write?30000:10000);
    const headers={Authorization:'Bearer '+env.ATOMS_GITHUB_WRITE_TOKEN,'User-Agent':'atoms-workbench',
      Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',...(body?{'Content-Type':'application/json'}:{})};
    let response;
    try{
      response=await request(url,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,redirect:'error',
        signal:signal?AbortSignal.any([signal,deadline]):deadline});
      if(!response.ok){
        await response.body?.cancel();
        if(response.status===429)throw new Problem(429,'GitHub 请求额度已用完，请稍后重试','GITHUB_RATE_LIMIT');
        if([401,403,404].includes(response.status))throw new Problem(403,'GitHub 拒绝了此仓库的访问','GITHUB_PUSH_FORBIDDEN');
        throw write?uncertain():unexpected();
      }
      return JSON.parse(await boundedGitHubBytes(response,max,write?uncertain:unexpected));
    }catch(error){
      if(error instanceof Problem)throw error;
      throw write?uncertain():unexpected();
    }
  }

  async function branch(source,signal,history=false){
    const result=await json(graph,source,{query:refQuery,variables:{owner:source.owner,name:source.name,ref:'refs/heads/'+source.ref,history}},{signal});
    const repository=result?.data?.repository;
    if(!repository||repository.databaseId!==source.id||repository.isPrivate!==true||repository.isArchived||!writable.has(repository.viewerPermission)){
      throw new Problem(403,'目标必须是已授权且可写的私有仓库','GITHUB_PRIVATE_REQUIRED');
    }
    const ref=repository.ref,target=ref?.target;
    if(!ref?.id||!commitId.test(target?.oid??'')||!commitId.test(target?.tree?.oid??''))throw unexpected();
    return {id:ref.id,head:target.oid,tree:target.tree.oid,history:target.history?.nodes??[]};
  }

  async function tree(source,sha,signal){
    const value=await json(api+'/repos/'+repoPaths(source)+'/git/trees/'+sha+'?recursive=1',source,null,{signal,max:2*1024*1024});
    if(value?.sha!==sha||value.truncated!==false||!Array.isArray(value.tree)||value.tree.length>16000)throw unexpected();
    return new Map(value.tree.filter(item=>typeof item.path==='string'&&typeof item.mode==='string').map(item=>[item.path,item]));
  }

  async function commit(source,ref,change,id){
    const input={branch:{id:ref.id},expectedHeadOid:ref.head,clientMutationId:id,
      message:{headline:'Atoms 应用版本 V'+change.version,body:'Atoms-Push: '+id},
      fileChanges:{additions:change.additions,deletions:change.deletions}};
    const result=await json(graph,source,{query:pushMutation,variables:{input}},{write:true});
    const written=result?.data?.createCommitOnBranch;
    if(written?.clientMutationId===id&&written.ref?.id===ref.id&&commitId.test(written.commit?.oid??''))return written.commit.oid;
    if(Array.isArray(result.errors)&&result.errors.some(error=>typeof error.message==='string'&&
      /expected.*(?:head|oid)|head.*(?:changed|expected)/i.test(error.message)))throw remoteChanged();
    if(!written&&Array.isArray(result.errors)&&result.errors.some(error=>
      ['FORBIDDEN','UNPROCESSABLE','VALIDATION','NOT_FOUND'].includes(error.type))) {
      throw new Problem(422,'GitHub 拒绝了提交，请检查分支规则和写权限','GITHUB_PUSH_REJECTED');
    }
    throw uncertain();
  }

  return {canPush,branch,tree,commit};
}

function sourceManifest(artifact){
  if(!artifact)return null;
  const staticOnly=artifact.kind==='static';
  const {profile,entries,pages,routes,tables,jobs}=artifact.workspace??{
    profile:staticOnly?'static-web-v1':'node-web-v1',
    entries:{html:'index.html',frontend:'app.js',styles:'style.css',backend:staticOnly?null:'backend.mjs'},
  };
  return canonicalJson({kind:artifact.kind,profile,entries,pages,routes,tables,jobs,theme:artifact.theme,
    ...(artifact.visualEdits?.length?{visualEdits:artifact.visualEdits}:{}),
    ...(Object.keys(artifact.visualAssets??{}).length?{visualAssets:Object.keys(artifact.visualAssets).sort()}:{})});
}

function managedMedia(artifact){
  return new Map([...visualMediaEntries(artifact?.visualEdits)].map(([hash,kind])=>
    [visualAssetPath(hash,kind),visualAssetBytes(hash,artifact.visualAssets?.[hash],kind)]));
}

const gitBlob=bytes=>createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');

export function githubFileChanges(before,after,remote,{allowScaffoldReadme=false}={}){
  const original=before?projectSourceFiles(before):{},current=projectSourceFiles(after);
  const configBefore=JSON.stringify(sourceManifest(before)),configAfter=JSON.stringify(sourceManifest(after));
  const previousMedia=managedMedia(before),currentMedia=managedMedia(after);
  const updateManifest=configBefore!==configAfter||currentMedia.size>0&&!remote.has(manifestPath);
  if(Object.hasOwn(original,manifestPath)||Object.hasOwn(current,manifestPath))throw new Problem(422,'工作区已占用 GitHub 入口清单路径','GITHUB_PUSH_MANIFEST');
  const additions=[],deletions=[],paths=[];
  const regular=item=>item?.type==='blob'&&['100644','100755'].includes(item.mode);
  function add(path,bytes,known){
    const entry=remote.get(path);
    if(entry&&(!regular(entry)||!known))throw new Problem(409,'仓库已有工作台未管理的同名路径，请先获取或调整文件','GITHUB_PUSH_PATH_CONFLICT');
    const sha=gitBlob(bytes);
    if(entry?.sha===sha)return;
    additions.push({path,contents:bytes.toString('base64')});
    paths.push({path,change:entry?'modified':'added'});
  }
  for(const [path,value] of Object.entries(current)){
    if(!workspacePath(path)||original[path]===value&&!(updateManifest&&!remote.has(path)))continue;
    add(path,Buffer.from(value,media.test(path)?'base64':'utf8'),Object.hasOwn(original,path)||path==='README.md'&&allowScaffoldReadme);
  }
  for(const path of Object.keys(original)){
    if(Object.hasOwn(current,path)||!remote.has(path))continue;
    if(!regular(remote.get(path)))throw new Problem(409,'仓库路径类型已变化，请先获取更新','GITHUB_PUSH_PATH_CONFLICT');
    deletions.push({path});paths.push({path,change:'removed'});
  }
  for(const [path,bytes] of currentMedia){
    const entry=remote.get(path);
    if(entry){
      if(!regular(entry)||entry.sha!==gitBlob(bytes))throw mediaConflict();
    }else add(path,bytes,false);
  }
  for(const [path,bytes] of previousMedia){
    const entry=remote.get(path);
    if(!entry||currentMedia.has(path))continue;
    if(!regular(entry)||entry.sha!==gitBlob(bytes))throw mediaConflict();
    deletions.push({path});paths.push({path,change:'removed'});
  }
  if(updateManifest)add(manifestPath,Buffer.from(configAfter+'\n'),true);
  if(!paths.length)throw new Problem(409,'当前版本没有需要推送的源码或入口改动','GITHUB_PUSH_NO_CHANGES');
  if(Buffer.byteLength(JSON.stringify({additions,deletions}))>MAX_VISUAL_ASSET_WIRE_BYTES+4*1024*1024){
    throw new Problem(413,'本次推送的源码与素材超过同步上限','GITHUB_PUSH_LIMIT');
  }
  return {additions,deletions,paths};
}

const latestFields=`id,phase,version_id,expected_head,remote_commit,paths,error_code,error,started_at,expires_at`;

export function mountGitHubPush(site,{pool,requireStudio,projectFor,throttle,github=githubPushClient()}){
  async function sourceFor(db,project){
    const {rows:[row]}=await db.query(`SELECT i.github,i.format,COALESCE(i.github_sync_version,(
      SELECT v.id FROM versions v JOIN tasks t ON t.id=v.source_task WHERE v.project_id=i.project_id
        AND t.github_revision=i.github->>'revision' ORDER BY v.number DESC LIMIT 1)) AS baseline
      FROM project_imports i WHERE i.project_id=$1`,[project.id]);
    if(!github.canPush(row?.github)||!row.baseline&&!row.github.unseeded||row.format!=='source'&&!row.github.createdHere)throw unavailable();
    return row;
  }
  async function revisions(db,project,baseline,version){
    const {rows}=await db.query('SELECT id,number,artifact,artifact_hash FROM versions WHERE project_id=$1 AND id=ANY($2::uuid[])',
      [project.id,baseline?[baseline,version]:[version]]);
    const restored=new Map(rows.map(row=>{
      const artifact=restoreArtifact(row.artifact);
      if(artifactDigest(artifact)!==row.artifact_hash)throw new Problem(409,'封存版本摘要不一致','GITHUB_PUSH_ARTIFACT');
      return [row.id,{artifact,number:row.number}];
    }));
    if(baseline&&!restored.has(baseline)||!restored.has(version))throw new Problem(409,'推送版本已不可用','GITHUB_PUSH_VERSION');
    return {before:baseline?restored.get(baseline).artifact:null,after:restored.get(version).artifact,version:restored.get(version).number};
  }
  async function ready(db,project,version){
    const {active,waiting}=await queuePresence(db,project.id);
    if(active||waiting||project.current_version!==version)throw new Problem(409,'当前版本或任务状态已变化，请重新检查推送','GITHUB_PUSH_VERSION');
  }
  function output(row){return {id:row.id,phase:row.phase,base:row.expected_head,version:row.version_id,
    commit:row.remote_commit,paths:row.paths,error:row.error,errorCode:row.error_code,expiresAt:row.expires_at};}
  async function status(db,project,id){
    const {rows:[row]}=await db.query(`SELECT ${latestFields},baseline_version,tree_id,branch_id,repository,session_digest
      FROM github_project_pushes WHERE id=$1 AND project_id=$2`,[id,project.id]);
    if(!row)throw new Problem(404,'找不到推送记录');
    return row;
  }
  async function failed(project,id,error,dispatched=true){
    const phase=!dispatched||knownProblem(error)?'failed':'unknown';
    await pool.query('UPDATE github_project_pushes SET phase=$3,error=$4,error_code=$5 WHERE project_id=$1 AND id=$2 AND phase=\'sending\'',
      [project.id,id,phase,error.message,error.reason]);
    return output(await status(pool,project,id));
  }
  async function finish(project,row,sha){
    return transaction(pool,async db=>{
      await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[project.id]);
      const {rowCount}=await db.query(`UPDATE github_project_pushes SET phase='succeeded',remote_commit=$3,error=NULL,error_code=NULL
        WHERE project_id=$1 AND id=$2 AND phase IN ('sending','unknown')`,[project.id,row.id,sha]);
      if(rowCount)await db.query(`UPDATE project_imports SET github=jsonb_set(github-'unseeded','{revision}',to_jsonb($3::text)),github_sync_version=$4
        WHERE project_id=$1 AND github->>'revision'=$2`,[project.id,row.repository.revision,sha,row.version_id]);
      return output(await status(db,project,row.id));
    });
  }
  const prefix='/api/projects/:id/github/pushes';
  site.post(prefix,requireStudio,async(req,res)=>{
    throttle('github-plan:'+req.account,8,60000);
    const project=await projectFor(req,req.params.id);
    await ready(pool,project,req.body?.version);
    await requireGitHubPushIdle(pool,project.id);
    const source=await sourceFor(pool,project);
    const head=await github.branch(source.github);
    if(!source.github.unseeded&&head.head!==source.github.revision)throw remoteChanged();
    const snapshot=await revisions(pool,project,source.baseline,project.current_version);
    const plan=githubFileChanges(snapshot.before,snapshot.after,await github.tree(source.github,head.tree),{
      allowScaffoldReadme:source.github.unseeded&&head.head===source.github.revision});
    const id=randomUUID();
    const {rows:[row]}=await pool.query(`INSERT INTO github_project_pushes(id,project_id,session_digest,version_id,baseline_version,
      expected_head,tree_id,branch_id,repository,paths,digest,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()+interval '10 minutes') RETURNING ${latestFields}`,
    [id,project.id,req.sessionDigest,project.current_version,source.baseline,head.head,head.tree,head.id,source.github,
      JSON.stringify(plan.paths),digest(JSON.stringify(plan))]);
    res.status(201).json({...output(row),number:snapshot.version});
  });
  site.get(prefix,requireStudio,async(req,res)=>{
    const project=await projectFor(req,req.params.id);
    const {rows}=await pool.query(`SELECT ${latestFields} FROM github_project_pushes WHERE project_id=$1 AND phase<>'prepared'
      ORDER BY started_at DESC LIMIT 12`,[project.id]);
    res.json({operations:rows.map(output)});
  });
  site.post(prefix+'/:operation/confirm',requireStudio,async(req,res)=>{
    throttle('github-write:'+req.account,8,60000);
    const project=await projectFor(req,req.params.id);
    if(!isId(req.params.operation))throw new Problem(404,'找不到推送记录');
    const row=await status(pool,project,req.params.operation);
    if(row.session_digest!==req.sessionDigest)throw new Problem(404,'找不到此会话的推送确认');
    if(row.phase!=='prepared')return res.json(output(row));
    if(row.expires_at<=new Date())throw new Problem(409,'推送确认已过期，请重新检查','GITHUB_PUSH_EXPIRED');
    const head=await github.branch(row.repository);
    if(head.id!==row.branch_id||head.head!==row.expected_head||head.tree!==row.tree_id)throw remoteChanged();
    const snapshot=await revisions(pool,project,row.baseline_version,row.version_id);
    const plan=githubFileChanges(snapshot.before,snapshot.after,await github.tree(row.repository,head.tree),{
      allowScaffoldReadme:row.repository.unseeded&&head.head===row.repository.revision});
    const started=await transaction(pool,async db=>{
      const locked=await projectFor(req,project.id,db,true);
      await ready(db,locked,row.version_id);
      const source=await sourceFor(db,locked);
      if(source.github.revision!==row.repository.revision||source.baseline!==row.baseline_version)throw remoteChanged();
      await requireGitHubPushIdle(db,project.id,row.id);
      return db.query(`UPDATE github_project_pushes SET phase='sending',started_at=now()
        WHERE id=$1 AND project_id=$2 AND phase='prepared' AND digest=$3 AND expires_at>now() RETURNING id`,
      [row.id,project.id,digest(JSON.stringify(plan))]);
    });
    if(!started.rowCount)return res.json(output(await status(pool,project,row.id)));
    let latest;
    try{
      latest=await github.branch(row.repository);
      if(latest.id!==head.id||latest.head!==head.head||latest.tree!==head.tree)throw remoteChanged();
    }
    catch(error){return res.json(await failed(project,row.id,error instanceof Problem?error:unexpected(),false));}
    let sha;
    try{sha=await github.commit(row.repository,latest,{...plan,version:snapshot.version},row.id);}
    catch(error){return res.json(await failed(project,row.id,error instanceof Problem?error:uncertain()));}
    res.json(await finish(project,row,sha));
  });
  site.post(prefix+'/:operation/reconcile',requireStudio,async(req,res)=>{
    throttle('github-reconcile:'+req.account,8,60000);
    const project=await projectFor(req,req.params.id);
    if(!isId(req.params.operation))throw new Problem(404,'找不到推送记录');
    const row=await status(pool,project,req.params.operation);
    if(!['sending','unknown'].includes(row.phase))return res.json(output(row));
    const remote=await github.branch(row.repository,undefined,true);
    const found=remote.history.find(commit=>commitId.test(commit.oid)&&commit.parents?.nodes?.[0]?.oid===row.expected_head&&
      commit.message?.split('\n').includes('Atoms-Push: '+row.id));
    if(found)return res.json(await finish(project,row,found.oid));
    if(Date.now()-new Date(row.started_at).getTime()<50000){
      throw new Problem(409,'远端尚未确认，请稍后再次核对','GITHUB_PUSH_SETTLING');
    }
    if(remote.head===row.expected_head){
      await pool.query(`UPDATE github_project_pushes SET phase='failed',error='远端仍处于原提交，可以重新检查推送',
        error_code='GITHUB_PUSH_NOT_APPLIED' WHERE id=$1 AND project_id=$2 AND phase IN ('sending','unknown')`,[row.id,project.id]);
    }else{
      await pool.query(`UPDATE github_project_pushes SET phase='unknown',error='远端已变化，最近的提交中未找到本次推送记录',
        error_code='GITHUB_PUSH_UNKNOWN' WHERE id=$1 AND project_id=$2 AND phase IN ('sending','unknown')`,[row.id,project.id]);
    }
    res.json(output(await status(pool,project,row.id)));
  });
  return {canPush:github.canPush};
}
