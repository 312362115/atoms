import {followupLifetime} from './followups.mjs';

export const workerStatusSeconds=12;

export async function operationStatus(db,account,schemaRevision){
  const [{rows:[workers]},{rows:[queue]}]=await Promise.all([
    db.query("SELECT count(*) FILTER (WHERE schema_revision=$1)::int AS online, "+
      "count(*) FILTER (WHERE schema_revision<>$1)::int AS outdated, "+
      "COALESCE(bool_or(schedules_ready) FILTER (WHERE schema_revision=$1),false) AS schedules_ready, "+
      "COALESCE(bool_or(followups_ready) FILTER (WHERE schema_revision=$1),false) AS followups_ready "+
      "FROM worker_dispatch_health WHERE last_dispatch_at>=now()-$2*interval '1 second'",[schemaRevision,workerStatusSeconds]),
    db.query("WITH active AS (SELECT t.phase,t.lease_until,COALESCE(t.resumed_at,t.created_at) AS enqueued "+
      "FROM tasks t JOIN projects p ON p.id=t.project_id WHERE p.account_id=$1 AND p.deleted_at IS NULL "+
      "AND t.phase NOT IN ('succeeded','failed','cancelled') AND t.cancel_requested_at IS NULL) "+
      "SELECT count(*) FILTER (WHERE phase<>'awaiting_approval' AND (lease_until IS NULL OR lease_until<=now()))::int AS queued, "+
      "count(*) FILTER (WHERE phase<>'awaiting_approval' AND lease_until>now())::int AS running, "+
      "count(*) FILTER (WHERE phase='awaiting_approval')::int AS approvals, "+
      "EXTRACT(epoch FROM now()-min(enqueued) FILTER (WHERE phase<>'awaiting_approval' "+
      "AND (lease_until IS NULL OR lease_until<=now())))::double precision AS oldest_queued_seconds, "+
      "(SELECT count(*)::int FROM agent_followups f JOIN projects p ON p.id=f.project_id WHERE f.account_id=$1 "+
      "AND p.deleted_at IS NULL AND f.status='pending' AND f.created_at>now()-"+followupLifetime+") AS followups, "+
      "(SELECT count(*)::int FROM agent_schedules WHERE account_id=$1 AND enabled AND next_at<=now()) AS due_schedules FROM active",[account]),
  ]);
  return {workers,queue};
}
