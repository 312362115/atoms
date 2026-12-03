import {randomUUID} from 'node:crypto';
import {CronExpressionParser} from 'cron-parser';
import {Problem, transaction} from './db.mjs';
import {followupLifetime} from './followups.mjs';

export const scheduleQueue='atoms-schedule-clock';

export function nextOccurrence(cron,timeZone,after=new Date()) {
  try {
    if(typeof cron!=='string'||cron.length>80||cron.trim().split(/\s+/).length!==5)throw new Error('Invalid cron shape');
    new Intl.DateTimeFormat('en',{timeZone});
    return CronExpressionParser.parse(cron,{tz:timeZone,currentDate:after}).next().toDate();
  } catch {throw new Problem(422,'请输入有效的五段 Cron 表达式和时区');}
}

export async function listSchedules(db,account) {
  const {rows}=await db.query(`SELECT s.id,s.project_id,p.name AS project_name,s.name,s.prompt,s.workflow,s.cron,s.time_zone,s.next_at,s.enabled,
    s.connector_ids,s.model_profile,s.agent_team,(SELECT COALESCE(jsonb_agg(resource->>'id'),'[]'::jsonb) FROM jsonb_array_elements(s.resource_context) resource) AS resource_ids,
    r.scheduled_for AS last_scheduled_at,r.task_id AS last_task_id,r.phase AS last_phase,r.error AS last_error
    FROM agent_schedules s LEFT JOIN projects p ON p.id=s.project_id
    LEFT JOIN LATERAL (
      (SELECT a.scheduled_for,a.task_id,t.phase,t.error FROM agent_schedule_runs a JOIN tasks t ON t.id=a.task_id
        WHERE a.schedule_id=s.id ORDER BY a.scheduled_for DESC LIMIT 1)
      UNION ALL
      (SELECT scheduled_for,NULL::uuid,'delivered',NULL::text FROM agent_reminder_deliveries WHERE schedule_id=s.id
        ORDER BY scheduled_for DESC LIMIT 1)
      ORDER BY scheduled_for DESC LIMIT 1
    ) r ON true
    WHERE s.account_id=$1 AND p.deleted_at IS NULL ORDER BY s.created_at DESC LIMIT 100`,[account]);
  return rows;
}

export async function scheduleHistory(db,id) {
  const {rows}=await db.query(`SELECT r.task_id AS id,r.task_id,t.project_id,r.scheduled_for,t.phase,t.created_at,t.changed_at,t.error,t.model_profile,t.agent_team
    FROM agent_schedule_runs r JOIN tasks t ON t.id=r.task_id WHERE r.schedule_id=$1
    UNION ALL
    SELECT id,NULL::uuid,NULL::uuid,scheduled_for,'delivered',delivered_at,delivered_at,NULL,NULL,NULL
    FROM agent_reminder_deliveries WHERE schedule_id=$1 ORDER BY scheduled_for DESC LIMIT 30`,[id]);
  return rows;
}

export async function reminderInbox(db,account,summary) {
  const {rows:[{unread}]}=await db.query(`SELECT count(*)::integer AS unread FROM agent_reminder_deliveries d
    JOIN agent_schedules s ON s.id=d.schedule_id WHERE s.account_id=$1 AND d.read_at IS NULL`,[account]);
  if(summary)return {unread};
  const {rows}=await db.query(`SELECT d.id,d.title,d.body,d.scheduled_for,d.delivered_at,d.read_at FROM agent_reminder_deliveries d
    JOIN agent_schedules s ON s.id=d.schedule_id WHERE s.account_id=$1
    ORDER BY (d.read_at IS NULL) DESC,d.delivered_at DESC,d.id LIMIT 30`,[account]);
  return {unread,reminders:rows};
}

export async function readReminder(db,account,id) {
  const {rows:[delivery]}=await db.query(`UPDATE agent_reminder_deliveries d SET read_at=COALESCE(d.read_at,now())
    FROM agent_schedules s WHERE d.id=$1 AND d.schedule_id=s.id AND s.account_id=$2 RETURNING d.read_at`,[id,account]);
  if(!delivery)throw new Problem(404,'提醒不可访问');
  return delivery;
}

async function advanceSchedule(db,schedule) {
  const next=schedule.cron?nextOccurrence(schedule.cron,schedule.time_zone,schedule.database_time):null;
  await db.query('UPDATE agent_schedules SET next_at=$2::timestamptz,enabled=($2::timestamptz IS NOT NULL) WHERE id=$1',[schedule.id,next]);
}

async function deliverReminders(db,account) {
  const {rows}=await db.query(`SELECT id,name,prompt,time_zone,cron,next_at,now() AS database_time
    FROM agent_schedules WHERE account_id=$1 AND workflow='reminder' AND enabled AND next_at<=now()
    ORDER BY next_at,id LIMIT 30 FOR UPDATE SKIP LOCKED`,[account]);
  for(const schedule of rows){
    await db.query(`INSERT INTO agent_reminder_deliveries(id,schedule_id,scheduled_for,title,body)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(schedule_id,scheduled_for) DO NOTHING`,
    [randomUUID(),schedule.id,schedule.next_at,schedule.name,schedule.prompt]);
    await advanceSchedule(db,schedule);
  }
}

export async function enqueueSchedules(pool) {
  const {rows:accounts}=await pool.query('SELECT DISTINCT account_id FROM agent_schedules WHERE enabled AND next_at<=now()');
  for(const {account_id:account} of accounts)await transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[account]);
    await deliverReminders(db,account);
    const {rows:[{active}]}=await db.query(`SELECT count(*)::integer AS active FROM tasks t JOIN projects p ON p.id=t.project_id
      WHERE p.account_id=$1 AND t.phase NOT IN ('awaiting_approval','succeeded','failed','cancelled')`,[account]);
    const capacity=2-active;
    if(capacity<=0)return;
    const {rows:due}=await db.query(`SELECT s.*,p.current_version,t.example,now() AS database_time
      FROM agent_schedules s JOIN projects p ON p.id=s.project_id
      LEFT JOIN versions v ON p.current_version=v.id LEFT JOIN tasks t ON v.source_task=t.id
      WHERE s.account_id=$1 AND p.deleted_at IS NULL AND s.enabled AND s.next_at<=now() AND NOT EXISTS (SELECT 1 FROM tasks concurrent
        WHERE concurrent.project_id=s.project_id AND concurrent.phase NOT IN ('succeeded','failed','cancelled'))
      AND NOT EXISTS (SELECT 1 FROM agent_followups pending WHERE pending.project_id=s.project_id
        AND pending.status='pending' AND pending.created_at>now()-${followupLifetime})
      ORDER BY s.next_at,s.id LIMIT 8 FOR UPDATE OF s,p SKIP LOCKED`,[account]);
    const queued=new Set();
    for(const schedule of due){
      if(queued.size===capacity)break;
      if(queued.has(schedule.project_id))continue;
      queued.add(schedule.project_id);
      const task=randomUUID();
      await db.query(`INSERT INTO tasks(id,project_id,kind,phase,prompt,workflow,base_version,example,connector_ids,resource_context,model_profile,agent_team,connector_bindings)
        VALUES($1,$2,'build','accepted',$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [task,schedule.project_id,schedule.prompt,schedule.workflow,schedule.current_version,schedule.example,
        schedule.connector_ids,JSON.stringify(schedule.resource_context),schedule.model_profile,schedule.agent_team,schedule.connector_bindings]);
      await db.query("INSERT INTO task_events(task_id,phase) VALUES($1,'accepted')",[task]);
      await db.query('INSERT INTO outbox(task_id) VALUES($1)',[task]);
      await db.query('INSERT INTO agent_schedule_runs(schedule_id,scheduled_for,task_id) VALUES($1,$2,$3)',
        [schedule.id,schedule.next_at,task]);
      await advanceSchedule(db,schedule);
      await db.query('UPDATE projects SET updated_at=now() WHERE id=$1',[schedule.project_id]);
    }
  });
}
