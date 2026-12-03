import {randomUUID} from 'node:crypto';
import {digest,isId,Problem,transaction} from './db.mjs';
import {visualPatch} from './visual-edits.mjs';
import {MAX_ATTACHMENT_BYTES,MAX_WORKSPACE_ATTACHMENT_BYTES,prepareAttachment} from './agent-attachments.mjs';
import {MAX_VIDEO_UPLOAD_BYTES,MAX_VIDEO_UPLOAD_WIRE_BYTES} from './video-contract.mjs';
import {cancelRemake,downloadRemake,readRemake,submitRemake,uploadRemakeSource} from './comfy-media.mjs';

export const mediaRemakeBodyLimit=MAX_VIDEO_UPLOAD_WIRE_BYTES+12*1024;
const sourceExtensions={image:{'image/png':'png','image/jpeg':'jpg','image/webp':'webp'},video:{'video/mp4':'mp4','video/webm':'webm'}};
const visible=`id,project_id,base_version,path,selector,kind,instruction,resource_id,retry_of,error_code,created_at,changed_at,
  CASE WHEN cancel_requested_at IS NOT NULL AND phase IN ('queued','submitted','generating') THEN 'cancelling' ELSE phase END AS phase,
  (phase='failed' AND source_bytes IS NOT NULL) AS can_retry`;
const active="phase IN ('queued','submitted','generating')";
const activePhases=['queued','submitted','generating'];
const invalid=()=>new Problem(422,'媒体目标或原文件无效','MEDIA_SOURCE_INVALID');
const unavailable=()=>new Problem(503,'尚未配置该类型的媒体重制工作流','MEDIA_NOT_CONFIGURED');
const terminalCodes=new Set(['MEDIA_SOURCE_INVALID','ATTACHMENT_EMPTY','ATTACHMENT_TYPE','ATTACHMENT_IMAGE_INVALID','ATTACHMENT_TOO_LARGE','ATTACHMENT_VIDEO_INVALID',
  'ATTACHMENT_VIDEO_LIMIT','ATTACHMENT_VIDEO_TOOLCHAIN_UNAVAILABLE','MEDIA_OUTPUT_INVALID','MEDIA_PROVIDER_INCOMPATIBLE',
  'MEDIA_PROVIDER_REJECTED','MEDIA_PROVIDER_AUTH','MEDIA_PROVIDER_INPUT','ATTACHMENT_STORAGE_FULL']);

function selectTarget(input){
  const {baseVersion,path,selector,kind}=input??{};
  if(!isId(baseVersion)||!Object.hasOwn(sourceExtensions,kind))throw invalid();
  try{
    visualPatch([{path,selector,tag:kind==='image'?'img':'video',originalText:null,changes:{radius:0}}]);
  }catch{throw invalid();}
  return {baseVersion,path,selector,kind};
}

export async function mediaRemakeList(pool,account,project,query,config){
  const {baseVersion,path,selector,kind}=selectTarget(query);
  const {rows}=await pool.query(`SELECT ${visible} FROM media_remakes WHERE account_id=$1 AND project_id=$2
    AND base_version=$3 AND path=$4 AND selector=$5 AND kind=$6 ORDER BY created_at DESC,id DESC LIMIT 12`,
  [account,project,baseVersion,path,selector,kind]);
  return {configured:!!config.recipes[kind],configuration:config.status,jobs:rows};
}

async function previousJob(db,account,key,fingerprint){
  const {rows:[row]}=await db.query(`SELECT ${visible},fingerprint FROM media_remakes WHERE account_id=$1 AND request_key=$2`,[account,key]);
  if(!row)return null;
  const {fingerprint:prior,...job}=row;
  if(prior!==fingerprint)throw new Problem(409,'媒体重制请求已改变，请重新提交','MEDIA_REQUEST_CHANGED');
  return job;
}

async function admit(db,account,project,target,key,fingerprint,instruction,filename,source,config,retryOf){
  const recipe=config.recipes[target.kind];
  if(!recipe)throw unavailable();
  const {rows:[current]}=await db.query('SELECT current_version FROM projects WHERE account_id=$1 AND id=$2 AND deleted_at IS NULL FOR NO KEY UPDATE',[account,project]);
  if(!current||current.current_version!==target.baseVersion)throw new Problem(409,'当前版本已变化，请重新选择媒体','MEDIA_VERSION_CHANGED');
  if(target.path!=='/'){
    const {rowCount}=await db.query("SELECT 1 FROM versions WHERE project_id=$1 AND id=$2 AND (artifact->'pages') ? $3",
      [project,target.baseVersion,target.path]);
    if(!rowCount)throw invalid();
  }
  const {rows:[limits]}=await db.query(`SELECT count(*) FILTER (WHERE ${active})::integer AS active,
    count(*) FILTER (WHERE created_at>now()-interval '1 hour')::integer AS recent,
    COALESCE(sum(octet_length(source_bytes)),0)::bigint AS bytes FROM media_remakes WHERE account_id=$1`,[account]);
  if(limits.active>=2||limits.recent>=20||Number(limits.bytes)+source.length>48*1024*1024){
    throw new Problem(429,'重制任务或素材暂存已满，请稍后再试','MEDIA_CAPACITY');
  }
  const {rows:[job]}=await db.query(`INSERT INTO media_remakes(id,account_id,project_id,base_version,path,selector,kind,instruction,
      source_name,source_bytes,fingerprint,request_key,provider,recipe,retry_of)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING ${visible}`,
  [randomUUID(),account,project,target.baseVersion,target.path,target.selector,target.kind,instruction,filename,source,fingerprint,key,
    recipe.provider,recipe.hash,retryOf??null]);
  return job;
}

export async function enqueueMediaRemake(pool,account,project,key,input,config){
  if(!isId(key))throw new Problem(422,'请求缺少有效幂等键');
  const target=selectTarget(input);
  const {instructions='',mediaType,base64}=input;
  const extensions=sourceExtensions[target.kind];
  const limit=target.kind==='video'?MAX_VIDEO_UPLOAD_BYTES:MAX_ATTACHMENT_BYTES;
  if(!Object.hasOwn(extensions,mediaType)||typeof instructions!=='string'||instructions.length>1200||instructions.includes('\0')||
    typeof base64!=='string'||!base64.length||base64.length>4*Math.ceil(limit/3))throw invalid();
  const source=Buffer.from(base64,'base64');
  if(!source.length||source.length>limit||source.toString('base64')!==base64)throw invalid();
  const instruction=instructions.trim();
  const fingerprint=digest(JSON.stringify([project,target,instruction,mediaType,digest(source)]));
  return transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[account]);
    const previous=await previousJob(db,account,key,fingerprint);
    return previous??admit(db,account,project,target,key,fingerprint,instruction,'source.'+extensions[mediaType],source,config);
  });
}

export async function retryMediaRemake(pool,account,project,id,key,config){
  if(!isId(id)||!isId(key))throw invalid();
  const fingerprint=digest(JSON.stringify(['retry',id,project]));
  return transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[account]);
    const previous=await previousJob(db,account,key,fingerprint);
    if(previous)return previous;
    const {rows:[old]}=await db.query('SELECT * FROM media_remakes WHERE account_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE',[account,project,id]);
    if(!old)throw new Problem(404,'媒体重制任务不可访问');
    if(old.phase!=='failed'||!old.source_bytes)throw new Problem(409,'该任务已重试或原素材已过期，请重新发起重制');
    const target={baseVersion:old.base_version,path:old.path,selector:old.selector,kind:old.kind};
    await db.query('UPDATE media_remakes SET source_bytes=NULL WHERE id=$1',[id]);
    return admit(db,account,project,target,key,fingerprint,old.instruction,old.source_name,old.source_bytes,config,id);
  });
}

export async function requestMediaCancellation(pool,account,project,id){
  if(!isId(id))throw new Problem(404,'媒体重制任务不可访问');
  const {rows:[job]}=await pool.query(`UPDATE media_remakes SET cancel_requested_at=COALESCE(cancel_requested_at,now()),
      phase=CASE WHEN phase='queued' THEN 'cancelled' ELSE phase END,
      source_bytes=CASE WHEN phase='queued' THEN NULL ELSE source_bytes END,changed_at=now(),due_at=now()
    WHERE account_id=$1 AND project_id=$2 AND id=$3 AND ${active} RETURNING ${visible}`,[account,project,id]);
  if(job)return job;
  const {rows:[existing]}=await pool.query(`SELECT ${visible} FROM media_remakes WHERE account_id=$1 AND project_id=$2 AND id=$3`,[account,project,id]);
  if(!existing)throw new Problem(404,'媒体重制任务不可访问');
  if(existing.phase==='cancelled')return existing;
  throw new Problem(409,'该重制任务已结束');
}

async function claim(pool){
  const {rows:[job]}=await pool.query(`UPDATE media_remakes SET lease=$1,lease_until=now()+interval '75 seconds'
    WHERE id=(SELECT id FROM media_remakes WHERE ${active} AND due_at<=now() AND (lease_until IS NULL OR lease_until<=now())
      ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`,[randomUUID()]);
  return job;
}

async function release(pool,job,{phase=job.phase,error=null,delay=2,clear=false}={}){
  await pool.query(`UPDATE media_remakes SET phase=$3,error_code=$4,due_at=now()+($5*interval '1 second'),
      source_bytes=CASE WHEN $6 THEN NULL ELSE source_bytes END, lease=NULL,lease_until=NULL,
      changed_at=CASE WHEN phase<>$3 OR error_code IS DISTINCT FROM $4 THEN now() ELSE changed_at END
    WHERE id=$1 AND lease=$2 AND (cancel_requested_at IS NULL OR $3='cancelled') AND ${active}`,
  [job.id,job.lease,phase,error,delay,clear]);
}

async function abandonLease(pool,job){
  await pool.query(`UPDATE media_remakes SET lease=NULL,lease_until=NULL WHERE id=$1 AND lease=$2`,[job.id,job.lease]);
}

async function finalize(pool,job,file){
  await transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[job.account_id]);
    const {rowCount}=await db.query(`SELECT id FROM media_remakes WHERE id=$1 AND lease=$2 AND lease_until>now()
      AND cancel_requested_at IS NULL AND ${active} FOR UPDATE`,[job.id,job.lease]);
    if(!rowCount)return;
    const {rows:[used]}=await db.query('SELECT COALESCE(sum(attachment_size),0) AS size FROM agent_resources WHERE account_id=$1',[job.account_id]);
    if(Number(used.size)+file.size>MAX_WORKSPACE_ATTACHMENT_BYTES){
      throw new Problem(413,'工作区附件存储已满','ATTACHMENT_STORAGE_FULL');
    }
    await db.query(`INSERT INTO agent_resources(id,account_id,name,content,media_type,attachment_size,image_bytes,video_bytes,upload_digest)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[job.id,job.account_id,file.name,file.content,file.mediaType,file.size,file.image,file.video??null,file.digest]);
    await db.query(`UPDATE media_remakes SET phase='succeeded',resource_id=$1,source_bytes=NULL,changed_at=now(),lease=NULL,lease_until=NULL
      WHERE id=$1`,[job.id]);
  });
}

async function execute(pool,config,job,signal){
  const recipe=config.recipes[job.kind];
  const expired=Date.now()-Date.parse(job.created_at)>20*60*1000;
  try{
    if(job.cancel_requested_at){
      if(!recipe||recipe.provider!==job.provider)return await release(pool,job,{phase:'cancelled',error:'MEDIA_CANCEL_UNCONFIRMED',clear:true});
      const remote=await readRemake(config,job,signal);
      const inFlightSubmission=job.phase==='submitted'&&job.submitted_at&&Date.now()-Date.parse(job.submitted_at)<45000;
      if(!remote&&inFlightSubmission)return;
      if(!remote)return await release(pool,job,{phase:'cancelled',error:'MEDIA_CANCEL_UNCONFIRMED',clear:true});
      if(remote&&['pending','in_progress'].includes(remote.status))await cancelRemake(config,job.id,signal);
      return await release(pool,job,{phase:'cancelled',clear:true});
    }
    if(expired){
      if(job.submitted_at&&recipe?.provider===job.provider)await cancelRemake(config,job.id,signal).catch(()=>{});
      signal.throwIfAborted();
      return await release(pool,job,{phase:'failed',error:'MEDIA_DEADLINE'});
    }
    if(!recipe||recipe.provider!==job.provider||recipe.hash!==job.recipe){
      return await release(pool,job,{phase:'failed',error:'MEDIA_CONFIGURATION_CHANGED'});
    }
    if(job.phase==='queued'){
      const source=await prepareAttachment(job.source_name,job.source_bytes,{video:job.kind==='video',signal});
      const uploaded=await uploadRemakeSource(config,job,source,signal);
      const {rowCount}=await pool.query(`UPDATE media_remakes SET phase='submitted',submitted_at=now(),changed_at=now()
        WHERE id=$1 AND lease=$2 AND lease_until>now() AND phase='queued' AND cancel_requested_at IS NULL`,[job.id,job.lease]);
      if(!rowCount)return;
      job.phase='submitted';
      await submitRemake(config,job,uploaded,signal);
      return await release(pool,job,{phase:'generating'});
    }
    const remote=await readRemake(config,job,signal);
    if(!remote){
      if(Date.now()-Date.parse(job.submitted_at)>45000)return await release(pool,job,{phase:'failed',error:'MEDIA_DELIVERY_UNKNOWN'});
      return await release(pool,job,{delay:2});
    }
    if(remote.status==='failed')return await release(pool,job,{phase:'failed',error:'MEDIA_GENERATION_FAILED'});
    if(remote.status==='cancelled')return await release(pool,job,{phase:'cancelled',clear:true});
    if(remote.status!=='completed')return await release(pool,job,{phase:remote.status==='pending'?job.phase:'generating'});
    const result=await downloadRemake(config,job,remote,signal);
    const label=(job.kind==='video'?'重制视频-':'重制图片-')+job.id.slice(0,8);
    const file=await prepareAttachment(encodeURIComponent(label+'.'+result.extension),result.data,{video:job.kind==='video',signal});
    file.name=label+(job.kind==='video'?'.webm':'.webp');
    signal.throwIfAborted();
    await finalize(pool,job,file);
  }catch(error){
    if(signal.aborted)return;
    const code=error instanceof Problem?error.reason:null;
    if(job.cancel_requested_at){
      if(expired||terminalCodes.has(code))await release(pool,job,{phase:'cancelled',error:'MEDIA_CANCEL_UNCONFIRMED',clear:true});
    }else if(terminalCodes.has(code))await release(pool,job,{phase:'failed',error:code});
    else await release(pool,job,{delay:5});
  }finally{
    await abandonLease(pool,job);
  }
}

export function startMediaRemakes(pool,config){
  const stopSignal=new AbortController();
  let work;
  let nextCleanup=0;
  async function step(){
    if(work||stopSignal.signal.aborted)return;
    work=(async()=>{
      if(Date.now()>=nextCleanup){
        nextCleanup=Date.now()+60000;
        await pool.query(`UPDATE media_remakes SET source_bytes=NULL WHERE source_bytes IS NOT NULL
          AND phase IN ('failed','cancelled') AND changed_at<now()-interval '24 hours'`);
      }
      const job=await claim(pool);
      if(job)await execute(pool,config,job,stopSignal.signal);
    })();
    try{await work;}catch{if(!stopSignal.signal.aborted)console.error('媒体重制任务暂未检查，将自动重试');}
    finally{work=null;}
  }
  const timer=setInterval(()=>void step(),1500);
  return async()=>{
    clearInterval(timer);
    stopSignal.abort();
    await work?.catch(()=>{});
  };
}
