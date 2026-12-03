import {randomUUID} from 'node:crypto';
import {executionArtifact} from './artifact.mjs';
import {matchApplicationRoute,validateApplicationResult} from './application-routes.mjs';
import {storedApplicationRows,visibleApplicationRows} from './application-data.mjs';
import {Problem,isId,transaction} from './db.mjs';
import {readProjectData,saveProjectData} from './project-data.mjs';
import {sandbox} from './sandbox-client.mjs';
import {nextOccurrence} from './schedules.mjs';
import {appJobKey} from './workspace-contract.mjs';
import {pausedApplication} from './problem.mjs';

const runFields='id,phase,trigger,scheduled_at,requested_at,started_at,finished_at,generation,attempts,error,error_code';
const qualifiedRunFields=runFields.split(',').map(field=>'r.'+field).join(',');
const runPageSize=40;
const inactive=()=>new Problem(409,'请先发布包含此后台任务的版本','APP_JOB_INACTIVE');
const versionChanged=()=>new Problem(409,'发布版本已变化，旧任务结果未保存','APP_JOB_RELEASE_CHANGED');
const busy=()=>new Problem(409,'此应用已有后台任务正在执行');

export function jobNext(job,after){
  try{return nextOccurrence(job.cron,job.timeZone??job.time_zone,after);}
  catch{throw new Problem(422,'后台任务 '+job.name+' 的计划无效','APP_JOB_SCHEDULE_INVALID');}
}

export async function syncApplicationJobs(db,projectId,versionId,generation,jobs,{paused=false}={}){
  const {rows:previous}=await db.query('SELECT * FROM app_job_schedules WHERE project_id=$1',[projectId]);
  const prior=new Map(previous.map(job=>[job.job_key,job]));
  if(!prior.size&&!jobs.length)return;
  const {rows:[{at}]}=await db.query('SELECT now() AS at');
  const retained=jobs.map(job=>job.id);
  await db.query(`UPDATE app_job_schedules SET version_id=NULL,generation=$2,next_at=NULL
    WHERE project_id=$1 AND version_id IS NOT NULL AND NOT(job_key=ANY($3::text[]))`,[projectId,generation,retained]);
  for(const job of jobs){
    const previous=prior.get(job.id);
    const enabled=previous?.enabled??true;
    const sameClock=previous?.version_id&&previous.cron===job.cron&&previous.time_zone===job.timeZone;
    const next=enabled&&!paused?(sameClock&&previous.next_at?previous.next_at:jobNext(job,at)):null;
    await db.query(`INSERT INTO app_job_schedules(project_id,job_key,name,cron,time_zone,method,path,input,version_id,generation,enabled,next_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(project_id,job_key) DO UPDATE SET
      name=excluded.name,cron=excluded.cron,time_zone=excluded.time_zone,method=excluded.method,path=excluded.path,
      input=excluded.input,version_id=excluded.version_id,generation=excluded.generation,next_at=excluded.next_at`,
    [projectId,job.id,job.name,job.cron,job.timeZone,job.method,job.path,job.input,versionId,generation,enabled,next]);
  }
  const reason=paused?pausedApplication():versionChanged();
  await db.query(`UPDATE app_job_runs SET phase='skipped',finished_at=now(),lease=NULL,lease_until=NULL,error=$3,error_code=$4
    WHERE project_id=$1 AND generation<>$2 AND phase IN ('queued','running')`,
  [projectId,generation,reason.message,reason.reason]);
}

async function enqueueDue(pool){
  const {rows:due}=await pool.query(`SELECT s.project_id,s.job_key FROM app_job_schedules s
    WHERE s.enabled AND s.next_at<=now() AND NOT EXISTS(SELECT 1 FROM app_job_runs r
      WHERE r.project_id=s.project_id AND r.phase IN ('queued','running'))
    ORDER BY s.next_at,s.project_id,s.job_key LIMIT 8`);
  for(const dueJob of due)await transaction(pool,async db=>{
    const {rows:[project]}=await db.query(`SELECT published_version,generation,published_paused_at FROM projects WHERE id=$1 FOR UPDATE SKIP LOCKED`,[dueJob.project_id]);
    if(!project?.published_version||project.published_paused_at)return;
    const {rows:[job]}=await db.query(`SELECT s.*,now() AS at FROM app_job_schedules s WHERE project_id=$1 AND job_key=$2
      AND enabled AND next_at<=now()`,[dueJob.project_id,dueJob.job_key]);
    if(!job||job.version_id!==project.published_version||job.generation!==project.generation)return;
    const active=await db.query("SELECT 1 FROM app_job_runs WHERE project_id=$1 AND phase IN ('queued','running')",[job.project_id]);
    if(active.rowCount)return;
    const next=jobNext(job,job.at);
    await db.query(`INSERT INTO app_job_runs(id,project_id,job_key,version_id,generation,trigger,scheduled_at,phase)
      VALUES($1,$2,$3,$4,$5,'scheduled',$6,'queued') ON CONFLICT DO NOTHING`,
    [randomUUID(),job.project_id,job.job_key,job.version_id,job.generation,job.next_at]);
    await db.query('UPDATE app_job_schedules SET next_at=$3 WHERE project_id=$1 AND job_key=$2',[job.project_id,job.job_key,next]);
  });
}

async function claimRun(pool){
  await pool.query(`UPDATE app_job_runs SET phase='failed',error='后台任务已超出执行或恢复期限',
    error_code='APP_JOB_DEADLINE',finished_at=now(),lease=NULL,lease_until=NULL
    WHERE (phase='running' AND lease_until<=now() AND attempts>=3)
      OR (phase='queued' AND requested_at<now()-interval '15 minutes')`);
  const {rows:[run]}=await pool.query(`WITH candidate AS (
      SELECT id FROM app_job_runs WHERE phase='queued' OR (phase='running' AND lease_until<=now() AND attempts<3)
      ORDER BY requested_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
    ) UPDATE app_job_runs r SET phase='running',attempts=r.attempts+1,started_at=COALESCE(r.started_at,now()),
      lease=$1,lease_until=now()+interval '90 seconds' FROM candidate WHERE r.id=candidate.id RETURNING r.*`,[randomUUID()]);
  return run;
}

async function applicationTarget(pool,run){
  const {rows:[target]}=await pool.query(`SELECT v.artifact FROM projects p JOIN versions v ON v.id=p.published_version AND v.project_id=p.id
    WHERE p.id=$1 AND p.published_version=$2 AND p.generation=$3 AND p.published_paused_at IS NULL`,[run.project_id,run.version_id,run.generation]);
  const job=target?.artifact.workspace?.jobs?.find(item=>item.id===run.job_key);
  if(!job)throw versionChanged();
  const {artifact}=target;
  return {artifact,...matchApplicationRoute(artifact.workspace.routes,job,job.input)};
}

function historyResult(value){
  const text=JSON.stringify(value);
  return Buffer.byteLength(text)>12000?{truncated:true}:value;
}

async function commitRun(pool,run,result,rows,revision){
  await transaction(pool,async db=>{
    const {rows:[project]}=await db.query('SELECT published_version,generation,published_paused_at FROM projects WHERE id=$1 FOR UPDATE',[run.project_id]);
    if(project?.published_version!==run.version_id||project.generation!==run.generation||project.published_paused_at)throw versionChanged();
    const held=await db.query(`SELECT id FROM app_job_runs WHERE id=$1 AND phase='running' AND lease=$2 AND lease_until>now() FOR UPDATE`,
      [run.id,run.lease]);
    if(!held.rowCount)throw new Problem(409,'后台任务执行权已过期','APP_JOB_LEASE_LOST');
    if(rows)await saveProjectData(db,run.project_id,'published',revision,rows);
    await db.query(`UPDATE app_job_runs SET phase='succeeded',result=$2,finished_at=now(),lease=NULL,lease_until=NULL WHERE id=$1`,
      [run.id,historyResult(result)]);
  });
}

async function executeRun(pool,run,signal){
  try{
    const {artifact,route,input}=await applicationTarget(pool,run);
    const tables=artifact.workspace?.tables;
    for(let attempt=0;attempt<2;attempt++){
      const snapshot=await readProjectData(pool,run.project_id,'published');
      const rows=visibleApplicationRows(artifact.kind,snapshot.rows,tables);
      const reply=await sandbox({artifact:executionArtifact(artifact),operation:route.mode==='write'?'save':'read',rows,input,route},undefined,signal);
      const result=validateApplicationResult(artifact.kind,route,reply);
      const stored=result.rows?storedApplicationRows(artifact.kind,result.rows,snapshot.rows,tables):null;
      try{await commitRun(pool,run,result.data,stored,snapshot.revision);return;}
      catch(error){if(attempt===1||error.reason!=='DATA_REVISION_CHANGED')throw error;}
    }
  }catch(error){
    if(signal.aborted){
      await pool.query(`UPDATE app_job_runs SET phase='queued',lease=NULL,lease_until=NULL WHERE id=$1 AND phase='running' AND lease=$2`,
        [run.id,run.lease]);
      return;
    }
    if(error.reason==='APP_JOB_LEASE_LOST')return;
    const code=error instanceof Problem?error.reason??'APP_JOB_FAILED':'APP_JOB_FAILED';
    const message=error instanceof Problem?error.message:'后台任务执行失败';
    await pool.query(`UPDATE app_job_runs SET phase=$3,error=$4,error_code=$5,finished_at=now(),lease=NULL,lease_until=NULL
      WHERE id=$1 AND phase='running' AND lease=$2 AND lease_until>now()`,
    [run.id,run.lease,code==='APP_JOB_RELEASE_CHANGED'?'skipped':'failed',message,code]);
  }
}

export function startApplicationJobs(pool){
  const stop=new AbortController();
  let scanning,running;
  async function tick(){
    if(scanning||stop.signal.aborted)return;
    scanning=(async()=>{
      await enqueueDue(pool);
      if(running||stop.signal.aborted)return;
      const run=await claimRun(pool);
      if(run)running=executeRun(pool,run,stop.signal).catch(()=>console.error('后台任务结果暂未保存，将检查租约'))
        .finally(()=>{running=null;});
    })();
    try{await scanning;}
    catch{if(!stop.signal.aborted)console.error('后台任务暂未调度，将自动重试');}
    finally{scanning=null;}
  }
  const timer=setInterval(()=>void tick(),2500);
  return async()=>{
    clearInterval(timer);
    stop.abort();
    await scanning?.catch(()=>{});
    await running;
  };
}

export function mountApplicationJobs(site,{pool,requireStudio,projectFor,throttle}){
  const prefix='/api/projects/:id/app-jobs';
  site.get(prefix,requireStudio,async(req,res)=>{
    const project=await projectFor(req,req.params.id);
    const pending=project.current_version&&project.current_version!==project.published_version;
    const [published,draft]=await Promise.all([
      pool.query(`SELECT s.job_key,s.name,s.cron,s.time_zone,s.method,s.path,s.enabled,s.next_at,
      (s.version_id IS NOT NULL) AS active,
      CASE WHEN latest.id IS NOT NULL THEN to_jsonb(latest) END AS latest
      FROM app_job_schedules s LEFT JOIN LATERAL (
        SELECT ${runFields} FROM app_job_runs WHERE project_id=s.project_id AND job_key=s.job_key ORDER BY requested_at DESC,id DESC LIMIT 1
      ) latest ON true WHERE s.project_id=$1 ORDER BY (s.version_id IS NULL),s.name,s.job_key LIMIT 100`,[project.id]),
      pending?pool.query(`SELECT number,artifact->'workspace'->'jobs' AS jobs FROM versions WHERE project_id=$1 AND id=$2`,
        [project.id,project.current_version]):null,
    ]);
    const source=draft?.rows[0];
    const draftJobs=source?.jobs?.length?{version:source.number,jobs:source.jobs.map(({id,name,cron,timeZone,method,path})=>({id,name,cron,timeZone,method,path}))}:null;
    res.json({jobs:published.rows,published:Boolean(project.published_version),paused:Boolean(project.published_paused_at),draftJobs});
  });
  async function resolveJob(req,db=pool,lock=false){
    if(!appJobKey(req.params.job))throw new Problem(404,'后台任务不可访问');
    const project=await projectFor(req,req.params.id,db,lock);
    const {rows:[job]}=await db.query(`SELECT s.*,now() AS at FROM app_job_schedules s WHERE project_id=$1 AND job_key=$2`,
      [project.id,req.params.job]);
    if(!job)throw new Problem(404,'后台任务不可访问');
    return {project,job};
  }
  function requireActive(project,job){
    if(!job.version_id||job.version_id!==project.published_version||job.generation!==project.generation)throw inactive();
  }
  site.get(prefix+'/:job/runs',requireStudio,async(req,res)=>{
    const {job}=await resolveJob(req);
    const before=req.query.before;
    let cursor;
    if(before!==undefined){
      if(!isId(before))throw new Problem(422,'后台任务记录游标无效');
      const {rows:[run]}=await pool.query('SELECT requested_at::text AS at FROM app_job_runs WHERE project_id=$1 AND job_key=$2 AND id=$3',
        [job.project_id,job.job_key,before]);
      if(!run)throw new Problem(404,'运行记录不可访问');
      cursor=run.at;
    }
    const {rows}=await pool.query(`SELECT ${qualifiedRunFields},r.result,v.number AS version_number FROM app_job_runs r
      JOIN versions v ON v.id=r.version_id WHERE r.project_id=$1 AND r.job_key=$2
      AND ($3::timestamptz IS NULL OR (r.requested_at,r.id)<($3::timestamptz,$4::uuid))
      ORDER BY r.requested_at DESC,r.id DESC LIMIT $5`,
    [job.project_id,job.job_key,cursor??null,before??null,runPageSize+1]);
    const runs=rows.slice(0,runPageSize);
    res.json({runs,nextBefore:rows.length>runPageSize?runs.at(-1).id:null});
  });
  site.patch(prefix+'/:job',requireStudio,async(req,res)=>{
    const {enabled}=req.body??{};
    if(typeof enabled!=='boolean')throw new Problem(422,'请选择启用或暂停');
    const updated=await transaction(pool,async db=>{
      const {project,job}=await resolveJob(req,db,true);
      requireActive(project,job);
      if(enabled===job.enabled)return {enabled,next_at:job.next_at};
      const {rows:[row]}=await db.query('UPDATE app_job_schedules SET enabled=$3,next_at=$4 WHERE project_id=$1 AND job_key=$2 RETURNING enabled,next_at',
        [job.project_id,job.job_key,enabled,enabled&&!project.published_paused_at?jobNext(job,job.at):null]);
      return row;
    });
    res.json(updated);
  });
  site.post(prefix+'/:job/runs',requireStudio,async(req,res)=>{
    throttle('app-job-run:'+req.account,16,60000);
    const key=req.get('Idempotency-Key');
    if(!isId(key))throw new Problem(422,'手动运行缺少请求标识');
    const run=await transaction(pool,async db=>{
      const {project,job}=await resolveJob(req,db,true);
      const {rows:[previous]}=await db.query('SELECT id,phase FROM app_job_runs WHERE project_id=$1 AND job_key=$2 AND request_key=$3',
        [project.id,job.job_key,key]);
      if(previous)return previous;
      requireActive(project,job);
      if(project.published_paused_at)throw pausedApplication(409);
      const {rows:[created]}=await db.query(`INSERT INTO app_job_runs(id,project_id,job_key,version_id,generation,trigger,request_key,phase)
        VALUES($1,$2,$3,$4,$5,'manual',$6,'queued') ON CONFLICT DO NOTHING RETURNING id,phase`,
      [randomUUID(),project.id,job.job_key,job.version_id,job.generation,key]);
      if(!created)throw busy();
      return created;
    });
    res.status(202).json(run);
  });
}
