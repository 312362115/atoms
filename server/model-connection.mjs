import {randomUUID} from 'node:crypto';
import {digest,isId,Problem,transaction} from './db.mjs';
import {admitModel,configuredModel,modelReference} from './model-config.mjs';
import {postModelRequest,readProviderJson} from './model-provider.mjs';
import {readModelStream} from './model-stream.mjs';
import {reserveModelBudget,settleModelBudget} from './model-budget.mjs';

const checks=new Set(['chat','tools']);
const responseLimit=96*1024;
const maxTokens=256;
const toolName='atoms_connection_check';
const tools=[{type:'function',function:{name:toolName,description:'Return a connection verification marker.',
  parameters:{type:'object',properties:{value:{type:'string',enum:['ready']}},required:['value'],additionalProperties:false}}}];
const visible=`id,mode,phase,requested_model,checked_model,error_code,http_status,protocol,elapsed_ms,created_at,started_at,completed_at`;
const error=(code,http_status=null,protocol=null)=>({phase:'failed',code,http_status,protocol});
const unknown=()=>({phase:'unknown',code:'MODEL_CHECK_UNKNOWN',http_status:null,protocol:null});

function httpResult(status){
  if(status===401||status===403)return error('MODEL_CHECK_AUTH',status);
  if(status===404)return error('MODEL_CHECK_NOT_FOUND',status);
  if(status===429)return error('MODEL_CHECK_RATE_LIMIT',status);
  if(status>=500)return error('MODEL_CHECK_UPSTREAM',status);
  return error('MODEL_CHECK_REJECTED',status);
}

export async function verifyModelConnection(config,mode,{signal,request=fetch,onUsage}={}){
  const timeout=AbortSignal.timeout(16000);
  const combined=signal?AbortSignal.any([signal,timeout]):timeout;
  const messages=[{role:'user',content:mode==='tools'?
    `Call ${toolName} with value "ready". Do not use any other tool.`:'Reply with the single word READY.'}];
  const stream=mode==='chat'&&config.streaming;
  let response;
  try{
    response=await postModelRequest(config,{messages,maxTokens,tools:mode==='tools'?tools:[],
      stream,signal:combined},request);
  }catch{
    if(signal?.aborted)return unknown();
    return error(timeout.aborted?'MODEL_CHECK_TIMEOUT':'MODEL_CHECK_NETWORK');
  }
  if(!response.ok){await response.body?.cancel().catch(()=>{});return httpResult(response.status);}
  const protocol=response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')?'sse':'json';
  if(protocol==='sse'&&!stream){
    await response.body?.cancel().catch(()=>{});
    return error('MODEL_CHECK_RESPONSE',response.status,protocol);
  }
  try{
    const read=protocol==='sse'?await readModelStream(response.body,{maxBytes:responseLimit,onPreview:()=>{}}):
      await readProviderJson(response.body,responseLimit);
    onUsage?.(read?.usage);
    const choice=read?.choices?.[0];
    if(choice?.finish_reason==='length')return error('MODEL_CHECK_TRUNCATED',response.status,protocol);
    if(!choice?.message||choice.finish_reason==='content_filter')return error('MODEL_CHECK_RESPONSE',response.status,protocol);
    if(mode==='chat'){
      if(typeof choice.message.content!=='string'||!choice.message.content.trim())return error('MODEL_CHECK_RESPONSE',response.status,protocol);
    }else{
      const [call,...extra]=Array.isArray(choice.message.tool_calls)?choice.message.tool_calls:[];
      if(!call||extra.length||call.type!=='function'||typeof call.id!=='string'||!call.id.length||call.id.length>128||
        call.function?.name!==toolName||typeof call.function.arguments!=='string'||call.function.arguments.length>12000){
        return error('MODEL_CHECK_TOOLS',response.status,protocol);
      }
      let value;
      try{value=JSON.parse(call.function.arguments);}catch{return error('MODEL_CHECK_TOOLS',response.status,protocol);}
      if(!value||value.value!=='ready'||Object.keys(value).length!==1)return error('MODEL_CHECK_TOOLS',response.status,protocol);
    }
    return {phase:'succeeded',code:null,http_status:response.status,protocol};
  }catch(reason){
    if(signal?.aborted)return unknown();
    if(timeout.aborted)return error('MODEL_CHECK_TIMEOUT',response.status,protocol);
    return error(reason?.reason==='MODEL_ANSWER_TRUNCATED'?'MODEL_CHECK_TRUNCATED':'MODEL_CHECK_RESPONSE',response.status,protocol);
  }
}

async function expireChecks(db,account=null){
  await db.query(`UPDATE model_connection_checks SET phase=CASE WHEN request_started_at IS NULL THEN 'failed' ELSE 'unknown' END,
    error_code=CASE WHEN request_started_at IS NULL THEN 'MODEL_CHECK_WORKER' ELSE 'MODEL_CHECK_UNKNOWN' END,
    completed_at=now(),lease=NULL,lease_until=NULL WHERE ($1::int IS NULL OR account_id=$1)
    AND ((phase='queued' AND created_at<now()-interval '45 seconds') OR (phase='running' AND lease_until<=now()))`,[account]);
}

export function mountModelChecks(site,{pool,catalog,requireStudio,throttle}){
  const path='/api/agent/model-checks';
  site.get(path,requireStudio,async(req,res)=>{
    await expireChecks(pool,req.account);
    const {rows}=await pool.query(`SELECT ${visible} FROM model_connection_checks WHERE account_id=$1 ORDER BY created_at DESC,id DESC LIMIT 12`,[req.account]);
    res.json({checks:rows});
  });
  site.post(path,requireStudio,async(req,res)=>{
    throttle('model-check:'+req.account,8,60000);
    const key=req.get('idempotency-key');
    const mode=req.body?.mode;
    if(!isId(key)||!checks.has(mode))throw new Problem(422,'请选择模型检测方式','MODEL_CHECK_INVALID');
    const requested=modelReference(req.body?.model);
    const fingerprint=digest(JSON.stringify([mode,requested??null]));
    const result=await transaction(pool,async db=>{
      await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
      await expireChecks(db,req.account);
      const {rows:[previous]}=await db.query(`SELECT ${visible},fingerprint FROM model_connection_checks WHERE account_id=$1 AND request_key=$2`,
        [req.account,key]);
      if(previous){
        if(previous.fingerprint!==fingerprint)throw new Problem(409,'请求标识已用于其他模型检测','MODEL_CHECK_KEY_CHANGED');
        const {fingerprint:_internal,...known}=previous;return known;
      }
      const model=admitModel(catalog,requested,null);
      const {rows:[created]}=await db.query(`INSERT INTO model_connection_checks(id,account_id,request_key,fingerprint,requested_model,mode)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING ${visible}`,[randomUUID(),req.account,key,fingerprint,model,mode]);
      if(!created)throw new Problem(409,'有一项模型连接检测正在进行','MODEL_CHECK_BUSY');
      return created;
    });
    res.status(202).json(result);
  });
}

export function startModelChecks(pool,{catalog,quota,budget,isBusy=()=>false}){
  const stop=new AbortController();
  let running=null,cleaned=0;

  async function perform(job){
    const started=performance.now();
    let outcome;
    let charged=false;
    let usage;
    try{
      const config=configuredModel(catalog,job.requested_model);
      charged=await transaction(pool,async db=>{
        await quota(db);
        if(stop.signal.aborted)return false;
        const result=await db.query(`UPDATE model_connection_checks SET checked_model=$3,request_started_at=now()
          WHERE id=$1 AND lease=$2 AND phase='running' AND lease_until>now()`,[job.id,job.lease,config.snapshot]);
        if(!result.rowCount)return false;
        await reserveModelBudget(db,budget,job.id,config,{kind:'connection-check',maxTokens});
        return true;
      });
      outcome=charged?await verifyModelConnection(config,job.mode,{signal:stop.signal,onUsage:reported=>{usage=reported;}}):error('MODEL_CHECK_WORKER');
    }catch(problem){
      if(!charged&&problem instanceof Problem&&problem.status===429)outcome=error('MODEL_CHECK_QUOTA');
      else if(!charged&&problem instanceof Problem&&['MODEL_NOT_CONFIGURED','MODEL_PROFILE_CHANGED','MODEL_PROFILES_INVALID','MODEL_BUDGET_CONFIG_REQUIRED'].includes(problem.reason)){
        outcome=error(problem.reason);
      }else outcome=charged?unknown():error('MODEL_CHECK_WORKER');
    }
    const finish=db=>db.query(`UPDATE model_connection_checks SET phase=$3,error_code=$4,http_status=$5,protocol=$6,elapsed_ms=$7,
      completed_at=now(),lease=NULL,lease_until=NULL WHERE id=$1 AND lease=$2 AND phase='running' AND lease_until>now()`,
    [job.id,job.lease,outcome.phase,outcome.code,outcome.http_status,outcome.protocol,Math.round(performance.now()-started)]);
    if(charged&&budget.enabled)await transaction(pool,async db=>{
      await settleModelBudget(db,budget,job.id,usage);
      await finish(db);
    });
    else await finish(pool);
  }

  async function tick(){
    await expireChecks(pool);
    if(Date.now()-cleaned>60000){
      await pool.query("DELETE FROM model_connection_checks WHERE created_at<now()-interval '7 days' AND phase NOT IN ('queued','running')");
      cleaned=Date.now();
    }
    if(stop.signal.aborted||isBusy())return;
    const {rows:[job]}=await pool.query(`WITH candidate AS (
      SELECT id FROM model_connection_checks WHERE phase='queued' ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
    ) UPDATE model_connection_checks c SET phase='running',started_at=now(),lease=$1,lease_until=now()+interval '30 seconds'
      FROM candidate WHERE c.id=candidate.id RETURNING c.*`,[randomUUID()]);
    if(job)await perform(job);
  }

  const timer=setInterval(()=>{
    if(stop.signal.aborted||running)return;
    running=tick().catch(()=>{}).finally(()=>{running=null;});
  },1500);
  return async()=>{clearInterval(timer);stop.abort();await running;};
}
