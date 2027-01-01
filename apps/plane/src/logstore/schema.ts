import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export const SCHEMA_VERSION = 2

export const PRAGMAS = [
  'pragma busy_timeout = 5000',
  'pragma auto_vacuum = INCREMENTAL',
  'pragma journal_mode = WAL',
  'pragma synchronous = NORMAL',
]

/** One SQLite database per UTC day. `trigger` is quoted because it is a SQL
 * keyword; every query builder in this module uses the same quoted spelling. */
export const SCHEMA = `
create table if not exists logs (
  id integer primary key,
  export_order_id integer,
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
-- Ingestion-order sidecar used by batched export. Event time partitions the
-- files, but completeness inside one file must follow insertion order: a row
-- can arrive late with an older event timestamp. AUTOINCREMENT is deliberate
-- — rowids must never be reused after worker/team deletion or the export
-- watermark could skip a later insert. logs.export_order_id ties a live
-- row to its insertion generation, so a stale sidecar entry cannot rejoin a
-- row whose SQLite rowid was reused after deletion.
create table if not exists log_export_order (
  id integer primary key autoincrement,
  log_id integer not null unique
);
create table if not exists meta (key text primary key, value text);
`

function metaValue(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('select value from meta where key = ?').get(key) as
    { value: string } | undefined
  return row?.value ?? null
}

/** Apply the small versioned SQLite migrations for one day database. The
 * schema itself is idempotent, but existing version-1 files need their
 * historical rows copied into the ingestion-order sidecar exactly once.
 * `begin immediate` serializes the reader and writer threads when both open
 * an old day file after upgrade; the loser simply observes version 2.
 *
 * Every file also carries a random export generation. SQLite sequences reset
 * when retention or byte-cap maintenance deletes a day file and a later write
 * recreates it; the generation lets the plane-side watermark treat that file
 * as a new ingestion-order namespace instead of skipping rows behind the old
 * file's high-watermark. */
export function migrateLogDb(db: DatabaseSync): void {
  db.exec(SCHEMA)
  const initialVersion = Number(metaValue(db, 'schema_version') ?? 0)
  if (initialVersion >= SCHEMA_VERSION && metaValue(db, 'export_generation') !== null) return
  db.exec('begin immediate')
  try {
    const inside = Number(metaValue(db, 'schema_version') ?? 0)
    if (inside < SCHEMA_VERSION) {
      const hasOrderColumn = db
        .prepare("select 1 from pragma_table_info('logs') where name = 'export_order_id'")
        .get()
      if (!hasOrderColumn) db.exec('alter table logs add column export_order_id integer')
      db.exec(`
        insert into log_export_order (log_id)
        select id from logs where export_order_id is null order by id;
        update logs
           set export_order_id = (
             select export_order.id from log_export_order export_order
              where export_order.log_id = logs.id
              order by export_order.id desc limit 1
           )
         where export_order_id is null;
        insert into meta (key, value) values ('schema_version', '${SCHEMA_VERSION}')
        on conflict(key) do update set value=excluded.value;
      `)
    }
    if (metaValue(db, 'export_generation') === null) {
      db.prepare('insert into meta (key, value) values (?, ?)').run(
        'export_generation',
        randomUUID()
      )
    }
    db.exec('commit')
  } catch (error) {
    db.exec('rollback')
    throw error
  }
}

export function logExportGeneration(db: DatabaseSync): string {
  const generation = metaValue(db, 'export_generation')
  if (!generation) throw new Error('log database migration did not establish an export generation')
  return generation
}
