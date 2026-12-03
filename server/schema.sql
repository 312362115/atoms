CREATE TABLE IF NOT EXISTS atoms_schema_revisions (
  revision text PRIMARY KEY CHECK (revision ~ '^[a-f0-9]{64}$'),
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS worker_dispatch_health (
  id uuid PRIMARY KEY,
  schema_revision text NOT NULL REFERENCES atoms_schema_revisions(revision),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_dispatch_at timestamptz,
  schedules_ready boolean NOT NULL DEFAULT false,
  followups_ready boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS accounts (
  id integer PRIMARY KEY CHECK (id = 1),
  username text NOT NULL UNIQUE,
  password_hash text NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  digest text PRIMARY KEY,
  account_id integer NOT NULL REFERENCES accounts(id),
  audience text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS design_themes (
  id uuid PRIMARY KEY,
  account_id integer NOT NULL REFERENCES accounts(id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  spec jsonb NOT NULL CHECK (jsonb_typeof(spec)='object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS design_themes_account_recent ON design_themes(account_id,updated_at DESC,id);

CREATE TABLE IF NOT EXISTS projects (
  id uuid PRIMARY KEY,
  account_id integer NOT NULL REFERENCES accounts(id),
  name text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  current_version uuid,
  published_version uuid,
  generation integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS projects_account_recent ON projects(account_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tasks (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  kind text NOT NULL CHECK (kind IN ('build','edit','restore','remix','import','publish','rollback','unpublish','race','race-apply')),
  phase text NOT NULL CHECK (phase IN ('accepted','planning','awaiting_approval','generating','building','checking','repairing','saving','succeeded','failed','cancelled')),
  prompt text,
  base_version uuid,
  target_version uuid,
  expected_generation integer,
  lease uuid,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  changed_at timestamptz NOT NULL DEFAULT now(),
  output_version uuid,
  error text
);
CREATE TABLE IF NOT EXISTS agent_followups (
  id uuid PRIMARY KEY,
  account_id integer NOT NULL REFERENCES accounts(id),
  project_id uuid NOT NULL REFERENCES projects(id),
  request_key text NOT NULL,
  fingerprint text NOT NULL,
  prompt text NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 8000),
  workflow text NOT NULL CHECK (workflow IN ('build','plan','ask','research')),
  example text CHECK (example IN ('budget','temperature')),
  connector_ids text[] NOT NULL DEFAULT '{}',
  resource_context jsonb NOT NULL DEFAULT '[]',
  position integer NOT NULL CHECK (position>0),
  revision integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','admitted','cancelled','expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  changed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(account_id, request_key)
);
CREATE INDEX IF NOT EXISTS agent_followups_project_pending ON agent_followups(project_id,position,id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS agent_followups_account_pending ON agent_followups(account_id,created_at) WHERE status='pending';
CREATE INDEX IF NOT EXISTS agent_followups_project_recent ON agent_followups(project_id,changed_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS tasks_one_active ON tasks(project_id)
  WHERE phase NOT IN ('succeeded','failed','cancelled');
CREATE INDEX IF NOT EXISTS tasks_recovery ON tasks(lease_until)
  WHERE phase NOT IN ('succeeded','failed','cancelled');
CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id, created_at DESC);
CREATE TABLE IF NOT EXISTS race_runs (
  task_id uuid PRIMARY KEY REFERENCES tasks(id),
  preset text NOT NULL CHECK (preset IN ('turbo','standard','custom')),
  creativity text NOT NULL CHECK (creativity IN ('balanced','creative')),
  applied_version uuid
);
CREATE TABLE IF NOT EXISTS race_candidates (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES race_runs(task_id),
  position integer NOT NULL CHECK (position BETWEEN 0 AND 3),
  model_profile jsonb NOT NULL,
  phase text NOT NULL DEFAULT 'accepted' CHECK (phase IN ('accepted','generating','building','checking','ready','failed','cancelled')),
  model_started_at timestamptz,
  provider_request_id text,
  model_response_hash text,
  source_draft jsonb,
  artifact jsonb,
  artifact_hash text,
  thumbnail text,
  error_code text,
  error text,
  diagnostic jsonb,
  changed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(task_id,position)
);
CREATE INDEX IF NOT EXISTS race_candidates_model_recent ON race_candidates(model_started_at) WHERE model_started_at IS NOT NULL;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS race_candidate_id uuid REFERENCES race_candidates(id);
CREATE TABLE IF NOT EXISTS task_events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks(id),
  phase text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS task_events_task_seq ON task_events(task_id,seq);
CREATE TABLE IF NOT EXISTS project_plan_feedback (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  task_id uuid NOT NULL REFERENCES tasks(id),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2400),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_plan_feedback_timeline ON project_plan_feedback(project_id,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS project_plan_feedback_task ON project_plan_feedback(task_id,created_at,id);
CREATE TABLE IF NOT EXISTS versions (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  number integer NOT NULL,
  artifact jsonb NOT NULL,
  artifact_hash text NOT NULL,
  source_task uuid NOT NULL UNIQUE REFERENCES tasks(id),
  restored_from uuid REFERENCES versions(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(project_id,number)
);
CREATE TABLE IF NOT EXISTS project_remixes (
  project_id uuid PRIMARY KEY REFERENCES projects(id),
  source_project_id uuid NOT NULL REFERENCES projects(id),
  source_version_id uuid NOT NULL REFERENCES versions(id),
  source_name text NOT NULL,
  source_environment text CHECK (source_environment IN ('preview','published')),
  copied_data boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (project_id<>source_project_id AND (NOT copied_data OR source_environment IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS project_imports (
  project_id uuid PRIMARY KEY REFERENCES projects(id),
  filename text NOT NULL,
  format text NOT NULL CHECK (format IN ('bundle','source')),
  source_project_name text NOT NULL,
  source_version_number integer,
  source_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS project_import_drafts (
  id uuid PRIMARY KEY,
  session_digest text NOT NULL REFERENCES sessions(digest) ON DELETE CASCADE,
  filename text NOT NULL,
  inspected jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);
ALTER TABLE project_imports ADD COLUMN IF NOT EXISTS github jsonb;
ALTER TABLE project_imports ADD COLUMN IF NOT EXISTS github_sync_version uuid REFERENCES versions(id);
ALTER TABLE project_imports ADD COLUMN IF NOT EXISTS github_origin_only boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS github_repository_creations (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  owner text NOT NULL,
  owner_id bigint NOT NULL,
  name text NOT NULL,
  phase text NOT NULL CHECK (phase IN ('creating','unknown','failed','succeeded')),
  error text,
  repository_id bigint,
  started_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS github_repository_create_project ON github_repository_creations(project_id)
  WHERE phase IN ('creating','unknown','succeeded');
CREATE UNIQUE INDEX IF NOT EXISTS github_repository_create_name ON github_repository_creations(lower(owner),lower(name))
  WHERE phase IN ('creating','unknown','succeeded');
CREATE INDEX IF NOT EXISTS github_repository_create_history ON github_repository_creations(project_id,started_at DESC);
CREATE TABLE IF NOT EXISTS github_project_pushes (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  session_digest text NOT NULL,
  version_id uuid NOT NULL REFERENCES versions(id),
  baseline_version uuid NOT NULL REFERENCES versions(id),
  expected_head text NOT NULL,
  tree_id text NOT NULL,
  branch_id text NOT NULL,
  repository jsonb NOT NULL,
  paths jsonb NOT NULL,
  digest text NOT NULL,
  phase text NOT NULL DEFAULT 'prepared' CHECK (phase IN ('prepared','sending','unknown','succeeded','failed')),
  remote_commit text,
  error_code text,
  error text,
  started_at timestamptz,
  expires_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS github_project_push_active ON github_project_pushes(project_id) WHERE phase IN ('sending','unknown');
CREATE INDEX IF NOT EXISTS github_project_push_history ON github_project_pushes(project_id,started_at DESC) WHERE phase<>'prepared';
CREATE INDEX IF NOT EXISTS github_project_push_expiry ON github_project_pushes(expires_at) WHERE phase='prepared';
ALTER TABLE github_project_pushes ALTER COLUMN baseline_version DROP NOT NULL;
CREATE TABLE IF NOT EXISTS project_domains (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  hostname text NOT NULL UNIQUE,
  routing text NOT NULL CHECK (routing IN ('cname','address')),
  proof text NOT NULL,
  state text NOT NULL DEFAULT 'dns' CHECK (state IN ('dns','tls','active')),
  is_primary boolean NOT NULL DEFAULT false,
  checked_at timestamptz,
  dns_until timestamptz,
  failure text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT is_primary OR state='active')
);
CREATE UNIQUE INDEX IF NOT EXISTS project_domains_primary ON project_domains(project_id) WHERE is_primary;
CREATE INDEX IF NOT EXISTS project_domains_project ON project_domains(project_id,created_at);
CREATE INDEX IF NOT EXISTS project_domains_maintenance ON project_domains(checked_at) WHERE state='active';
CREATE TABLE IF NOT EXISTS runtime_observation_batches (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS runtime_observation_batches_expiry ON runtime_observation_batches(created_at);
CREATE TABLE IF NOT EXISTS runtime_observation_minutes (
  project_id uuid NOT NULL REFERENCES projects(id),
  version_id uuid NOT NULL REFERENCES versions(id),
  generation integer NOT NULL,
  minute timestamptz NOT NULL,
  requests bigint NOT NULL,
  failures bigint NOT NULL,
  rejected bigint NOT NULL,
  duration_ms bigint NOT NULL,
  PRIMARY KEY(project_id,minute,generation,version_id)
);
CREATE INDEX IF NOT EXISTS runtime_observation_minutes_expiry ON runtime_observation_minutes(minute);
CREATE TABLE IF NOT EXISTS runtime_observation_failures (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  version_id uuid NOT NULL REFERENCES versions(id),
  generation integer NOT NULL,
  happened_at timestamptz NOT NULL,
  operation text NOT NULL CHECK (operation IN ('page','read','save','route')),
  method text,
  path text,
  status integer NOT NULL,
  code text NOT NULL,
  duration_ms integer NOT NULL
);
CREATE INDEX IF NOT EXISTS runtime_observation_failures_project ON runtime_observation_failures(project_id,happened_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS runtime_observation_failures_expiry ON runtime_observation_failures(happened_at);
CREATE INDEX IF NOT EXISTS project_import_drafts_expiry ON project_import_drafts(expires_at);
CREATE INDEX IF NOT EXISTS project_import_drafts_session ON project_import_drafts(session_digest);
CREATE TABLE IF NOT EXISTS project_template_origins (
  project_id uuid PRIMARY KEY REFERENCES projects(id),
  template_id text NOT NULL,
  template_name text NOT NULL,
  template_revision text NOT NULL
);
CREATE TABLE IF NOT EXISTS template_bookmarks (
  account_id integer NOT NULL REFERENCES accounts(id),
  template_id text NOT NULL,
  PRIMARY KEY(account_id,template_id)
);
CREATE TABLE IF NOT EXISTS template_trials (
  id uuid PRIMARY KEY,
  template_id text NOT NULL,
  template_revision text NOT NULL,
  session_digest text NOT NULL REFERENCES sessions(digest) ON DELETE CASCADE,
  revision integer NOT NULL DEFAULT 0,
  rows jsonb NOT NULL DEFAULT '[]',
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS template_trials_session ON template_trials(session_digest);
CREATE INDEX IF NOT EXISTS template_trials_expiry ON template_trials(expires_at);
CREATE TABLE IF NOT EXISTS template_trial_mutations (
  trial_id uuid NOT NULL REFERENCES template_trials(id) ON DELETE CASCADE,
  key uuid NOT NULL,
  fingerprint text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(trial_id,key)
);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS import_source jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS github_revision text;
CREATE TABLE IF NOT EXISTS model_connection_checks (
  id uuid PRIMARY KEY,
  account_id integer NOT NULL REFERENCES accounts(id),
  request_key uuid NOT NULL,
  fingerprint text NOT NULL,
  requested_model jsonb,
  checked_model jsonb,
  mode text NOT NULL CHECK (mode IN ('chat','tools')),
  phase text NOT NULL DEFAULT 'queued' CHECK (phase IN ('queued','running','succeeded','failed','unknown')),
  error_code text,
  http_status integer,
  protocol text CHECK (protocol IN ('json','sse')),
  elapsed_ms integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  request_started_at timestamptz,
  completed_at timestamptz,
  lease uuid,
  lease_until timestamptz,
  UNIQUE(account_id,request_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS model_connection_checks_single_active ON model_connection_checks(account_id) WHERE phase IN ('queued','running');
CREATE INDEX IF NOT EXISTS model_connection_checks_recent ON model_connection_checks(account_id,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS model_connection_checks_spend ON model_connection_checks(request_started_at) WHERE request_started_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS model_calls (
  task_id uuid PRIMARY KEY REFERENCES tasks(id),
  model text NOT NULL,
  provider_request_id text,
  state text NOT NULL CHECK (state IN ('started','completed','failed')),
  response_hash text,
  bundle jsonb,
  usage jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS outbox (
  task_id uuid PRIMARY KEY REFERENCES tasks(id),
  available_at timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz
);
CREATE TABLE IF NOT EXISTS request_keys (
  account_id integer NOT NULL REFERENCES accounts(id),
  key text NOT NULL,
  digest text NOT NULL,
  project_id uuid NOT NULL REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED,
  task_id uuid NOT NULL REFERENCES tasks(id) DEFERRABLE INITIALLY DEFERRED,
  PRIMARY KEY(account_id,key)
);
CREATE TABLE IF NOT EXISTS releases (
  project_id uuid NOT NULL REFERENCES projects(id),
  generation integer NOT NULL,
  task_id uuid NOT NULL UNIQUE REFERENCES tasks(id),
  version_id uuid REFERENCES versions(id),
  operation text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(project_id,generation)
);
ALTER TABLE releases ADD COLUMN IF NOT EXISTS initial_data jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS initial_data_selection jsonb;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS published_paused_at timestamptz;
CREATE TABLE IF NOT EXISTS hosted_project_addresses (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  label text NOT NULL UNIQUE CHECK (label ~ '^[a-z0-9][a-z0-9-]{4,28}[a-z0-9]$'),
  is_primary boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  issued_at timestamptz,
  CHECK (is_primary OR issued_at IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS hosted_project_addresses_primary ON hosted_project_addresses(project_id) WHERE is_primary;
CREATE INDEX IF NOT EXISTS hosted_project_addresses_project ON hosted_project_addresses(project_id,created_at);
CREATE TABLE IF NOT EXISTS release_availability_events (
  project_id uuid NOT NULL REFERENCES projects(id),
  generation integer NOT NULL,
  version_id uuid NOT NULL REFERENCES versions(id),
  operation text NOT NULL CHECK (operation IN ('pause','resume')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(project_id,generation)
);
CREATE TABLE IF NOT EXISTS app_data (
  project_id uuid NOT NULL REFERENCES projects(id),
  environment text NOT NULL CHECK (environment IN ('preview','published')),
  revision integer NOT NULL DEFAULT 0,
  rows jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY(project_id,environment)
);
CREATE TABLE IF NOT EXISTS mutations (
  project_id uuid NOT NULL REFERENCES projects(id),
  environment text NOT NULL,
  key uuid NOT NULL,
  digest text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(project_id,environment,key)
);
CREATE TABLE IF NOT EXISTS app_job_schedules (
  project_id uuid NOT NULL REFERENCES projects(id),
  job_key text NOT NULL,
  name text NOT NULL,
  cron text NOT NULL,
  time_zone text NOT NULL,
  method text NOT NULL,
  path text NOT NULL,
  input jsonb NOT NULL,
  version_id uuid REFERENCES versions(id),
  generation integer NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  next_at timestamptz,
  PRIMARY KEY(project_id,job_key),
  CHECK (next_at IS NULL OR (enabled AND version_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS app_job_schedules_due ON app_job_schedules(next_at,project_id) WHERE enabled AND next_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS app_job_runs (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  job_key text NOT NULL,
  version_id uuid NOT NULL REFERENCES versions(id),
  generation integer NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('scheduled','manual')),
  request_key uuid,
  scheduled_at timestamptz,
  requested_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  phase text NOT NULL CHECK (phase IN ('queued','running','succeeded','failed','skipped')),
  attempts integer NOT NULL DEFAULT 0,
  lease uuid,
  lease_until timestamptz,
  result jsonb,
  error text,
  error_code text,
  FOREIGN KEY(project_id,job_key) REFERENCES app_job_schedules(project_id,job_key),
  UNIQUE(project_id,job_key,request_key),
  UNIQUE(project_id,job_key,scheduled_at),
  CHECK ((trigger='scheduled')=(scheduled_at IS NOT NULL)),
  CHECK ((trigger='manual')=(request_key IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS app_job_runs_one_active ON app_job_runs(project_id) WHERE phase IN ('queued','running');
CREATE INDEX IF NOT EXISTS app_job_runs_dispatch ON app_job_runs(requested_at,lease_until) WHERE phase IN ('queued','running');
CREATE INDEX IF NOT EXISTS app_job_runs_history ON app_job_runs(project_id,job_key,requested_at DESC,id DESC);

-- Additive migrations for projects already initialized by earlier Demo builds.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS cancel_requested_at timestamptz;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS failed_phase text;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS retry_of uuid REFERENCES tasks(id);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS example text CHECK (example IN ('budget','temperature'));

CREATE TABLE IF NOT EXISTS preview_sessions (
  id uuid PRIMARY KEY,
  session_digest text NOT NULL REFERENCES sessions(digest) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id),
  version_id uuid NOT NULL REFERENCES versions(id),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS preview_sessions_expiry ON preview_sessions(expires_at);
CREATE INDEX IF NOT EXISTS preview_sessions_owner ON preview_sessions(session_digest);
ALTER TABLE preview_sessions ADD COLUMN IF NOT EXISTS temporary boolean NOT NULL DEFAULT false;
ALTER TABLE preview_sessions ADD COLUMN IF NOT EXISTS temporary_revision integer NOT NULL DEFAULT 0;
ALTER TABLE preview_sessions ADD COLUMN IF NOT EXISTS temporary_rows jsonb NOT NULL DEFAULT '[]';
ALTER TABLE preview_sessions ALTER COLUMN version_id DROP NOT NULL;
ALTER TABLE preview_sessions ADD COLUMN IF NOT EXISTS race_candidate_id uuid REFERENCES race_candidates(id);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='preview_sessions'::regclass AND conname='preview_sessions_target_check') THEN
    ALTER TABLE preview_sessions ADD CONSTRAINT preview_sessions_target_check CHECK (
      (version_id IS NOT NULL AND race_candidate_id IS NULL) OR
      (version_id IS NULL AND race_candidate_id IS NOT NULL AND temporary));
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS preview_mutations (
  preview_id uuid NOT NULL REFERENCES preview_sessions(id) ON DELETE CASCADE,
  key uuid NOT NULL,
  ordinal bigint GENERATED ALWAYS AS IDENTITY,
  digest text NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY(preview_id,key)
);
CREATE INDEX IF NOT EXISTS preview_mutations_recent ON preview_mutations(preview_id,ordinal DESC);

CREATE TABLE IF NOT EXISTS app_file_buckets (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(project_id,name)
);
CREATE TABLE IF NOT EXISTS app_file_entries (
  id uuid PRIMARY KEY,
  bucket_id uuid NOT NULL REFERENCES app_file_buckets(id),
  environment text NOT NULL CHECK (environment IN ('preview','published','temporary')),
  preview_id uuid REFERENCES preview_sessions(id) ON DELETE CASCADE,
  path text NOT NULL,
  parent_path text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('file','folder')),
  size integer NOT NULL DEFAULT 0 CHECK (size BETWEEN 0 AND 104857600),
  sha256 text,
  media_type text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((environment='temporary')=(preview_id IS NOT NULL)),
  CHECK ((kind='file' AND sha256 IS NOT NULL AND media_type IS NOT NULL) OR
    (kind='folder' AND size=0 AND sha256 IS NULL AND media_type IS NULL)),
  UNIQUE NULLS NOT DISTINCT(bucket_id,environment,preview_id,path)
);
CREATE INDEX IF NOT EXISTS app_file_entries_directory ON app_file_entries(bucket_id,environment,preview_id,parent_path,path);
CREATE INDEX IF NOT EXISTS app_file_entries_preview ON app_file_entries(preview_id) WHERE preview_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS app_file_chunks (
  entry_id uuid NOT NULL REFERENCES app_file_entries(id) ON DELETE CASCADE,
  part integer NOT NULL CHECK (part BETWEEN 0 AND 99),
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 1048576),
  PRIMARY KEY(entry_id,part)
);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS error_code text;

CREATE TABLE IF NOT EXISTS project_folders (
  id uuid PRIMARY KEY,
  account_id integer NOT NULL REFERENCES accounts(id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS folder_name_per_account ON project_folders(account_id,lower(name));
ALTER TABLE projects ADD COLUMN IF NOT EXISTS folder_id uuid REFERENCES project_folders(id);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS favorite boolean NOT NULL DEFAULT false;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
CREATE INDEX IF NOT EXISTS projects_account_archive ON projects(account_id,archived_at DESC,id) WHERE archived_at IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS projects_account_visible ON projects(account_id,updated_at DESC,id DESC) WHERE archived_at IS NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS projects_account_published ON projects(account_id,updated_at DESC,id DESC)
  WHERE archived_at IS NULL AND deleted_at IS NULL AND published_version IS NOT NULL;
CREATE INDEX IF NOT EXISTS projects_folder ON projects(folder_id) WHERE folder_id IS NOT NULL;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS workflow text NOT NULL DEFAULT 'build' CHECK (workflow IN ('build','plan','ask','research'));
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS plan jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS plan_attempt integer NOT NULL DEFAULT 1;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS plan_feedback text;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS plan_approved_at timestamptz;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS agent_team jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS active_agent text;
ALTER TABLE task_events ADD COLUMN IF NOT EXISTS agent text;
ALTER TABLE task_events ADD COLUMN IF NOT EXISTS detail text;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS resumed_at timestamptz;
INSERT INTO project_plan_feedback (id,project_id,task_id,body,created_at)
SELECT gen_random_uuid(),t.project_id,t.id,t.plan_feedback,COALESCE(
  (SELECT max(e.created_at) FROM task_events e WHERE e.task_id=t.id AND e.phase IN ('approved','plan_revision')),
  t.resumed_at,t.changed_at)
FROM tasks t WHERE t.plan_feedback IS NOT NULL AND char_length(t.plan_feedback) BETWEEN 1 AND 2400
AND NOT EXISTS (SELECT 1 FROM project_plan_feedback f WHERE f.task_id=t.id);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='tasks'::regclass AND conname='tasks_phase_check'
    AND (position('awaiting_approval' IN pg_get_constraintdef(oid))=0 OR position('repairing' IN pg_get_constraintdef(oid))=0)) THEN
    ALTER TABLE tasks DROP CONSTRAINT tasks_phase_check;
    ALTER TABLE tasks ADD CONSTRAINT tasks_phase_check CHECK (phase IN
      ('accepted','planning','awaiting_approval','generating','building','checking','repairing','saving','succeeded','failed','cancelled'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS agent_plan_calls (
  task_id uuid NOT NULL REFERENCES tasks(id),
  attempt integer NOT NULL,
  model text NOT NULL,
  provider_request_id text,
  state text NOT NULL CHECK (state IN ('started','completed','failed')),
  response_hash text,
  bundle jsonb,
  usage jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(task_id,attempt)
);
CREATE TABLE IF NOT EXISTS agent_repair_calls (
  task_id uuid PRIMARY KEY REFERENCES tasks(id),
  model text NOT NULL,
  provider_request_id text,
  state text NOT NULL CHECK (state IN ('started','completed','failed')),
  response_hash text,
  bundle jsonb,
  usage jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_specialist_calls (
  task_id uuid NOT NULL REFERENCES tasks(id),
  agent text NOT NULL CHECK (agent IN ('mike','alex','emma','bob','david')),
  purpose text NOT NULL CHECK (purpose IN ('answer','consult')),
  model text NOT NULL,
  provider_request_id text,
  state text NOT NULL CHECK (state IN ('started','completed','failed')),
  response_hash text,
  bundle jsonb,
  usage jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(task_id,agent,purpose)
);

CREATE TABLE IF NOT EXISTS agent_schedules (
  id uuid PRIMARY KEY,
  account_id integer NOT NULL REFERENCES accounts(id),
  project_id uuid REFERENCES projects(id),
  name text NOT NULL,
  prompt text NOT NULL,
  workflow text NOT NULL CHECK (workflow IN ('build','plan','ask','research','reminder')),
  cron text,
  time_zone text NOT NULL,
  next_at timestamptz,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE agent_schedules ALTER COLUMN project_id DROP NOT NULL;
CREATE INDEX IF NOT EXISTS agent_schedules_due ON agent_schedules(account_id,next_at) WHERE enabled;
CREATE TABLE IF NOT EXISTS agent_schedule_runs (
  schedule_id uuid NOT NULL REFERENCES agent_schedules(id),
  scheduled_for timestamptz NOT NULL,
  task_id uuid NOT NULL REFERENCES tasks(id),
  PRIMARY KEY(schedule_id,scheduled_for),
  UNIQUE(task_id)
);
CREATE TABLE IF NOT EXISTS agent_reminder_deliveries (
  id uuid PRIMARY KEY,
  schedule_id uuid NOT NULL REFERENCES agent_schedules(id),
  scheduled_for timestamptz NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  delivered_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  UNIQUE(schedule_id,scheduled_for)
);

CREATE TABLE IF NOT EXISTS agent_connectors (
  account_id integer NOT NULL REFERENCES accounts(id),
  connector_id text NOT NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(account_id,connector_id)
);
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS oauth_grant text;
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS oauth_revision uuid;
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS oauth_fingerprint text;
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS oauth_expires_at timestamptz;
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS oauth_refreshable boolean NOT NULL DEFAULT false;
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS oauth_reauthorization boolean NOT NULL DEFAULT false;
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS connection_id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS tool_catalog jsonb NOT NULL DEFAULT '[]';
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS checked_at timestamptz;
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS checked_configuration text;
ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS check_status text
  CHECK (check_status IN ('healthy','unavailable','no_tools','reauthorize'));
CREATE TABLE IF NOT EXISTS agent_connector_attempts (
  account_id integer NOT NULL REFERENCES accounts(id),
  connector_id text NOT NULL,
  session_digest text NOT NULL REFERENCES sessions(digest) ON DELETE CASCADE,
  state_digest text NOT NULL UNIQUE,
  browser_digest text NOT NULL,
  oauth_fingerprint text NOT NULL,
  verifier text NOT NULL,
  expires_at timestamptz NOT NULL,
  claimed boolean NOT NULL DEFAULT false,
  PRIMARY KEY(account_id,connector_id)
);
CREATE INDEX IF NOT EXISTS agent_connector_attempts_session ON agent_connector_attempts(session_digest);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS connector_ids text[] NOT NULL DEFAULT '{}';
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS connector_bindings jsonb NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS agent_tool_events (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks(id),
  connector_id text NOT NULL,
  tool text NOT NULL,
  status text NOT NULL CHECK (status IN ('running','completed','failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS agent_tools_task ON agent_tool_events(task_id,created_at);
CREATE TABLE IF NOT EXISTS agent_connector_actions (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks(id),
  sequence bigint GENERATED ALWAYS AS IDENTITY,
  connector_id text NOT NULL,
  connector_name text NOT NULL,
  tool text NOT NULL,
  destination text NOT NULL,
  connection_id uuid NOT NULL,
  contract_hash text NOT NULL,
  fingerprint text NOT NULL,
  arguments jsonb NOT NULL,
  checkpoint jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','approved','declined','running','completed','unknown','cancelled','expired','rejected')),
  result text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  finished_at timestamptz,
  continued_at timestamptz,
  UNIQUE(task_id,fingerprint)
);
CREATE INDEX IF NOT EXISTS agent_connector_actions_task ON agent_connector_actions(task_id,sequence DESC);
CREATE INDEX IF NOT EXISTS agent_connector_actions_expiry ON agent_connector_actions(expires_at) WHERE status='pending';
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS awaiting_tool_id uuid REFERENCES agent_connector_actions(id);
CREATE TABLE IF NOT EXISTS agent_extra_model_requests (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS task_model_requests (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  candidate_id uuid REFERENCES race_candidates(id) ON DELETE CASCADE,
  lease uuid NOT NULL,
  stage text NOT NULL CHECK (stage IN ('plan','build','repair','answer','research','consult','specialist-answer','race')),
  agent text,
  model text NOT NULL,
  model_profile_id text NOT NULL,
  state text NOT NULL DEFAULT 'started' CHECK (state IN ('started','completed','failed','unknown','cancelled')),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  http_status integer,
  result_kind text CHECK (result_kind IN ('answer','tool_calls')),
  provider_reference_hash text,
  response_hash text,
  error_code text,
  input_tokens integer,
  output_tokens integer
);
CREATE INDEX IF NOT EXISTS task_model_requests_history ON task_model_requests(task_id,started_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS task_model_requests_running ON task_model_requests(task_id) WHERE state='started';
CREATE TABLE IF NOT EXISTS model_reservations (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('task','connection-check')),
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reserved_tokens bigint NOT NULL CHECK (reserved_tokens>0),
  reserved_cost_micros bigint CHECK (reserved_cost_micros>=0),
  input_rate bigint CHECK (input_rate>=0),
  output_rate bigint CHECK (output_rate>=0),
  settled_tokens bigint CHECK (settled_tokens>=0),
  settled_cost_micros bigint CHECK (settled_cost_micros>=0),
  settled_at timestamptz
);
CREATE INDEX IF NOT EXISTS model_reservations_hourly ON model_reservations(reserved_at);
CREATE INDEX IF NOT EXISTS model_calls_created_at ON model_calls(created_at);
CREATE INDEX IF NOT EXISTS agent_plan_calls_created_at ON agent_plan_calls(created_at);
CREATE INDEX IF NOT EXISTS agent_repair_calls_created_at ON agent_repair_calls(created_at);
CREATE INDEX IF NOT EXISTS agent_specialist_calls_created_at ON agent_specialist_calls(created_at);
CREATE INDEX IF NOT EXISTS agent_extra_requests_created_at ON agent_extra_model_requests(created_at);

CREATE TABLE IF NOT EXISTS agent_resources (
  id uuid PRIMARY KEY,
  account_id integer NOT NULL REFERENCES accounts(id),
  name text NOT NULL,
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE agent_resources ADD COLUMN IF NOT EXISTS media_type text;
ALTER TABLE agent_resources ADD COLUMN IF NOT EXISTS attachment_size integer;
ALTER TABLE agent_resources ADD COLUMN IF NOT EXISTS image_bytes bytea;
ALTER TABLE agent_resources ADD COLUMN IF NOT EXISTS video_bytes bytea;
ALTER TABLE agent_resources ADD COLUMN IF NOT EXISTS upload_digest text;
ALTER TABLE agent_resources ADD COLUMN IF NOT EXISTS import_info jsonb;
ALTER TABLE agent_resources ADD COLUMN IF NOT EXISTS original_bytes bytea;
CREATE UNIQUE INDEX IF NOT EXISTS agent_resources_upload ON agent_resources(account_id,upload_digest) WHERE upload_digest IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_resources_account ON agent_resources(account_id,created_at DESC,id);

CREATE TABLE IF NOT EXISTS media_remakes (
  id uuid PRIMARY KEY,
  account_id integer NOT NULL REFERENCES accounts(id),
  project_id uuid NOT NULL REFERENCES projects(id),
  base_version uuid NOT NULL REFERENCES versions(id),
  path text NOT NULL,
  selector text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('image','video')),
  instruction text NOT NULL CHECK (char_length(instruction)<=1200),
  source_name text NOT NULL,
  source_bytes bytea CHECK (octet_length(source_bytes)<=20971520),
  fingerprint text NOT NULL,
  request_key uuid NOT NULL,
  provider text NOT NULL,
  recipe text NOT NULL,
  phase text NOT NULL DEFAULT 'queued' CHECK (phase IN ('queued','submitted','generating','succeeded','failed','cancelled')),
  resource_id uuid REFERENCES agent_resources(id),
  retry_of uuid REFERENCES media_remakes(id),
  error_code text,
  submitted_at timestamptz,
  cancel_requested_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  changed_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL DEFAULT now(),
  lease uuid,
  lease_until timestamptz,
  UNIQUE(account_id,request_key)
);
CREATE INDEX IF NOT EXISTS media_remakes_due ON media_remakes(due_at,id) WHERE phase IN ('queued','submitted','generating');
CREATE INDEX IF NOT EXISTS media_remakes_project_recent ON media_remakes(project_id,base_version,path,selector,created_at DESC,id);
CREATE INDEX IF NOT EXISTS media_remakes_account_recent ON media_remakes(account_id,created_at DESC);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS resource_context jsonb NOT NULL DEFAULT '[]';
ALTER TABLE agent_schedules ADD COLUMN IF NOT EXISTS connector_ids text[] NOT NULL DEFAULT '{}';
ALTER TABLE agent_schedules ADD COLUMN IF NOT EXISTS connector_bindings jsonb NOT NULL DEFAULT '{}';
ALTER TABLE agent_schedules ADD COLUMN IF NOT EXISTS resource_context jsonb NOT NULL DEFAULT '[]';
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS source_patch jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS data_tables_patch jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS visual_patch jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS visual_assets jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS theme_selection jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS diagnostic jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS repair_context jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS model_profile jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS research_report jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS research_resource_id uuid REFERENCES agent_resources(id);
ALTER TABLE agent_followups ADD COLUMN IF NOT EXISTS model_profile jsonb;
ALTER TABLE agent_schedules ADD COLUMN IF NOT EXISTS model_profile jsonb;
ALTER TABLE agent_followups ADD COLUMN IF NOT EXISTS agent_team jsonb;
ALTER TABLE agent_followups ADD COLUMN IF NOT EXISTS connector_bindings jsonb NOT NULL DEFAULT '{}';
ALTER TABLE agent_schedules ADD COLUMN IF NOT EXISTS agent_team jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS answer text;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS answer_preview jsonb;
ALTER TABLE versions ADD COLUMN IF NOT EXISTS thumbnail bytea;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='tasks'::regclass AND conname='tasks_workflow_check'
    AND position('research' IN pg_get_constraintdef(oid))=0) THEN
    ALTER TABLE tasks DROP CONSTRAINT tasks_workflow_check;
    ALTER TABLE tasks ADD CONSTRAINT tasks_workflow_check CHECK (workflow IN ('build','plan','ask','research'));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='agent_schedules'::regclass AND conname='agent_schedules_workflow_check'
    AND position('reminder' IN pg_get_constraintdef(oid))=0) THEN
    ALTER TABLE agent_schedules DROP CONSTRAINT agent_schedules_workflow_check;
    ALTER TABLE agent_schedules ADD CONSTRAINT agent_schedules_workflow_check CHECK (workflow IN ('build','plan','ask','research','reminder'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='agent_schedules'::regclass AND conname='agent_schedules_target_check') THEN
    ALTER TABLE agent_schedules ADD CONSTRAINT agent_schedules_target_check CHECK
      ((workflow='reminder' AND project_id IS NULL) OR (workflow<>'reminder' AND project_id IS NOT NULL));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='agent_followups'::regclass AND conname='agent_followups_workflow_check'
    AND position('research' IN pg_get_constraintdef(oid))=0) THEN
    ALTER TABLE agent_followups DROP CONSTRAINT agent_followups_workflow_check;
    ALTER TABLE agent_followups ADD CONSTRAINT agent_followups_workflow_check CHECK (workflow IN ('build','plan','ask','research'));
  END IF;
END $$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='tasks'::regclass AND conname='tasks_kind_check'
    AND position('race-apply' IN pg_get_constraintdef(oid))=0) THEN
    ALTER TABLE tasks DROP CONSTRAINT tasks_kind_check;
    ALTER TABLE tasks ADD CONSTRAINT tasks_kind_check CHECK (kind IN ('build','edit','restore','remix','import','publish','rollback','unpublish','race','race-apply'));
  END IF;
END $$;
