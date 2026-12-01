-- Reference plane schema (Postgres). Single owner; cell id == cluster id.
create table if not exists plane_cells (
  cell_id text primary key,
  cluster_id text not null unique,
  revision bigint not null default 0 check (revision >= 0),
  capabilities jsonb
);

-- Per-cell pull credentials. The plaintext token is returned exactly once by
-- POST /api/v1/cells/:cellId/token; only the sha256 lives here, so a database
-- read cannot mint a credential and one leaked token cannot reach another
-- cell's data (render-inputs carries every worker secret of its cell).
create table if not exists plane_cell_tokens (
  cell_id text primary key references plane_cells(cell_id) on delete cascade,
  token_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists plane_teams (
  team_id text primary key,
  name text not null,
  plan text not null default 'Free',
  created_at timestamptz not null default now()
);

create table if not exists plane_team_quotas (
  team_id text primary key references plane_teams(team_id) on delete cascade,
  requests_month bigint not null default 100000000 check (requests_month >= 0),
  cpu_ms_month bigint not null default 3600000000 check (cpu_ms_month >= 0),
  workers_max integer not null default 100 check (workers_max >= 0)
);

create table if not exists plane_hyperdrives (
  hyperdrive_id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  origin text not null,
  caching boolean not null default true,
  credential_user text,
  credential_password text,
  credential_version bigint not null default 1,
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, name)
);

alter table plane_hyperdrives add column if not exists credential_user text;
alter table plane_hyperdrives add column if not exists credential_password text;
alter table plane_hyperdrives add column if not exists credential_version bigint not null default 1;

create table if not exists plane_pg_tenants (
  pg_id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  endpoint text not null,
  tenant_slug text not null,
  read_only boolean not null default false,
  credential_token text,
  credential_version bigint not null default 1,
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, name)
);

alter table plane_pg_tenants add column if not exists read_only boolean not null default false;
alter table plane_pg_tenants add column if not exists credential_token text;
alter table plane_pg_tenants add column if not exists credential_version bigint not null default 1;

create table if not exists plane_workers (
  id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  runtime text not null default 'VRT',
  status text not null default 'ACTIVE',
  active_version_id text,
  entrypoint text not null default 'src/index.ts',
  compatibility_date text not null default '2025-01-01',
  status_reason text,
  unique (team_id, cluster_id, name)
);

alter table plane_workers alter column compatibility_date set default '2025-01-01';

create table if not exists plane_versions (
  version_id text primary key,
  worker_id text not null references plane_workers(id) on delete cascade,
  bundle_sha256 text not null,
  bindings_fingerprint text not null,
  status text not null default 'UPLOADED'
    check (status in ('UPLOADED','ACTIVE','SUPERSEDED','FAILED')),
  status_reason text,
  row jsonb not null,
  created_at timestamptz not null default now(),
  unique (worker_id, bundle_sha256, bindings_fingerprint)
);

create table if not exists plane_publications (
  id uuid primary key default gen_random_uuid(),
  cell_id text not null,
  revision bigint not null,
  envelope jsonb not null,
  payload_digest text not null,
  envelope_digest text not null,
  cause text not null,
  worker_id text,
  version_id text,
  published_by_id text,
  published_by_source text not null default 'USER',
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  ack_status text not null default 'PENDING'
    check (ack_status in ('PENDING','ACKED','SUPERSEDED','EXPIRED','APPLIED','REJECTED','PARTIAL')),
  acked_at timestamptz,
  ack_revision bigint,
  ack_envelope_digest text,
  ack_reason text,
  ack_tenant_failures jsonb,
  unique (cell_id, revision)
);
create index if not exists plane_publications_cell_rev on plane_publications (cell_id, revision desc);

create table if not exists plane_vars (
  worker_id text not null references plane_workers(id) on delete cascade,
  key text not null,
  value text not null,
  primary key (worker_id, key)
);

create table if not exists plane_secrets (
  worker_id text not null references plane_workers(id) on delete cascade,
  key text not null,
  value text not null,
  primary key (worker_id, key)
);

create table if not exists plane_hostnames (
  id text primary key,
  hostname text not null,
  worker_id text not null references plane_workers(id) on delete cascade,
  status text not null default 'VERIFIED',
  kind text not null default 'CUSTOM',
  unique (hostname, worker_id)
);

create table if not exists plane_asset_objects (
  team_id text not null,
  digest text not null,
  bytes bigint not null check (bytes >= 0),
  created_at timestamptz not null default now(),
  primary key (team_id, digest)
);

create table if not exists plane_asset_manifests (
  team_id text not null,
  digest text not null,
  total_bytes bigint not null default 0,
  objects jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  primary key (team_id, digest)
);

create table if not exists plane_bundle_objects (
  digest text primary key,
  bytes bigint not null,
  created_at timestamptz not null default now(),
  last_referenced_at timestamptz not null default now()
);

create table if not exists plane_vectorize_indexes (
  index_id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  dimensions integer not null check (dimensions between 1 and 1536),
  metric text not null check (metric in ('cosine','euclidean','dot-product')),
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, name)
);

create table if not exists plane_secrets_store (
  team_id text not null,
  store_id text not null,
  secret_name text not null,
  value text not null,
  updated_at timestamptz not null default now(),
  primary key (team_id, store_id, secret_name)
);

create table if not exists plane_flagship_apps (
  team_id text not null,
  app_id text not null,
  config text not null,
  updated_at timestamptz not null default now(),
  primary key (team_id, app_id)
);

create table if not exists plane_cell_ops (
  id text primary key,
  seq bigserial unique,
  cell_id text not null,
  worker_id text,
  resource_key text not null default '',
  kind text not null,
  payload jsonb not null,
  status text not null default 'PENDING',
  result jsonb,
  error text,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists plane_cell_ops_status_created on plane_cell_ops (status, created_at);

create table if not exists plane_d1_databases (
  database_id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, name)
);
-- D1 failover: live writer state hydrated into the signed desired binding.
alter table plane_d1_databases
  add column if not exists writer_epoch integer not null default 1;
alter table plane_d1_databases
  add column if not exists writer_addr text;
alter table plane_d1_databases
  add column if not exists writer_lsn bigint;
alter table plane_d1_databases
  add column if not exists writer_updated_at timestamptz;

-- Latest cell-reported DO alarm index snapshot (console visibility).
create table if not exists plane_cell_alarm_snapshots (
  cell_id text primary key,
  updated_at timestamptz not null default now(),
  payload jsonb not null
);

create table if not exists plane_r2_buckets (
  bucket_name text primary key,
  bucket_id text not null unique,
  team_id text not null,
  cluster_id text not null,
  created_at timestamptz not null default now()
);

create table if not exists plane_kv_namespaces (
  namespace_id text primary key,
  physical_id text not null unique,
  team_id text not null,
  cluster_id text not null,
  title text not null,
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, title)
);

create table if not exists plane_queues (
  queue_id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  delivery_delay_seconds integer check (delivery_delay_seconds between 0 and 86400),
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, name)
);

create table if not exists plane_k2_streams (
  stream_id text primary key,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  created_at timestamptz not null default now(),
  unique (team_id, cluster_id, name)
);

create table if not exists plane_do_classes (
  worker_id text not null references plane_workers(id) on delete cascade,
  class_name text not null,
  unique_key text not null,
  enable_sql boolean not null default true,
  transfer_from_worker_id text,
  created_at timestamptz not null default now(),
  primary key (worker_id, class_name)
);
create unique index if not exists plane_do_classes_unique_key
  on plane_do_classes (unique_key);

create table if not exists plane_do_tombstones (
  id text primary key,
  cell_id text not null,
  tenant_id text not null,
  worker_id text,
  class_key text,
  revision bigint not null,
  created_by_id text not null,
  created_at timestamptz not null default now()
);
create index if not exists plane_do_tombstones_cell_created
  on plane_do_tombstones (cell_id, created_at);

create table if not exists plane_workflows (
  workflow_id text primary key,
  worker_id text not null references plane_workers(id) on delete cascade,
  team_id text not null,
  cluster_id text not null,
  name text not null,
  class_name text not null,
  binding text,
  unique_key text,
  limits_steps integer,
  service_worker_id text,
  success_retention_ms bigint,
  error_retention_ms bigint,
  concurrency_limit integer,
  created_at timestamptz not null default now(),
  unique (worker_id, name)
);
-- Upgrade rows created before workflow declarations were wired. Nullable
-- columns keep old rows readable; cellView ignores incomplete declarations.
alter table plane_workflows add column if not exists binding text;
alter table plane_workflows add column if not exists unique_key text;
alter table plane_workflows add column if not exists limits_steps integer;
alter table plane_workflows add column if not exists service_worker_id text;
alter table plane_workflows add column if not exists success_retention_ms bigint;
alter table plane_workflows add column if not exists error_retention_ms bigint;
alter table plane_workflows add column if not exists concurrency_limit integer;
create unique index if not exists plane_workflows_worker_binding
  on plane_workflows (worker_id, binding) where binding is not null;
create unique index if not exists plane_workflows_target_name
  on plane_workflows (coalesce(service_worker_id, worker_id), name);

create table if not exists plane_logs (
  id bigserial primary key,
  cell_id text not null,
  pod_id text,
  boot_id text not null default '',
  worker_id text not null,
  seq bigint not null,
  ts_ms bigint not null,
  level text not null default 'info',
  kind text not null default '',
  message text not null default '',
  outcome text,
  status integer,
  code text,
  truncated boolean not null default false,
  created_at timestamptz not null default now(),
  unique (cell_id, worker_id, boot_id, seq)
);
create index if not exists plane_logs_cell_ts on plane_logs (cell_id, ts_ms desc);
create index if not exists plane_logs_created on plane_logs (created_at);

create table if not exists plane_d1_ops (
  id text primary key,
  seq bigserial unique,
  cell_id text not null,
  database_id text not null,
  kind text not null,
  payload jsonb not null,
  status text not null default 'PENDING',
  result jsonb,
  error text,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists plane_d1_ops_status_created on plane_d1_ops (status, created_at);

create table if not exists plane_d1_migrations (
  id text primary key,
  cell_id text not null,
  database_id text not null references plane_d1_databases(database_id) on delete cascade,
  name text not null,
  op_id text,
  applied_at timestamptz not null default now(),
  unique (database_id, name)
);
create index if not exists plane_d1_migrations_database_applied
  on plane_d1_migrations (database_id, applied_at);

-- Upgrade backfill: planes that executed migrations before the ledger existed
-- already have terminal MIGRATIONS_APPLY ops. Import their reported applied
-- names once so a post-upgrade retry does not re-run committed schema changes.
insert into plane_d1_migrations (id, cell_id, database_id, name, op_id)
select 'backfill:' || md5(o.id || ':' || n.name), o.cell_id, o.database_id, n.name, o.id
from plane_d1_ops o
cross join lateral jsonb_array_elements_text(
  case when jsonb_typeof(o.result->'applied')='array'
    then o.result->'applied' else '[]'::jsonb end
) as n(name)
where o.kind='MIGRATIONS_APPLY' and o.status in ('DONE','FAILED')
on conflict (database_id, name) do nothing;

create table if not exists plane_cell_metrics (
  id bigserial primary key,
  cell_id text not null,
  sampled_at timestamptz not null,
  window_ms bigint not null default 0,
  payload jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists plane_cell_metrics_cell_sampled on plane_cell_metrics (cell_id, sampled_at desc);
-- A retried push must not double-count a window: (cell, sampledAt) is the
-- report's identity (the runtime ticks far slower than 1 ms).
create unique index if not exists plane_cell_metrics_cell_sampled_unique
  on plane_cell_metrics (cell_id, sampled_at);
create index if not exists plane_cell_metrics_created on plane_cell_metrics (created_at);

-- M-add: cell meter batches (per-worker usage windows). Dedupe on the
-- sender's identity tuple: retried pushes after uncertain outcomes must not
-- double-count a window.
create table if not exists plane_meter_batches (
  id bigserial primary key,
  cell_id text not null,
  pod_id text not null,
  boot_id text not null,
  seq bigint not null,
  window_start timestamptz not null,
  window_end timestamptz not null,
  payload jsonb not null,
  created_at timestamptz not null default now()
);
create unique index if not exists plane_meter_batches_dedupe
  on plane_meter_batches (cell_id, pod_id, boot_id, seq);
create index if not exists plane_meter_batches_cell_created on plane_meter_batches (cell_id, created_at desc);

create table if not exists plane_cell_resources (
  cell_id text primary key,
  sampled_at timestamptz not null,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);
