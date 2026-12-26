import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { applySchema } from './applySchema.js'
import { backfillPublicationAssets } from './publicationAssetBackfill.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip

maybe('applySchema', () => {
  let pool: Pool

  beforeAll(() => {
    pool = new Pool({ connectionString: url })
  })
  afterAll(async () => {
    await pool.end()
  })

  it('serializes concurrent boots and leaves the schema usable', async () => {
    await Promise.all([applySchema(pool), applySchema(pool), applySchema(pool)])
    const { rows } = await pool.query('select count(*)::int as n from plane_cells')
    expect(rows[0]?.n).toBeGreaterThanOrEqual(0)

    const columns = await pool.query(
      `select column_name
         from information_schema.columns
        where table_name='plane_git_deployments'
          and column_name in ('lease_expires_at','heartbeat_at','cancel_requested_at')`
    )
    expect(columns.rows.map((row) => row.column_name).sort()).toEqual([
      'cancel_requested_at',
      'heartbeat_at',
      'lease_expires_at',
    ])
    const leaseIndex = await pool.query(
      `select 1
         from pg_indexes
        where tablename='plane_git_deployments'
          and indexname='plane_git_deployments_lease_expiry'`
    )
    expect(leaseIndex.rowCount).toBe(1)
    const tlsSweepIndex = await pool.query(
      `select indexdef
         from pg_indexes
        where tablename='plane_hostnames'
          and indexname='plane_hostnames_tls_sweep'`
    )
    expect(tlsSweepIndex.rowCount).toBe(1)
    expect(tlsSweepIndex.rows[0]?.indexdef).toContain('tls_checked_at')
    expect(tlsSweepIndex.rows[0]?.indexdef).toContain('NULLS FIRST')
    expect(tlsSweepIndex.rows[0]?.indexdef).toContain(`kind = 'CUSTOM'::text`)
    expect(tlsSweepIndex.rows[0]?.indexdef).toContain(`status = 'VERIFIED'::text`)
    expect(tlsSweepIndex.rows[0]?.indexdef).toContain('route_enabled')
    const publicationIndexes = await pool.query(
      `select indexname from pg_indexes
        where tablename='plane_publications'
          and indexname in ('plane_publications_cell_rev','plane_publications_expires_pending','plane_publications_assets_unindexed')
        order by indexname`
    )
    expect(publicationIndexes.rows.map((row) => row.indexname)).toEqual([
      'plane_publications_assets_unindexed',
      'plane_publications_cell_rev',
      'plane_publications_expires_pending',
    ])
  })

  it('backfills the commit status delivery deadline on upgrade', async () => {
    await applySchema(pool)
    const statusId = `cs${randomBytes(12).toString('hex')}`
    const retriedStatusId = `cs${randomBytes(12).toString('hex')}`
    await pool.query('alter table plane_git_commit_statuses drop column pending_since')
    let upgraded = false
    try {
      for (const row of [
        {
          statusId,
          attempts: 0,
          createdAt: '2025-01-02T03:04:05.000Z',
          updatedAt: '2025-01-03T03:04:05.000Z',
        },
        {
          statusId: retriedStatusId,
          attempts: 1,
          createdAt: '2025-01-02T03:04:05.000Z',
          updatedAt: '2025-01-04T03:04:05.000Z',
        },
      ]) {
        await pool.query(
          `insert into plane_git_commit_statuses
             (status_id, external_id, provider, repo_owner, repo_name, commit_sha, context,
              state, description, payload_digest, attempts, created_at, updated_at)
           values ($1,$2,'github','acme','site',$3,'openflare/git-deploy','pending',
                   'deployment queued',$4,$5,$6,$7)`,
          [
            row.statusId,
            randomBytes(32).toString('hex'),
            randomBytes(20).toString('hex'),
            randomBytes(32).toString('hex'),
            row.attempts,
            new Date(row.createdAt),
            new Date(row.updatedAt),
          ]
        )
      }

      await applySchema(pool)
      upgraded = true
      const { rows } = await pool.query(
        `select status_id, created_at, updated_at, pending_since
           from plane_git_commit_statuses where status_id = any($1::text[])`,
        [[statusId, retriedStatusId]]
      )
      expect(rows).toHaveLength(2)
      const byId = new Map(rows.map((row) => [row.status_id, row]))
      expect(byId.get(statusId).pending_since.toISOString()).toBe(
        byId.get(statusId).updated_at.toISOString()
      )
      expect(byId.get(retriedStatusId).pending_since.toISOString()).toBe(
        byId.get(retriedStatusId).created_at.toISOString()
      )
      const column = await pool.query(
        `select is_nullable, column_default
           from information_schema.columns
          where table_name='plane_git_commit_statuses' and column_name='pending_since'`
      )
      expect(column.rows[0]).toMatchObject({ is_nullable: 'NO', column_default: 'now()' })
    } finally {
      await pool.query('delete from plane_git_commit_statuses where status_id = any($1::text[])', [
        [statusId, retriedStatusId],
      ])
      if (!upgraded) await applySchema(pool).catch(() => undefined)
    }
  })

  it('backfills commit order on an existing plane event log', async () => {
    const suffix = Math.random().toString(16).slice(2, 10)
    const schema = `plane_events_upgrade_${suffix}`
    await pool.query(`create schema ${schema}`)
    const upgradePool = new Pool({
      connectionString: url,
      options: `-c search_path=${schema},public`,
    })
    try {
      await upgradePool.query(`
        create table plane_events (
          seq bigserial primary key,
          kind text not null,
          resource_kind text not null,
          resource_id text not null,
          team_id text,
          payload jsonb not null default '{}'::jsonb,
          created_at timestamptz not null default now()
        );
        create table plane_event_retention (
          id boolean primary key default true check (id),
          floor_seq bigint not null default 1 check (floor_seq >= 1),
          updated_at timestamptz not null default now()
        );
        insert into plane_event_retention (id, floor_seq) values (true, 5);
        insert into plane_events (kind, resource_kind, resource_id)
        values ('legacy.event', 'test', 'one'), ('legacy.event', 'test', 'two');
      `)
      await applySchema(upgradePool)
      const migrated = await upgradePool.query(
        `select resource_id, commit_seq from plane_events order by commit_seq`
      )
      expect(migrated.rows).toEqual([
        { resource_id: 'one', commit_seq: '1' },
        { resource_id: 'two', commit_seq: '2' },
      ])
      const indexes = await upgradePool.query<{ indexname: string }>(
        `select indexname from pg_indexes where schemaname=$1 and tablename='plane_events'`,
        [schema]
      )
      const indexNames = indexes.rows.map((row) => row.indexname)
      expect(indexNames).toEqual(
        expect.arrayContaining([
          'plane_events_commit_seq_key',
          'plane_events_kind_commit_seq',
          'plane_events_team_commit_seq',
        ])
      )
      expect(indexNames).not.toContain('plane_events_kind_seq')
      expect(indexNames).not.toContain('plane_events_team_seq')
      await upgradePool.query(
        `insert into plane_events (kind, resource_kind, resource_id)
         values ('legacy.event', 'test', 'three')`
      )
      const next = await upgradePool.query(
        `select commit_seq from plane_events where resource_id = 'three'`
      )
      expect(next.rows[0]?.commit_seq).toBe('5')
    } finally {
      await upgradePool.end().catch(() => undefined)
      await pool.query(`drop schema if exists ${schema} cascade`)
    }
  })

  it('backfills Durable Object failover loss generations on upgrade', async () => {
    const suffix = Math.random().toString(16).slice(2, 10)
    const schema = `do_loss_upgrade_${suffix}`
    await pool.query(`create schema ${schema}`)
    const upgradePool = new Pool({
      connectionString: url,
      options: `-c search_path=${schema},public`,
    })
    try {
      await upgradePool.query(`
        create table plane_cells (
          cell_id text primary key,
          cluster_id text not null unique,
          revision bigint not null default 0 check (revision >= 0),
          capabilities jsonb,
          created_at timestamptz not null default now(),
          status text not null default 'ACTIVE',
          lost_reason text,
          lost_declared_by text,
          lost_declared_at timestamptz
        );
        create table plane_do_failovers (
          failover_id text primary key,
          worker_id text not null,
          team_id text not null,
          worker_name text not null,
          source_cell_id text not null,
          target_cell_id text not null,
          state text not null default 'MOVING'
            check (state in ('MOVING','FENCING','DONE','FAILED')),
          reason text,
          failed_class text,
          move_id text,
          idempotency_key text,
          actor_kind text,
          actor_id text,
          submitter_kind text,
          submitter_id text,
          submitter_label text,
          created_at timestamptz not null default now(),
          updated_at timestamptz not null default now(),
          finished_at timestamptz
        );
        insert into plane_cells (cell_id, cluster_id, status, lost_declared_at)
        values ('src', 'src', 'LOST', '2026-01-01T00:00:00Z');
        insert into plane_do_failovers
          (failover_id, worker_id, team_id, worker_name, source_cell_id, target_cell_id, created_at)
        values
          ('dof_after', 'team:after', 'team', 'after', 'src', 'tgt', '2026-01-02T00:00:00Z'),
          ('dof_before', 'team:before', 'team', 'before', 'src', 'tgt', '2025-12-31T00:00:00Z');
      `)

      await applySchema(upgradePool)

      const cell = await upgradePool.query(
        'select lost_generation from plane_cells where cell_id=$1',
        ['src']
      )
      expect(cell.rows[0]?.lost_generation).toBe('0')
      const rows = await upgradePool.query(
        `select failover_id, source_lost_generation from plane_do_failovers order by failover_id`
      )
      expect(rows.rows).toEqual([
        { failover_id: 'dof_after', source_lost_generation: '0' },
        { failover_id: 'dof_before', source_lost_generation: null },
      ])
      const column = await upgradePool.query(
        `select is_nullable, column_default from information_schema.columns
          where table_schema=$1 and table_name='plane_cells' and column_name='lost_generation'`,
        [schema]
      )
      expect(column.rows[0]).toMatchObject({ is_nullable: 'NO', column_default: '0' })
    } finally {
      await upgradePool.end().catch(() => undefined)
      await pool.query(`drop schema if exists ${schema} cascade`)
    }
  })

  it('increments worker placement generation on any cell update without allowing a decrease', async () => {
    await applySchema(pool)
    const suffix = Math.random().toString(16).slice(2, 10)
    const workerId = `placement-generation-${suffix}`
    const generationOf = async () => {
      const { rows } = await pool.query(
        'select placement_generation from plane_workers where id=$1',
        [workerId]
      )
      return Number(rows[0]?.placement_generation)
    }
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name)
       values ($1,$2,$3,$4)`,
      [workerId, `pgen-team-${suffix}`, `pgen-a-${suffix}`, 'pgen']
    )
    try {
      expect(await generationOf()).toBe(0)
      await pool.query('update plane_workers set cluster_id=$2 where id=$1', [
        workerId,
        `pgen-b-${suffix}`,
      ])
      expect(await generationOf()).toBe(1)

      // A generation that was already emitted must never regress, even before
      // the next cell change; the trigger restores the high-water mark.
      await pool.query('update plane_workers set placement_generation=0 where id=$1', [workerId])
      expect(await generationOf()).toBe(1)

      // The trigger is also the backstop for a future writer that changes the
      // cell while forgetting the generation, and it repairs a decrease there.
      await pool.query(
        'update plane_workers set cluster_id=$2, placement_generation=0 where id=$1',
        [workerId, `pgen-c-${suffix}`]
      )
      expect(await generationOf()).toBe(2)

      await pool.query('update plane_workers set cluster_id=cluster_id where id=$1', [workerId])
      expect(await generationOf()).toBe(2)

      await pool.query(
        'update plane_workers set placement_generation=9007199254740991 where id=$1',
        [workerId]
      )
      await expect(
        pool.query('update plane_workers set cluster_id=$2 where id=$1', [
          workerId,
          `pgen-d-${suffix}`,
        ])
      ).rejects.toThrow('plane_workers_placement_generation_check')
    } finally {
      await pool.query('delete from plane_workers where id=$1', [workerId])
    }
  })

  it('adds missing indexes for R2 bucket scoping and auth expiry retention scans', async () => {
    // Simulate a database created before these indexes existed; boot must add
    // them without rebuilding the tables.
    await applySchema(pool)
    await pool.query(
      `drop index if exists
         plane_r2_buckets_cluster_team,
         plane_r2_buckets_team,
         plane_mfa_challenges_expiry,
         idx_plane_oauth_codes_expires_at,
         plane_cli_auth_codes_expiry`
    )
    try {
      await applySchema(pool)
      const { rows } = await pool.query<{ indexname: string; indexdef: string }>(
        `select indexname, indexdef from pg_indexes
          where schemaname=current_schema()
            and indexname = any($1::text[])`,
        [
          [
            'plane_r2_buckets_cluster_team',
            'plane_r2_buckets_team',
            'plane_mfa_challenges_expiry',
            'idx_plane_oauth_codes_expires_at',
            'plane_cli_auth_codes_expiry',
          ],
        ]
      )
      const definitions = Object.fromEntries(
        rows.map((row) => [row.indexname, row.indexdef.replace(/\s+/g, ' ')])
      )
      expect(definitions.plane_r2_buckets_cluster_team).toContain('(cluster_id, team_id)')
      expect(definitions.plane_r2_buckets_team).toContain('(team_id)')
      expect(definitions.plane_mfa_challenges_expiry).toContain('(expires_at)')
      expect(definitions.idx_plane_oauth_codes_expires_at).toContain('(expires_at)')
      expect(definitions.plane_cli_auth_codes_expiry).toContain('(expires_at)')
    } finally {
      // Restore the indexes if an assertion failed before applySchema could.
      await applySchema(pool).catch(() => undefined)
    }
  })

  it('serves TLS sweep selection from the partial hostname index', async () => {
    // enable_seqscan=off proves the index shape is usable without depending on
    // the small shared test database making a sequential scan look cheaper.
    const client = await pool.connect()
    try {
      await client.query('set enable_seqscan=off')
      const stale = await client.query<{ 'QUERY PLAN': string }>(
        `explain select id, hostname, verified_at, tls_status
           from plane_hostnames
          where kind='CUSTOM' and status='VERIFIED' and route_enabled
            and tls_checked_at is not null and tls_checked_at < $1
          order by tls_checked_at asc nulls first
          limit 10`,
        [new Date()]
      )
      expect(stale.rows.map((row) => row['QUERY PLAN']).join('\n')).toContain(
        'plane_hostnames_tls_sweep'
      )
      const neverProbed = await client.query<{ 'QUERY PLAN': string }>(
        `explain select id, hostname, verified_at, tls_status
           from plane_hostnames
          where kind='CUSTOM' and status='VERIFIED' and route_enabled
            and tls_checked_at is null
          limit 10`
      )
      expect(neverProbed.rows.map((row) => row['QUERY PLAN']).join('\n')).toContain(
        'plane_hostnames_tls_sweep'
      )
    } finally {
      await client.query('reset enable_seqscan').catch(() => {})
      client.release()
    }
  })

  it('backfills publication asset references once on boot', async () => {
    const suffix = Math.random().toString(16).slice(2, 10)
    const cell = `asset-index-${suffix}`
    const digest = suffix.padEnd(64, 'a').slice(0, 64)
    const {
      rows: [publication],
    } = await pool.query(
      `insert into plane_publications
         (cell_id, revision, envelope, payload_digest, envelope_digest, cause, issued_at, expires_at)
       values ($1,1,$2,$3,$3,'BACKFILL',now(),now() + interval '1 hour')
       returning id`,
      [
        cell,
        {
          schemaVersion: 1,
          payload: {
            tenants: [
              {
                tenantId: 'legacy-team',
                workers: [
                  {
                    workerId: 'legacy-team:w',
                    bindings: [{ type: 'assets', manifestDigest: digest }],
                  },
                ],
              },
            ],
          },
        },
        'b'.repeat(64),
      ]
    )
    try {
      await applySchema(pool)
      const row = await pool.query(
        `select p.assets_indexed, a.team_id, a.digest
           from plane_publications p
           left join plane_publication_assets a on a.publication_id=p.id
          where p.id=$1`,
        [publication.id]
      )
      expect(row.rows).toEqual([{ assets_indexed: true, team_id: 'legacy-team', digest }])
      // A second boot must not add a duplicate reference.
      await applySchema(pool)
      const again = await pool.query(
        'select count(*)::int as n from plane_publication_assets where publication_id=$1',
        [publication.id]
      )
      expect(again.rows[0]?.n).toBe(1)
    } finally {
      await pool.query('delete from plane_publications where id=$1', [publication.id])
    }
  })

  it('backfills unindexed publications in bounded batches outside the schema transaction', async () => {
    await applySchema(pool)
    const suffix = Math.random().toString(16).slice(2, 10)
    const ids: string[] = []
    const digests: string[] = []
    try {
      for (let revision = 1; revision <= 3; revision++) {
        const digest = `${suffix}${revision}`.padEnd(64, 'c').slice(0, 64)
        digests.push(digest)
        const {
          rows: [publication],
        } = await pool.query(
          `insert into plane_publications
             (cell_id, revision, envelope, payload_digest, envelope_digest, cause, issued_at, expires_at)
           values ($1,$2,$3,$4,$4,'BACKFILL',now(),now() + interval '1 hour')
           returning id`,
          [
            `asset-batch-${suffix}`,
            revision,
            {
              schemaVersion: 1,
              payload: {
                tenants: [
                  {
                    tenantId: 'batch-team',
                    workers: [
                      {
                        workerId: 'batch-team:w',
                        bindings: [{ type: 'assets', manifestDigest: digest }],
                      },
                    ],
                  },
                ],
              },
            },
            'd'.repeat(64),
          ]
        )
        ids.push(publication.id)
      }
      // A budget that is already spent still finishes the batch it started,
      // then stops without claiming the backlog is done.
      let clock = 0
      const partial = await backfillPublicationAssets(pool, {
        batchSize: 1,
        budgetMs: 1,
        now: () => (clock += 5),
      })
      expect(partial).toEqual({ indexed: 1, done: false })

      const rest = await backfillPublicationAssets(pool, { batchSize: 2, budgetMs: 0 })
      expect(rest.done).toBe(true)
      const indexed = await pool.query(
        `select p.assets_indexed, a.digest
           from plane_publications p
           left join plane_publication_assets a on a.publication_id=p.id
          where p.id = any($1::uuid[])
          order by p.revision`,
        [ids]
      )
      expect(indexed.rows).toEqual(digests.map((digest) => ({ assets_indexed: true, digest })))
    } finally {
      await pool.query('delete from plane_publications where id = any($1::uuid[])', [ids])
    }
  })

  it('adds the stage-log size constraint without validating legacy rows', async () => {
    // A pre-constraint row above the 2 MiB cap must not block boot: the
    // constraint is added NOT VALID, so apply still succeeds and only new rows
    // are checked. The foreign key is dropped around the fixture insert
    // because no real build exists for the oversized legacy row.
    const legacyBuild = `bld_${'0'.repeat(24)}`
    const client = await pool.connect()
    let foreignKey: string | undefined
    try {
      await client.query('begin')
      const fk = await client.query(
        `select conname from pg_constraint
          where conrelid='plane_build_stage_logs'::regclass and contype='f'`
      )
      foreignKey = fk.rows[0]?.conname as string | undefined
      if (foreignKey) {
        await client.query(`alter table plane_build_stage_logs drop constraint "${foreignKey}"`)
      }
      await client.query(
        'alter table plane_build_stage_logs drop constraint if exists plane_build_stage_logs_output_bytes'
      )
      await client.query(
        `insert into plane_build_stage_logs(build_id,attempt,stage,stdout,stderr,truncated)
         values ($1,1,'build',repeat('x',2097153),'',false)`,
        [legacyBuild]
      )
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
    try {
      await applySchema(pool)
      const constraint = await pool.query(
        `select convalidated, pg_get_constraintdef(oid) as definition
           from pg_constraint where conname='plane_build_stage_logs_output_bytes'`
      )
      expect(constraint.rows[0]?.convalidated).toBe(false)
      expect(constraint.rows[0]?.definition).toContain('2097152')
    } finally {
      await pool.query('delete from plane_build_stage_logs where build_id=$1', [legacyBuild])
      if (foreignKey) {
        await pool.query(
          `alter table plane_build_stage_logs add constraint "${foreignKey}"
             foreign key (build_id) references plane_image_builds(build_id) on delete cascade`
        )
      }
    }
  })

  it('deduplicates legacy cli auth codes before enforcing one per challenge', async () => {
    // Before the unique index, concurrent approvals could store two codes for
    // one PKCE challenge. Simulate such a database and prove that boot keeps
    // one row and then enforces the constraint.
    const suffix = Math.random().toString(16).slice(2, 10)
    const challenge = `legacy-challenge-${suffix}`
    await pool.query('drop index if exists plane_cli_auth_codes_challenge')
    try {
      await pool.query(
        `insert into plane_cli_auth_codes (code_hash,challenge,label,expires_at)
         values ($1,$2,'of legacy',$3), ($4,$2,'of legacy',$5)`,
        [
          `${suffix}-older`,
          challenge,
          new Date(Date.now() + 60_000).toISOString(),
          `${suffix}-newer`,
          new Date(Date.now() + 120_000).toISOString(),
        ]
      )

      await applySchema(pool)

      const kept = await pool.query(
        'select code_hash from plane_cli_auth_codes where challenge=$1',
        [challenge]
      )
      expect(kept.rows.map((row) => row.code_hash)).toEqual([`${suffix}-newer`])
      const index = await pool.query(
        `select 1 from pg_indexes
          where tablename='plane_cli_auth_codes'
            and indexname='plane_cli_auth_codes_challenge'`
      )
      expect(index.rowCount).toBe(1)
    } finally {
      await pool.query('delete from plane_cli_auth_codes where challenge=$1', [challenge])
      // Restore the index if an assertion failed before applySchema could.
      await applySchema(pool)
    }
  })

  it('migrates the pre-rename runtime column default and rows on boot', async () => {
    // Simulate a database created before the vrt→of rename: plane_workers
    // already existed, so `create table if not exists` never re-applied and
    // the column default stayed 'VRT'. Every worker row written before the
    // upgrade — and every row written after it, since inserts rely on the
    // default — carries the old label, which the runtime='OF' cell
    // projection filters out of compute.desired entirely.
    const suffix = Math.random().toString(16).slice(2, 10)
    const team = `mig-team-${suffix}`
    const cell = `mig-cell-${suffix}`
    const workerId = `${team}:w`
    await pool.query(`alter table plane_workers alter column runtime set default 'VRT'`)
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, team, cell, 'w']
    )
    try {
      const before = await pool.query('select runtime from plane_workers where id=$1', [workerId])
      expect(before.rows[0]?.runtime).toBe('VRT')

      // Boot re-applies the schema; the migration must re-pin the column
      // default and relabel the legacy rows.
      await applySchema(pool)

      const defaultExpr = await pool.query(
        `select pg_get_expr(a.adbin, a.adrelid) as expr
           from pg_attrdef a
           join pg_attribute at on at.attrelid = a.adrelid and at.attnum = a.adnum
          where a.adrelid = 'plane_workers'::regclass and at.attname = 'runtime'`
      )
      expect(defaultExpr.rows[0]?.expr).toBe(`'OF'::text`)
      const row = await pool.query('select runtime from plane_workers where id=$1', [workerId])
      expect(row.rows[0]?.runtime).toBe('OF')

      // Inserts never write the column explicitly, so the re-pinned default
      // is what makes post-upgrade workers visible again.
      const newWorkerId = `${team}:w2`
      await pool.query(
        'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
        [newWorkerId, team, cell, 'w2']
      )
      const inserted = await pool.query('select runtime from plane_workers where id=$1', [
        newWorkerId,
      ])
      expect(inserted.rows[0]?.runtime).toBe('OF')

      // The migration is idempotent: a second boot is a no-op.
      await applySchema(pool)
      const again = await pool.query('select runtime from plane_workers where id=$1', [workerId])
      expect(again.rows[0]?.runtime).toBe('OF')
    } finally {
      // The test database is shared across files; never leak the pre-rename
      // default or the rows into unrelated suites when assertions fail.
      await pool.query(`alter table plane_workers alter column runtime set default 'OF'`)
      await pool.query('delete from plane_workers where team_id=$1', [team])
    }
  })

  it('collapses historical R2 stats failures to the newest row per bucket', async () => {
    const suffix = Math.random().toString(16).slice(2, 10)
    const cell = `r2stats-${suffix}`
    const bucket = `of-${'a'.repeat(26)}`
    const ids = [
      `r2stats-old-${suffix}`,
      `r2stats-middle-${suffix}`,
      `r2stats-new-${suffix}`,
      `r2stats-done-${suffix}`,
    ]
    await pool.query(
      `insert into plane_cell_ops
         (id,cell_id,worker_id,resource_key,kind,payload,status,error,created_at)
       values
         ($1,$5,'',$6,'R2_STATS','{}','EXPIRED','operation expired before the cell received it',now()-interval '3 hours'),
         ($2,$5,'',$6,'R2_STATS','{}','FAILED','R2_PROVIDER_AUTH',now()-interval '2 hours'),
         ($3,$5,'',$6,'R2_STATS','{}','FAILED','R2_PROVIDER_AUTH',now()-interval '1 hour'),
         ($4,$5,'',$6,'R2_STATS','{}','DONE',null,now()-interval '4 hours')`,
      [...ids, cell, bucket]
    )
    try {
      await applySchema(pool)
      const { rows } = await pool.query(
        `select id, status from plane_cell_ops
          where cell_id=$1 and resource_key=$2 and kind='R2_STATS'`,
        [cell, bucket]
      )
      expect(new Set(rows.map((row) => row.id))).toEqual(new Set([ids[3], ids[2]]))
      expect(rows.find((row) => row.id === ids[3])?.status).toBe('DONE')
      expect(rows.find((row) => row.id === ids[2])?.status).toBe('FAILED')
    } finally {
      await pool.query('delete from plane_cell_ops where cell_id=$1', [cell])
    }
  })

  it('revokes legacy deploy hooks whose worker or container target is already gone', async () => {
    const suffix = Math.random().toString(16).slice(2, 10)
    const team = `hook-mig-${suffix}`
    const cell = `hook-mig-cell-${suffix}`
    const liveWorkerId = `${team}:live`
    const orphanWorkerId = `${team}:gone`
    const containerId = `ctr_${suffix}`
    const hookIds = {
      live: `dh_live_${suffix}`,
      orphanWorker: `dh_orphan_worker_${suffix}`,
      softDeletedApp: `dh_soft_app_${suffix}`,
    }
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [liveWorkerId, team, cell, 'live']
    )
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name, deleted_at)
       values ($1,$2,$3,null,'gone',now())`,
      [containerId, team, cell]
    )
    await pool.query(
      `insert into plane_deploy_hooks (id, target_kind, target_id, team_id, cell_id, label, token_hash)
       values
         ($1,'worker',$4,$7,$8,'live',$9),
         ($2,'worker',$5,$7,$8,'orphan worker',$10),
         ($3,'app',$6,$7,$8,'soft-deleted app',$11)`,
      [
        hookIds.live,
        hookIds.orphanWorker,
        hookIds.softDeletedApp,
        liveWorkerId,
        orphanWorkerId,
        containerId,
        team,
        cell,
        randomBytes(32).toString('hex'),
        randomBytes(32).toString('hex'),
        randomBytes(32).toString('hex'),
      ]
    )
    try {
      await applySchema(pool)
      const states = await pool.query(
        `select id, revoked_at is not null as revoked
           from plane_deploy_hooks where id = any($1::text[])`,
        [Object.values(hookIds)]
      )
      expect(Object.fromEntries(states.rows.map((row) => [row.id, row.revoked]))).toEqual({
        [hookIds.live]: false,
        [hookIds.orphanWorker]: true,
        [hookIds.softDeletedApp]: true,
      })
    } finally {
      await pool.query('delete from plane_deploy_hooks where id = any($1::text[])', [
        Object.values(hookIds),
      ])
      await pool.query('delete from plane_containers where container_id=$1', [containerId])
      await pool.query('delete from plane_workers where id=$1', [liveWorkerId])
    }
  })

  it('backfills cell enrollment times once on an existing install', async () => {
    const suffix = Math.random().toString(16).slice(2, 10)
    const tokenCell = `enroll-token-${suffix}`
    const publicationCell = `enroll-publication-${suffix}`
    const mixedCell = `enroll-mixed-${suffix}`
    const bareCell = `enroll-bare-${suffix}`
    const freshCell = `enroll-fresh-${suffix}`
    const cells: string[] = [tokenCell, publicationCell, mixedCell, bareCell, freshCell]
    const tokenAt = new Date('2024-01-02T03:04:05.000Z')
    const publicationAt = new Date('2024-02-03T04:05:06.000Z')
    const laterPublicationAt = new Date('2024-03-04T05:06:07.000Z')
    const laterTokenAt = new Date('2024-04-05T06:07:08.000Z')
    const insertPublication = (cell: string, revision: number, issuedAt: Date) =>
      pool.query(
        `insert into plane_publications
           (cell_id, revision, envelope, payload_digest, envelope_digest, cause, issued_at, expires_at)
         values ($1,$2,'{}'::jsonb,$3,$3,'BACKFILL',$4::timestamptz,$4::timestamptz + interval '1 hour')`,
        [cell, revision, 'a'.repeat(64), issuedAt]
      )
    try {
      await applySchema(pool)
      // Simulate a database created before plane_cells.created_at existed.
      await pool.query('alter table plane_cells drop column if exists created_at')
      for (const cell of cells.slice(0, 4))
        await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
      await pool.query(
        `insert into plane_cell_tokens (cell_id, token_hash, created_at)
         values ($1,$2,$3), ($4,$5,$6)`,
        [tokenCell, `hash-${suffix}-1`, tokenAt, mixedCell, `hash-${suffix}-2`, laterTokenAt]
      )
      await insertPublication(tokenCell, 1, laterPublicationAt)
      await insertPublication(publicationCell, 1, publicationAt)
      await insertPublication(mixedCell, 1, publicationAt)

      const dbTime = async () =>
        new Date((await pool.query('select now() as at')).rows[0].at as Date)
      const beforeBoot = await dbTime()
      await applySchema(pool)
      const afterBoot = await dbTime()

      const rows = await pool.query(
        'select cell_id, created_at from plane_cells where cell_id = any($1::text[])',
        [[tokenCell, publicationCell, mixedCell, bareCell]]
      )
      const byCell = new Map(
        rows.rows.map((row) => [String(row.cell_id), (row.created_at as Date).getTime()])
      )
      expect(byCell.get(tokenCell)).toBe(tokenAt.getTime())
      expect(byCell.get(publicationCell)).toBe(publicationAt.getTime())
      // The earliest available evidence wins over a later source.
      expect(byCell.get(mixedCell)).toBe(publicationAt.getTime())
      expect(byCell.get(bareCell)).toBeGreaterThanOrEqual(beforeBoot.getTime())
      expect(byCell.get(bareCell)).toBeLessThanOrEqual(afterBoot.getTime())

      const column = await pool.query(
        `select is_nullable, column_default
           from information_schema.columns
          where table_name='plane_cells' and column_name='created_at'`
      )
      expect(column.rows[0]?.is_nullable).toBe('NO')
      expect(column.rows[0]?.column_default).toContain('now()')

      // A second boot keeps recorded enrollment times instead of re-stamping
      // them, and new rows inherit the default.
      const beforeSecondBoot = await dbTime()
      await applySchema(pool)
      const again = await pool.query(
        'select cell_id, created_at from plane_cells where cell_id = any($1::text[])',
        [[tokenCell, publicationCell, mixedCell, bareCell]]
      )
      const againByCell = new Map(
        again.rows.map((row) => [String(row.cell_id), (row.created_at as Date).getTime()])
      )
      expect(againByCell.get(tokenCell)).toBe(tokenAt.getTime())
      expect(againByCell.get(publicationCell)).toBe(publicationAt.getTime())
      expect(againByCell.get(mixedCell)).toBe(publicationAt.getTime())
      expect(againByCell.get(bareCell)).toBe(byCell.get(bareCell))

      await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [freshCell])
      const afterFresh = await dbTime()
      const fresh = await pool.query('select created_at from plane_cells where cell_id=$1', [
        freshCell,
      ])
      const freshAt = (fresh.rows[0]?.created_at as Date).getTime()
      expect(freshAt).toBeGreaterThanOrEqual(beforeSecondBoot.getTime())
      expect(freshAt).toBeLessThanOrEqual(afterFresh.getTime())
    } finally {
      await pool.query('delete from plane_publications where cell_id = any($1::text[])', [cells])
      await pool.query('delete from plane_cells where cell_id = any($1::text[])', [cells])
      // Restore the column even if an assertion failed before applySchema ran.
      await applySchema(pool).catch(() => undefined)
    }
  })

  it('keeps the same installation id when the schema is applied twice', async () => {
    await applySchema(pool)
    const first = await pool.query('select id, created_at from plane_installation')
    expect(first.rows).toHaveLength(1)
    expect(first.rows[0]?.id).toMatch(/^inst_[0-9a-f-]{36}$/)

    await applySchema(pool)
    const second = await pool.query('select id, created_at from plane_installation')
    expect(second.rows).toEqual(first.rows)
  })

  it('creates the identity row exactly once on upgrade from a release without the table', async () => {
    // Simulate the upgrade: a pre-release database has no plane_installation
    // at all, so boot must mint the row — and a second boot must not mint a
    // second one or rewrite the first.
    await pool.query('drop table if exists plane_installation')
    try {
      await applySchema(pool)
      const created = await pool.query('select id, created_at from plane_installation')
      expect(created.rows).toHaveLength(1)
      expect(created.rows[0]?.id).toMatch(/^inst_[0-9a-f-]{36}$/)

      await applySchema(pool)
      const again = await pool.query('select id, created_at from plane_installation')
      expect(again.rows).toEqual(created.rows)
    } finally {
      // Never leak a missing table into the shared test database.
      await applySchema(pool).catch(() => undefined)
    }
  })

  it('keeps the installation id across a pg_dump/pg_restore backup roundtrip', async () => {
    // The host backup archives the whole database with pg_dump and restore.sh
    // loads it with pg_restore into a fresh data directory; the first boot
    // after that restore must find the archived row and leave it untouched.
    await applySchema(pool)
    const original = await pool.query('select id, created_at from plane_installation')
    expect(original.rows).toHaveLength(1)

    const execFileAsync = promisify(execFile)
    const source = new URL(url as string)
    const suffix = Math.random().toString(16).slice(2, 10)
    const scratchDb = `inst_restore_${suffix}`
    const workdir = await mkdtemp(join(tmpdir(), 'inst-restore-'))
    const dumpFile = join(workdir, 'plane.pgdump')
    const pgEnv = {
      ...process.env,
      PGPASSWORD: decodeURIComponent(source.password),
    }
    const host = source.hostname
    const port = source.port || '5432'
    const user = decodeURIComponent(source.username)
    const database = source.pathname.replace(/^\//, '')
    await pool.query(`create database "${scratchDb}"`)
    const scratch = new Pool({
      connectionString: `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(
        decodeURIComponent(source.password)
      )}@${host}:${port}/${scratchDb}`,
    })
    try {
      // The dump runs against a live database, exactly like the host backup.
      await execFileAsync(
        'pg_dump',
        [
          '--format=custom',
          `--file=${dumpFile}`,
          `--host=${host}`,
          `--port=${port}`,
          `--username=${user}`,
          database,
        ],
        { env: pgEnv }
      )
      await execFileAsync(
        'pg_restore',
        [
          `--dbname=${scratchDb}`,
          `--host=${host}`,
          `--port=${port}`,
          `--username=${user}`,
          '--no-owner',
          dumpFile,
        ],
        { env: pgEnv }
      )

      const restored = await scratch.query('select id, created_at from plane_installation')
      expect(restored.rows).toHaveLength(1)
      expect(restored.rows[0]?.id).toBe(original.rows[0]?.id)

      // Boot after the restore: the schema seed must not mint a new id.
      await applySchema(scratch)
      const afterBoot = await scratch.query('select id, created_at from plane_installation')
      expect(afterBoot.rows).toHaveLength(1)
      expect(afterBoot.rows[0]?.id).toBe(original.rows[0]?.id)
    } finally {
      await scratch.end().catch(() => undefined)
      await pool.query(`drop database if exists "${scratchDb}"`).catch(() => undefined)
      await rm(workdir, { recursive: true, force: true }).catch(() => undefined)
    }
  }, 120_000)
})
