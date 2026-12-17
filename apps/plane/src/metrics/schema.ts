export const SCHEMA_VERSION = 1

/** Pragmas that must run before any table exists: `auto_vacuum` only takes
 * effect on an empty database. */
export const PRAGMAS = [
  'pragma auto_vacuum = INCREMENTAL',
  'pragma journal_mode = WAL',
  'pragma synchronous = NORMAL',
  'pragma busy_timeout = 5000',
]

const rolled = (table: string) => `
create table if not exists ${table} (
  series_id integer,
  ts integer,
  avg real, min real, max real, last real, sum real, count integer,
  primary key (series_id, ts)
) without rowid;
create index if not exists ${table}_ts on ${table}(ts);`

/** Identical in every bucket db. Rollup tables are keyed by (series, window
 * start) so the rollup job can `insert or replace` a window idempotently. */
export const SCHEMA = `
create table if not exists series (
  id integer primary key,
  metric text not null,
  kind text not null check (kind in ('gauge','counter')),
  labels text not null,
  last_seen_ms integer not null,
  unique (metric, labels)
);
create table if not exists samples_raw (
  series_id integer,
  ts integer,
  value real,
  primary key (series_id, ts)
) without rowid;
create index if not exists samples_raw_ts on samples_raw(ts);
${rolled('samples_5m')}
${rolled('samples_1h')}
create table if not exists meta (key text primary key, value text);
create table if not exists ingested (key text primary key, ts integer);
insert or ignore into meta (key, value) values ('schema_version', '${SCHEMA_VERSION}');
`
