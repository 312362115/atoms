import {randomUUID} from 'node:crypto';
import {isId,Problem,transaction} from './db.mjs';

const bucketsLimit=1800;
const sampleLimit=360;
const samplesPerProjectMinute=16;
const retention="interval '7 days'";
const operations=new Set(['page','read','save','route']);
const methods=new Set(['GET','POST','PUT','PATCH','DELETE']);
const knownFailures=new Set(['APP_ROUTE_RESULT_INVALID','APP_RUNTIME_OUTPUT','APP_RUNNER_UNAVAILABLE','APP_EXECUTION_FAILED','APP_RUNTIME_CAPACITY']);

export function runtimeOutcome(status,reason){
  if(status>=500||knownFailures.has(reason))return {kind:'failure',code:knownFailures.has(reason)?reason:'HTTP_'+status};
  if(status>=400)return {kind:'rejected',code:reason==='RELEASE_CHANGED'?reason:'HTTP_'+status};
  return {kind:'ok',code:null};
}

function safeTarget(trace){
  if(trace.operation==='page')return {method:'GET',path:null};
  if(trace.operation!=='route'||!methods.has(trace.method)||typeof trace.path!=='string'||
    !/^\/(?:[a-z0-9][a-z0-9-]{0,47})(?:\/[a-z0-9][a-z0-9-]{0,47})*$/.test(trace.path)||trace.path.length>120){
    return {method:null,path:null};
  }
  return {method:trace.method,path:trace.path};
}

export function runtimeObserver(pool){
  let bins=new Map(),samples=[];
  const sampled=new Map();
  let pending=null,flushing=null,maintenance=false,lastMaintenance=0;

  function track(req,res,project,operation,started=performance.now()){
    if(!project.published_version||!isId(req.requestId)||!operations.has(operation))return;
    const trace={operation,method:null,path:null};
    res.once('finish',()=>{
      const status=res.statusCode;
      const happenedAt=new Date();
      const minute=new Date(Math.floor(happenedAt.getTime()/60000)*60000).toISOString();
      const key=[project.id,project.published_version,project.generation,minute].join(':');
      let bin=bins.get(key);
      if(!bin){
        if(bins.size>=bucketsLimit)return;
        bin={project_id:project.id,version_id:project.published_version,generation:project.generation,minute,
          requests:0,failures:0,rejected:0,duration_ms:0};
        bins.set(key,bin);
      }
      const outcome=runtimeOutcome(status,req.runtimeReason);
      const duration=Math.round(Math.min(120000,Math.max(0,performance.now()-started)));
      bin.requests++;bin.duration_ms+=duration;
      if(outcome.kind==='rejected')bin.rejected++;
      if(outcome.kind!=='failure')return;
      bin.failures++;
      const sampleKey=project.id+':'+minute;
      const count=sampled.get(sampleKey)?.count??0;
      if(samples.length>=sampleLimit||count>=samplesPerProjectMinute||!count&&sampled.size>=bucketsLimit)return;
      sampled.set(sampleKey,{count:count+1,expires:happenedAt.getTime()+120000});
      samples.push({id:req.requestId,project_id:project.id,version_id:project.published_version,generation:project.generation,
        happened_at:happenedAt.toISOString(),operation,...safeTarget(trace),status,code:outcome.code,duration_ms:duration});
    });
    return trace;
  }

  async function write(batch){
    await transaction(pool,async db=>{
      await db.query("SET LOCAL statement_timeout='2200ms'");
      const claimed=await db.query('INSERT INTO runtime_observation_batches(id) VALUES($1) ON CONFLICT DO NOTHING',[batch.id]);
      if(!claimed.rowCount)return;
      await db.query(`INSERT INTO runtime_observation_minutes(project_id,version_id,generation,minute,requests,failures,rejected,duration_ms)
        SELECT project_id,version_id,generation,minute,requests,failures,rejected,duration_ms
        FROM jsonb_to_recordset($1) AS row(project_id uuid,version_id uuid,generation int,minute timestamptz,
          requests bigint,failures bigint,rejected bigint,duration_ms bigint)
        ON CONFLICT(project_id,minute,generation,version_id) DO UPDATE SET
          requests=runtime_observation_minutes.requests+EXCLUDED.requests,
          failures=runtime_observation_minutes.failures+EXCLUDED.failures,
          rejected=runtime_observation_minutes.rejected+EXCLUDED.rejected,
          duration_ms=runtime_observation_minutes.duration_ms+EXCLUDED.duration_ms`,[JSON.stringify(batch.bins)]);
      if(batch.samples.length)await db.query(`INSERT INTO runtime_observation_failures(id,project_id,version_id,generation,happened_at,operation,
        method,path,status,code,duration_ms) SELECT id,project_id,version_id,generation,happened_at,operation,method,path,status,code,duration_ms
        FROM jsonb_to_recordset($1) AS row(id uuid,project_id uuid,version_id uuid,generation int,happened_at timestamptz,operation text,
          method text,path text,status int,code text,duration_ms int) ON CONFLICT DO NOTHING`,[JSON.stringify(batch.samples)]);
    });
  }

  function flush(){
    if(flushing)return flushing;
    if(!pending&&bins.size){
      pending={id:randomUUID(),bins:[...bins.keys()].sort().map(key=>bins.get(key)),samples};bins=new Map();samples=[];
    }
    if(!pending)return Promise.resolve();
    flushing=write(pending).then(()=>{pending=null;}).finally(()=>{flushing=null;});
    return flushing;
  }

  async function prune(){
    if(maintenance)return;
    maintenance=true;
    try{
      await pool.query(`DELETE FROM runtime_observation_minutes WHERE ctid IN (
        SELECT ctid FROM runtime_observation_minutes WHERE minute<now()-${retention} LIMIT 1800)`);
      await pool.query(`DELETE FROM runtime_observation_failures WHERE id IN (
        SELECT id FROM runtime_observation_failures WHERE happened_at<now()-${retention} LIMIT 1800)`);
      await pool.query(`DELETE FROM runtime_observation_batches WHERE id IN (
        SELECT id FROM runtime_observation_batches WHERE created_at<now()-${retention} LIMIT 1800)`);
    }finally{maintenance=false;}
  }

  const timer=setInterval(()=>{
    const now=Date.now();
    for(const [key,value] of sampled)if(value.expires<=now)sampled.delete(key);
    if(!flushing)void flush().catch(()=>{});
    if(now-lastMaintenance>60000){lastMaintenance=now;void prune().catch(()=>{});}
  },1000).unref();

  async function stop(){
    clearInterval(timer);
    await flush().catch(()=>{});
    if(bins.size&&!pending)await flush().catch(()=>{});
  }

  async function read(project,scope){
    if(!['current','all'].includes(scope))throw new Problem(422,'请选择有效的运行范围');
    const synchronized=await flush().then(()=>true,()=>false);
    const generation=scope==='current'?project.generation:null;
    return transaction(pool,async db=>{
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const args=[project.id,generation];
      const {rows:[summary]}=await db.query(`SELECT COALESCE(sum(requests),0)::double precision AS requests,
        COALESCE(sum(failures),0)::double precision AS failures,COALESCE(sum(rejected),0)::double precision AS rejected,
        CASE WHEN sum(requests)>0 THEN round(sum(duration_ms)::numeric/sum(requests))::int END AS average_ms
        FROM runtime_observation_minutes WHERE project_id=$1 AND minute>=date_trunc('minute',now())-interval '59 minutes'
        AND ($2::int IS NULL OR generation=$2)`,args);
      const {rows}=await db.query(`SELECT f.id,f.happened_at,f.operation,f.method,f.path,f.status,f.code,f.duration_ms,f.generation,
        v.number FROM runtime_observation_failures f JOIN versions v ON v.id=f.version_id AND v.project_id=f.project_id
        WHERE f.project_id=$1 AND f.happened_at>=now()-${retention} AND ($2::int IS NULL OR f.generation=$2)
        ORDER BY f.happened_at DESC,f.id DESC LIMIT 30`,args);
      return {summary,failures:rows,currentGeneration:project.generation,synchronized};
    });
  }

  return {track,stop,read};
}
