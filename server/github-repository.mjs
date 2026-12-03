import {randomUUID} from 'node:crypto';
import {isId,Problem,transaction} from './db.mjs';
import {boundedGitHubBytes,githubEndpoint,githubSource} from './github-source.mjs';

const validName=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const commit=/^[a-f0-9]{40}$/;
const createMarker=id=>'Atoms repository '+id;
const unknown=()=>new Problem(502,'仓库创建结果待核对','GITHUB_CREATE_UNKNOWN');
const disabled=()=>new Problem(403,'此仓库名称未授权用于创建','GITHUB_CREATE_UNAVAILABLE');
const collision=()=>new Problem(409,'该名称已被其他 GitHub 仓库使用','GITHUB_CREATE_NAME_TAKEN');
const inProgress=()=>new Problem(409,'已有仓库创建正在进行，请先核对该请求','GITHUB_CREATE_BUSY');
const actorMismatch=()=>new Problem(403,'GitHub 创建凭据的账号与授权账号不符','GITHUB_CREATE_ACCOUNT');

export function githubRepositoryClient({env=process.env,request=fetch}={}){
  const host=githubEndpoint(env.ATOMS_GITHUB_API_URL,'https://api.github.com').href.replace(/\/$/,'');
  const owner=env.ATOMS_GITHUB_CREATE_OWNER?.trim();
  const token=env.ATOMS_GITHUB_CREATE_TOKEN;
  const candidates=owner&&token&&env.ATOMS_GITHUB_WRITE_TOKEN?(env.ATOMS_GITHUB_WRITE_REPOSITORIES??'').split(',')
    .map(value=>value.trim()).filter(Boolean).map(value=>githubSource(value,'')):[];
  const names=[...new Set(candidates.filter(value=>value.owner.toLowerCase()===owner.toLowerCase()&&validName.test(value.name))
    .map(value=>value.name.toLowerCase()))].sort();

  async function json(path,body){
    if(!names.length)throw disabled();
    try{
      const response=await request(host+path,{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(10000),
        headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','User-Agent':'atoms-workbench',
          'X-GitHub-Api-Version':'2022-11-28',...(body?{'Content-Type':'application/json'}:{})},
        body:body?JSON.stringify(body):undefined});
      if(response.ok)return {status:response.status,value:JSON.parse(await boundedGitHubBytes(response,128*1024,unknown))};
      await response.body?.cancel();
      if(response.status===404&&!body)return {status:404,value:null};
      if(response.status===422&&body)return {status:422,value:null};
      if([401,403].includes(response.status))throw new Problem(403,'GitHub 拒绝了仓库创建凭据','GITHUB_CREATE_FORBIDDEN');
      if(response.status===429)throw new Problem(429,'GitHub 请求额度已用完，请稍后核对','GITHUB_RATE_LIMIT');
      throw unknown();
    }catch(error){if(error instanceof Problem)throw error;throw unknown();}
  }

  function repoPath(operation){
    if(operation.owner.toLowerCase()!==owner?.toLowerCase()||!names.includes(operation.name.toLowerCase()))throw disabled();
    return '/repos/'+encodeURIComponent(operation.owner)+'/'+encodeURIComponent(operation.name);
  }

  async function actor(){
    const {value}=await json('/user');
    if(value?.type!=='User'||value.login?.toLowerCase()!==owner?.toLowerCase()||!Number.isSafeInteger(value.id)||value.id<1){
      throw actorMismatch();
    }
    return {id:value.id,login:value.login};
  }

  async function linked(operation){
    const path=repoPath(operation);
    const {value}=await json(path);
    if(!value)return null;
    if(value.private!==true||value.owner?.id!==Number(operation.owner_id)||typeof value.full_name!=='string'||
      value.full_name.toLowerCase()!==`${operation.owner}/${operation.name}`.toLowerCase()||value.description!==createMarker(operation.id)){
      throw collision();
    }
    if(!Number.isSafeInteger(value.id)||value.id<1)throw unknown();
    const validated=githubSource(value.full_name,value.default_branch);
    if(!validated.ref)throw unknown();
    const {value:branch}=await json(path+'/branches/'+encodeURIComponent(validated.ref));
    if(!commit.test(branch?.commit?.sha??'')||branch?.name!==validated.ref)throw unknown();
    return {id:value.id,owner:validated.owner,name:validated.name,ref:validated.ref,revision:branch.commit.sha,tracking:true,
      createdHere:true,unseeded:true};
  }

  async function create(operation){
    repoPath(operation);
    const existing=await linked(operation);
    if(existing)return existing;
    const {status}=await json('/user/repos',{name:operation.name,description:createMarker(operation.id),private:true,auto_init:true});
    const repository=await linked(operation);
    if(repository)return repository;
    if(status===422)throw new Problem(422,'GitHub 拒绝创建仓库，请检查名称和账号策略','GITHUB_CREATE_REJECTED');
    throw unknown();
  }

  return {owner,names,actor,linked,create};
}

function operationView(operation){
  return operation?{id:operation.id,owner:operation.owner,name:operation.name,phase:operation.phase,error:operation.error,
    repositoryId:operation.repository_id,startedAt:operation.started_at}:null;
}

export function mountGitHubRepository(site,{pool,requireStudio,projectFor,throttle,client=githubRepositoryClient()}){
  const prefix='/api/projects/:id/github/repository';
  async function recent(db,project){
    return (await db.query(`SELECT * FROM github_repository_creations WHERE project_id=$1 ORDER BY started_at DESC LIMIT 1`,[project.id])).rows[0];
  }
  async function existing(db,project){
    return (await db.query('SELECT github FROM project_imports WHERE project_id=$1',[project.id])).rows[0]?.github;
  }
  async function applyLink(project,operation,repository){
    return transaction(pool,async db=>{
      await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[project.id]);
      const {rows:[record]}=await db.query(`SELECT * FROM github_repository_creations WHERE id=$1 AND project_id=$2 FOR UPDATE`,[operation.id,project.id]);
      if(record.phase==='succeeded')return operationView(record);
      if(!['creating','unknown'].includes(record.phase))throw inProgress();
      const current=await existing(db,project);
      if(current&&current.id!==repository.id)throw new Problem(409,'项目已关联其他仓库','GITHUB_ALREADY_LINKED');
      await db.query(`INSERT INTO project_imports(project_id,filename,format,source_project_name,github,github_origin_only)
        VALUES($1,'','source','',$2,true) ON CONFLICT (project_id) DO UPDATE SET github=excluded.github,github_sync_version=NULL`,[project.id,repository]);
      const {rows:[updated]}=await db.query(`UPDATE github_repository_creations SET phase='succeeded',repository_id=$2,error=NULL
        WHERE id=$1 RETURNING *`,[operation.id,repository.id]);
      return operationView(updated);
    });
  }
  async function recordError(operation,error,{lookup=false}={}){
    const definitive=error instanceof Problem&&['GITHUB_CREATE_NAME_TAKEN','GITHUB_CREATE_REJECTED'].includes(error.reason);
    const phase=definitive&&!lookup?'failed':'unknown';
    const {rows:[row]}=await pool.query(`UPDATE github_repository_creations SET phase=$2,error=$3
      WHERE id=$1 AND phase IN ('creating','unknown') RETURNING *`,[operation.id,phase,error instanceof Problem?error.message:unknown().message]);
    return operationView(row??(await pool.query('SELECT * FROM github_repository_creations WHERE id=$1',[operation.id])).rows[0]);
  }
  async function send(project,operation){
    let repository;
    try{repository=await client.create(operation);}
    catch(error){return recordError(operation,error);}
    return applyLink(project,operation,repository);
  }
  site.get(prefix,requireStudio,async(req,res)=>{
    const project=await projectFor(req,req.params.id);
    res.json({owner:client.owner??null,names:client.names,operation:operationView(await recent(pool,project))});
  });
  site.post(prefix,requireStudio,async(req,res)=>{
    throttle('github-create:'+req.account,6,60000);
    const project=await projectFor(req,req.params.id);
    const name=typeof req.body?.name==='string'?req.body.name.trim().toLowerCase():'';
    if(!client.names.includes(name))throw disabled();
    const actor=await client.actor();
    const id=randomUUID();
    const row=await transaction(pool,async db=>{
      const locked=await projectFor(req,project.id,db,true);
      if(!locked.current_version||locked.current_version!==req.body?.version)throw new Problem(409,'工作台版本已变化，请重新打开 GitHub');
      if(await existing(db,locked))throw new Problem(409,'项目已经关联了 GitHub 仓库','GITHUB_ALREADY_LINKED');
      const prior=await recent(db,locked);
      if(prior&&['creating','unknown'].includes(prior.phase))throw inProgress();
      const {rows:[operation]}=await db.query(`INSERT INTO github_repository_creations(id,project_id,owner,owner_id,name,phase)
        VALUES($1,$2,$3,$4,$5,'creating') ON CONFLICT DO NOTHING RETURNING *`,[id,locked.id,actor.login,actor.id,name]);
      if(!operation)throw collision();
      return operation;
    });
    res.status(201).json(await send(project,row));
  });
  site.post(prefix+'/:operation/reconcile',requireStudio,async(req,res)=>{
    throttle('github-create-check:'+req.account,8,60000);
    const project=await projectFor(req,req.params.id);
    if(!isId(req.params.operation))throw new Problem(404,'找不到仓库创建请求');
    const {rows:[row]}=await pool.query('SELECT * FROM github_repository_creations WHERE id=$1 AND project_id=$2',[req.params.operation,project.id]);
    if(!row)throw new Problem(404,'找不到仓库创建请求');
    if(!['creating','unknown'].includes(row.phase))return res.json(operationView(row));
    let repository;
    try{repository=await client.linked(row);}
    catch(error){return res.json(await recordError(row,error,{lookup:true}));}
    if(repository)return res.json(await applyLink(project,row,repository));
    if(req.body?.retry!==true)return res.json(await recordError(row,unknown(),{lookup:true}));
    const {rows:[claimed]}=await pool.query(`UPDATE github_repository_creations SET phase='creating',started_at=now(),error=NULL
      WHERE id=$1 AND project_id=$2 AND phase IN ('creating','unknown') AND started_at<now()-interval '40 seconds' RETURNING *`,
    [row.id,project.id]);
    if(!claimed)throw inProgress();
    res.json(await send(project,claimed));
  });
  return {enabled:client.names.length>0};
}
