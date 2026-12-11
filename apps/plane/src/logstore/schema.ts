export const SCHEMA_VERSION = 1

export const PRAGMAS = [
  'pragma auto_vacuum = INCREMENTAL',
  'pragma journal_mode = WAL',
  'pragma synchronous = NORMAL',
  'pragma busy_timeout = 5000',
]

/** One SQLite database per UTC day. `trigger` is quoted because it is a SQL
 * keyword; every query builder in this module uses the same quoted spelling. */
export const SCHEMA = `
create table if not exists logs (
  id integer primary key,
  cell_id text not null,
  worker_id text not null,
  team_id text not null,
  boot_id text not null,
  seq integer not null,
  ts_ms integer not null,
  level text not null,
  kind text not null,
  message text not null,
  outcome text,
  status integer,
  code text,
  truncated integer not null,
  invocation_id text,
  "trigger" text,
  method text,
  url text,
  cpu_ms real,
  wall_ms real,
  script_version text,
  client_ip text,
  country text,
  asn integer,
  meta text,
  fields text,
  unique (cell_id, worker_id, boot_id, seq)
);
create index if not exists logs_worker_ts on logs (team_id, worker_id, ts_ms desc);
create index if not exists logs_team_ts on logs (team_id, ts_ms desc);
create index if not exists logs_invocation on logs (invocation_id);
create table if not exists meta (key text primary key, value text);
insert or ignore into meta (key, value) values ('schema_version', '${SCHEMA_VERSION}');
`
