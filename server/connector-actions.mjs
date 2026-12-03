import {randomUUID} from 'node:crypto';
import {digest,Problem,transaction} from './db.mjs';
import {canonicalJson} from './workspace-contract.mjs';

export const approvalDeadlineSeconds=1800;
export const actionUnavailable=()=>new Problem(409,'连接器授权或工具定义已变化，外部写入没有执行','CONNECTOR_ACTION_INVALIDATED');
export const actionUnknown=()=>new Problem(409,'连接器未确认写入结果，请先核对外部系统记录','CONNECTOR_ACTION_UNKNOWN');
const declinedMessage='用户拒绝此项外部写入。该操作没有执行，请继续可完成的步骤。';

export async function connectorContinuation(db,task){
  if(!task.awaiting_tool_id)return null;
  const {rows:[action]}=await db.query('SELECT * FROM agent_connector_actions WHERE id=$1 AND task_id=$2',
    [task.awaiting_tool_id,task.id]);
  return action??null;
}

async function stillConnected(db,task,action){
  const {rowCount}=await db.query(`SELECT 1 FROM agent_connectors c JOIN projects p ON p.account_id=c.account_id
    WHERE p.id=$1 AND c.connector_id=$2 AND c.connection_id=$3 AND NOT c.oauth_reauthorization FOR SHARE OF c`,
  [task.project_id,action.connector,action.connectionId]);
  return rowCount>0;
}

export async function parkConnectorAction(pool,task,own,action,args,checkpoint){
  action.validate(args);
  const fingerprint=digest(JSON.stringify(canonicalJson([action.connector,action.remoteTool,args])));
  return transaction(pool,async db=>{
    await own(db,task);
    const {rows:[previous]}=await db.query(`SELECT status,result FROM agent_connector_actions WHERE task_id=$1 AND fingerprint=$2`,
      [task.id,fingerprint]);
    if(previous?.status==='completed')return {output:previous.result};
    if(previous?.status==='declined')return {output:declinedMessage};
    if(previous)throw actionUnknown();
    if(!await stillConnected(db,task,action))throw actionUnavailable();
    const id=randomUUID();
    await db.query(`INSERT INTO agent_connector_actions(id,task_id,connector_id,connector_name,tool,destination,connection_id,
      contract_hash,fingerprint,arguments,checkpoint,status,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending',now()+$12*interval '1 second')`,
    [id,task.id,action.connector,action.connectorName,action.remoteTool,action.destination,action.connectionId,action.contractHash,
      fingerprint,args,checkpoint,approvalDeadlineSeconds]);
    await db.query("UPDATE tasks SET awaiting_tool_id=$2,phase='awaiting_approval',lease=NULL,lease_until=NULL,changed_at=now() WHERE id=$1",
      [task.id,id]);
    await db.query("INSERT INTO task_events(task_id,phase) VALUES($1,'tool_approval_required')",[task.id]);
    return {paused:true};
  });
}

export async function rejectConnectorAction(db,action){
  if(action?.status==='approved')await db.query(`UPDATE agent_connector_actions SET status='rejected',finished_at=now()
    WHERE id=$1 AND status='approved'`,[action.id]);
}

export async function resumeConnectorAction(pool,task,own,saved,action){
  if(saved.status==='declined')return declinedMessage;
  if(saved.status==='completed')return saved.result;
  if(saved.status!=='approved')throw actionUnavailable();
  if(!action||saved.connector_id!==action.connector||saved.tool!==action.remoteTool||
    saved.connection_id!==action.connectionId||saved.contract_hash!==action.contractHash){
    await rejectConnectorAction(pool,saved);
    throw actionUnavailable();
  }
  action.validate(saved.arguments);
  const started=await transaction(pool,async db=>{
    await own(db,task);
    if(!await stillConnected(db,task,action))return false;
    const row=await db.query(`UPDATE agent_connector_actions SET status='running'
      WHERE id=$1 AND task_id=$2 AND status='approved' AND expires_at>now()`,[saved.id,task.id]);
    if(!row.rowCount)return false;
    await db.query("INSERT INTO task_events(task_id,phase) VALUES($1,'tool_executing')",[task.id]);
    return true;
  });
  if(!started){await rejectConnectorAction(pool,saved);throw actionUnavailable();}
  try{
    task.signal.throwIfAborted();
    const result=await action.execute(saved.arguments);
    await transaction(pool,async db=>{
      const row=await db.query(`UPDATE agent_connector_actions SET status='completed',result=$2,finished_at=now()
        WHERE id=$1 AND status='running'`,[saved.id,result]);
      if(!row.rowCount)throw actionUnknown();
      await db.query("INSERT INTO task_events(task_id,phase) VALUES($1,'tool_completed')",[task.id]);
    });
    return result;
  }catch{
    await recordUnknownConnectorAction(pool,saved.id);
    throw actionUnknown();
  }
}

export async function recordUnknownConnectorAction(db,id){
  await db.query("UPDATE agent_connector_actions SET status='unknown',finished_at=now() WHERE id=$1 AND status='running'",[id]);
}

export async function expireConnectorActions(db){
  await db.query(`WITH expired AS (
    UPDATE tasks t SET phase='failed',failed_phase='awaiting_approval',error_code='CONNECTOR_APPROVAL_EXPIRED',
      error='连接器写入确认已过期',changed_at=now(),awaiting_tool_id=NULL
    FROM agent_connector_actions a WHERE t.awaiting_tool_id=a.id AND t.phase='awaiting_approval'
      AND a.status='pending' AND a.expires_at<=now() RETURNING t.id,a.id AS action_id
  ), marked AS (
    UPDATE agent_connector_actions a SET status='expired',finished_at=now() FROM expired e WHERE a.id=e.action_id
    RETURNING e.id
  ) INSERT INTO task_events(task_id,phase) SELECT id,'failed' FROM marked`);
  await db.query(`UPDATE agent_connector_actions a SET status='unknown',finished_at=now()
    FROM tasks t WHERE a.task_id=t.id AND t.phase IN ('succeeded','failed','cancelled') AND a.status='running'`);
  await db.query(`UPDATE agent_connector_actions a SET status='cancelled',finished_at=now()
    FROM tasks t WHERE a.task_id=t.id AND t.phase IN ('failed','cancelled') AND a.status IN ('pending','approved')`);
}
