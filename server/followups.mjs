import {Problem,transaction} from './db.mjs';
import {workflowTeam} from './team-selection.mjs';

export const followupLifetime="interval '5 minutes'";
export const followupProjectLimit=8;
const maxPerAccount=20;
const stillPending=`status='pending' AND created_at>now()-${followupLifetime}`;

export async function admitFollowup(db,request){
  const {rows:[counts]}=await db.query(`SELECT count(*)::integer AS total,
    count(*) FILTER (WHERE project_id=$2)::integer AS project_total,
    COALESCE(max(position) FILTER (WHERE project_id=$2),0)::integer AS last_position
    FROM agent_followups WHERE account_id=$1 AND ${stillPending}`,[request.account,request.project]);
  if(counts.total>=maxPerAccount||counts.project_total>=followupProjectLimit)throw new Problem(429,'后续任务队列已满');
  await db.query(`INSERT INTO agent_followups(id,account_id,project_id,request_key,fingerprint,prompt,workflow,example,connector_ids,resource_context,position,model_profile,agent_team,connector_bindings)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,[request.id,request.account,request.project,request.key,request.fingerprint,
    request.prompt,request.workflow,request.example,request.connectors,JSON.stringify(request.resourceContext),counts.last_position+1,
    request.model,request.team,request.connectorBindings]);
  await db.query('UPDATE projects SET updated_at=now() WHERE id=$1',[request.project]);
}

export async function readFollowups(db,project){
  const {rows}=await db.query(`SELECT id,prompt,workflow,position,revision,created_at,changed_at,connector_ids,model_profile,agent_team,
    (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',entry->>'id','name',entry->>'name')),'[]'::jsonb)
      FROM jsonb_array_elements(resource_context) entry) AS resources,
    CASE WHEN status='pending' AND created_at<=now()-${followupLifetime} THEN 'expired' ELSE status END AS status
    FROM agent_followups WHERE project_id=$1 AND status<>'admitted'
    ORDER BY CASE WHEN ${stillPending} THEN 0 ELSE 1 END,
      CASE WHEN ${stillPending} THEN position END,changed_at DESC,id LIMIT 30`,[project]);
  return rows;
}

export async function modifyFollowup(db,project,id,revision,change){
  const edit=typeof change==='string';
  let team=null;
  if(edit){
    const {rows:[previous]}=await db.query(`SELECT agent_team,workflow FROM agent_followups WHERE id=$1 AND project_id=$2 AND revision=$3
      AND ${stillPending} FOR UPDATE`,[id,project,revision]);
    if(!previous)throw new Problem(409,'后续任务已变化、过期或开始执行','FOLLOWUP_CHANGED');
    team=workflowTeam(previous.workflow,previous.agent_team?.mode??'engineer',change,previous.agent_team);
  }
  const {rows:[result]}=await db.query(`UPDATE agent_followups SET prompt=COALESCE($4,prompt),
    agent_team=CASE WHEN $4::text IS NULL THEN agent_team ELSE $5::jsonb END,
    status=CASE WHEN $4::text IS NULL THEN 'cancelled' ELSE status END,revision=revision+1,changed_at=now()
    WHERE id=$1 AND project_id=$2 AND revision=$3 AND ${stillPending} RETURNING id,revision,status`,
  [id,project,revision,edit?change:null,team]);
  if(!result)throw new Problem(409,'后续任务已变化、过期或开始执行','FOLLOWUP_CHANGED');
  return result;
}

export async function reorderFollowups(db,project,expected,order){
  const {rows}=await db.query(`SELECT id FROM agent_followups WHERE project_id=$1 AND ${stillPending} ORDER BY position,id FOR UPDATE`,[project]);
  if(rows.length!==expected.length||rows.some((row,index)=>row.id!==expected[index])){
    throw new Problem(409,'队列顺序已变化，请刷新后重试','FOLLOWUP_CHANGED');
  }
  await db.query(`UPDATE agent_followups queued SET position=ranked.position::integer,changed_at=now()
    FROM unnest($2::uuid[]) WITH ORDINALITY AS ranked(id,position)
    WHERE queued.project_id=$1 AND queued.id=ranked.id AND queued.status='pending'`,[project,order]);
}

export async function queuePresence(db,project){
  const {rows:[inventory]}=await db.query(`SELECT
    EXISTS(SELECT 1 FROM tasks WHERE project_id=$1 AND phase NOT IN ('succeeded','failed','cancelled')) AS active,
    EXISTS(SELECT 1 FROM agent_followups WHERE project_id=$1 AND ${stillPending}) AS waiting`,[project]);
  return inventory;
}

export async function promoteFollowups(pool){
  // Keep expiry separate from project locks. Edits and promotion take project locks first.
  await pool.query(`UPDATE agent_followups SET status='expired',revision=revision+1,changed_at=now()
    WHERE status='pending' AND created_at<=now()-${followupLifetime}`);
  const {rows:accounts}=await pool.query(`SELECT DISTINCT account_id FROM agent_followups WHERE ${stillPending}`);
  for(const {account_id:account} of accounts)await transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[account]);
    const {rows:[{active}]}=await db.query(`SELECT count(*)::integer AS active FROM tasks t JOIN projects p ON p.id=t.project_id
      WHERE p.account_id=$1 AND t.phase NOT IN ('awaiting_approval','succeeded','failed','cancelled')`,[account]);
    const capacity=2-active;
    if(capacity<=0)return;
    const {rows:projects}=await db.query(`SELECT p.id,q.id AS followup_id FROM projects p
      JOIN LATERAL (SELECT id,created_at FROM agent_followups WHERE project_id=p.id AND ${stillPending}
        ORDER BY position,id LIMIT 1) q ON true
      WHERE p.account_id=$1 AND p.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM tasks active WHERE active.project_id=p.id
        AND active.phase NOT IN ('succeeded','failed','cancelled'))
      ORDER BY q.created_at,q.id LIMIT $2 FOR UPDATE OF p SKIP LOCKED`,[account,capacity]);
    for(const project of projects){
      // A statement snapshot may predate the project lock. Re-read the head after acquiring it.
      const {rows:[head]}=await db.query(`SELECT id FROM agent_followups WHERE project_id=$1 AND ${stillPending}
        ORDER BY position,id LIMIT 1`,[project.id]);
      if(head?.id!==project.followup_id)continue;
      const {rows:[request]}=await db.query(`UPDATE agent_followups SET status='admitted',revision=revision+1,changed_at=now()
        WHERE id=$1 AND ${stillPending} RETURNING *`,[head.id]);
      if(!request)continue;
      const {rows:[base]}=await db.query(`SELECT p.current_version,t.example FROM projects p
        LEFT JOIN versions v ON v.id=p.current_version LEFT JOIN tasks t ON t.id=v.source_task WHERE p.id=$1`,[project.id]);
      await db.query(`INSERT INTO tasks(id,project_id,kind,phase,prompt,base_version,example,workflow,connector_ids,resource_context,model_profile,agent_team,connector_bindings)
        VALUES($1,$2,'build','accepted',$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[request.id,project.id,request.prompt,base.current_version,
        base.example??request.example,request.workflow,request.connector_ids,JSON.stringify(request.resource_context),
        request.model_profile,request.agent_team,request.connector_bindings]);
      await db.query("INSERT INTO task_events(task_id,phase) VALUES($1,'accepted')",[request.id]);
      await db.query('INSERT INTO outbox(task_id) VALUES($1)',[request.id]);
      await db.query('UPDATE projects SET updated_at=now() WHERE id=$1',[project.id]);
    }
  });
}
