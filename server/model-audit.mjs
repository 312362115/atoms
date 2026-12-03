import {randomUUID} from 'node:crypto';
import {digest,Problem} from './db.mjs';
import {modelTokenCount} from './model-budget.mjs';

export async function beginModelRequest(db,task,config,stage,candidateId){
  const id=randomUUID();
  await db.query(`INSERT INTO task_model_requests(id,task_id,candidate_id,lease,stage,agent,model,model_profile_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[id,task.id,candidateId??null,task.lease,stage,task.active_agent??null,config.model,config.snapshot.id]);
  return id;
}

function modelRequestResult(trace,reply,error,aborted){
  const raw=reply?.raw;
  const choice=raw?.choices?.[0];
  const message=choice?.message;
  const resultKind=Array.isArray(message?.tool_calls)&&message.tool_calls.length?'tool_calls':
    typeof message?.content==='string'&&message.content.trim()?'answer':null;
  const reference=trace.requestId||raw?.id;
  const providerReferenceHash=typeof reference==='string'&&reference?digest(reference):null;
  const unknown=error&&(aborted||error.reason==='MODEL_RESULT_UNKNOWN'||trace.httpStatus===undefined);
  const complete=!error&&resultKind&&choice.finish_reason!=='length'&&choice.finish_reason!=='content_filter';
  const failCode=error instanceof Problem&&/^MODEL_[A-Z0-9_]{1,60}$/.test(error.reason??'')?error.reason:
    trace.httpStatus>=400?'MODEL_UPSTREAM_HTTP':choice?.finish_reason==='length'?'MODEL_ANSWER_TRUNCATED':
    choice?.finish_reason==='content_filter'?'MODEL_ANSWER_FILTERED':'MODEL_RESPONSE_INVALID';
  return {
    state:unknown?'unknown':complete?'completed':'failed',
    code:unknown?'MODEL_RESULT_UNKNOWN':complete?null:failCode,
    resultKind,providerReferenceHash,responseHash:resultKind?digest(JSON.stringify([message.content,message.tool_calls])):null,
    input:modelTokenCount(raw?.usage?.prompt_tokens),output:modelTokenCount(raw?.usage?.completion_tokens),
  };
}

export async function finishModelRequest(db,id,trace,reply,error,aborted){
  const result=modelRequestResult(trace,reply,error,aborted);
  await db.query(`UPDATE task_model_requests r SET
    state=CASE WHEN $2='unknown' AND t.cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE $2 END,
    error_code=CASE WHEN $2='unknown' AND t.cancel_requested_at IS NOT NULL THEN NULL ELSE $3 END,
    finished_at=clock_timestamp(),http_status=$4,result_kind=$5,provider_reference_hash=$6,response_hash=$7,
    input_tokens=$8,output_tokens=$9 FROM tasks t WHERE r.id=$1 AND r.task_id=t.id AND r.state='started'`,
  [id,result.state,result.code,trace.httpStatus??null,result.resultKind,result.providerReferenceHash,result.responseHash,result.input,result.output]);
}

export async function reconcileModelRequests(db){
  await db.query(`UPDATE task_model_requests r SET state=CASE WHEN t.phase='cancelled' OR t.cancel_requested_at IS NOT NULL
    THEN 'cancelled' ELSE 'unknown' END,
    error_code=CASE WHEN t.phase='cancelled' OR t.cancel_requested_at IS NOT NULL THEN NULL ELSE 'MODEL_RESULT_UNKNOWN' END,
    finished_at=clock_timestamp() FROM tasks t WHERE r.state='started' AND r.task_id=t.id
      AND (t.lease IS DISTINCT FROM r.lease OR t.lease_until<=now() OR t.phase IN ('succeeded','failed','cancelled'))`);
}

export async function listModelRequests(db,id){
  const {rows}=await db.query(`SELECT id,candidate_id,stage,agent,model,model_profile_id,state,started_at,finished_at,http_status,
    result_kind,provider_reference_hash,response_hash,error_code,input_tokens,output_tokens
    FROM task_model_requests WHERE task_id=$1 ORDER BY started_at DESC,id DESC LIMIT 51`,[id]);
  return {items:rows.slice(0,50).reverse(),hasOlder:rows.length>50};
}
