import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import {
  driveContainerMigration,
  type ContainerMigrationStepExecutors,
} from './containerMigrationDriver.js'
import {
  createContainerMigration,
  createPostgresContainerMigrationStore,
} from './containerMigrationStore.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip

maybe('container migration Postgres store', () => {
  let pool: Pool
  const suffix = Math.random().toString(16).slice(2, 10)
  const team = `mig-team-${suffix}`
  const project = `mig-prj-${suffix}`
  const environment = `mig-env-${suffix}`
  let fixtureCount = 0

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    await pool.query(
      'insert into plane_teams (team_id, name) values ($1,$2) on conflict do nothing',
      [team, team]
    )
    await pool.query('insert into plane_projects (project_id, team_id, name) values ($1,$2,$3)', [
      project,
      team,
      project,
    ])
    await pool.query(
      'insert into plane_project_environments (environment_id, project_id, name) values ($1,$2,$3)',
      [environment, project, 'production']
    )
  })

  afterAll(async () => {
    await pool.end()
  })

  async function createFixture() {
    fixtureCount += 1
    const container = `ctr_mig_${suffix}_${fixtureCount}`
    const deployment = `dep_mig_${suffix}_${fixtureCount}`
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
       values ($1,$2,$3,$4,$5)`,
      [container, team, `cell-source-${suffix}`, environment, container]
    )
    await pool.query(
      `insert into plane_container_deployments
         (deployment_id, container_id, spec, cause, image_digest, freeze_state)
       values ($1,$2,$3::jsonb,$4,$5,'frozen')`,
      [
        deployment,
        container,
        JSON.stringify({ image: 'example.test/image', env: [], ports: [], volumes: [] }),
        'test',
        'a'.repeat(64),
      ]
    )
    return { container, deployment }
  }

  function inputFor(fixture: { container: string; deployment: string }, callerKey: string) {
    return {
      containerId: fixture.container,
      teamId: team,
      environmentId: environment,
      sourceCellId: `cell-source-${suffix}`,
      targetCellId: `cell-target-${suffix}`,
      deploymentId: fixture.deployment,
      imageDigest: 'a'.repeat(64),
      specSha256: 'b'.repeat(64),
      callerKey,
      actorKind: 'member' as const,
      actorId: 'operator',
    }
  }

  function fakeExecutors(delayMs = 0, invocations: string[] = []): ContainerMigrationStepExecutors {
    return Object.fromEntries(
      [
        'planned',
        'quiescing',
        'moving-data',
        'deploying',
        'verifying',
        'awaiting-cutover',
        'cutover',
        'rolling-back',
      ].map((state) => [
        state,
        async () => {
          invocations.push(state)
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
          return { status: 'DONE', output: { fake: true, state } }
        },
      ])
    ) as ContainerMigrationStepExecutors
  }

  const executors = fakeExecutors()

  it('drives every forward transition with persisted steps, events and platform audit rows', async () => {
    const fixture = await createFixture()
    const migration = await createContainerMigration(pool, inputFor(fixture, `caller-${suffix}-1`))
    expect(migration).toMatchObject({ cutoverMode: 'manual', sourceRetentionHours: 24 })
    const store = createPostgresContainerMigrationStore(pool)

    const outcome = await driveContainerMigration(store, migration.migrationId, executors)
    expect(outcome).toEqual({ kind: 'terminal', state: 'done' })

    const row = await pool.query(
      'select state, terminal_at is not null as terminal from plane_container_migrations where migration_id=$1',
      [migration.migrationId]
    )
    expect(row.rows[0]).toMatchObject({ state: 'done', terminal: true })

    const steps = await pool.query(
      `select step_key, status, attempt, idempotency_key
         from plane_container_migration_steps
        where migration_id=$1
        order by attempt, step_key`,
      [migration.migrationId]
    )
    expect(steps.rows).toHaveLength(7)
    expect(new Set(steps.rows.map((step) => step.status))).toEqual(new Set(['DONE']))
    expect(steps.rows.map((step) => step.step_key)).toEqual([
      'awaiting-cutover',
      'cutover',
      'deploying',
      'moving-data',
      'planned',
      'quiescing',
      'verifying',
    ])

    const events = await pool.query(
      `select kind, state, status
         from plane_container_migration_events
        where migration_id=$1
        order by event_id`,
      [migration.migrationId]
    )
    expect(events.rows).toHaveLength(22)
    expect(events.rows.filter((event) => event.kind === 'state')).toHaveLength(8)
    expect(
      events.rows.filter((event) => event.kind === 'step' && event.status === 'DONE')
    ).toHaveLength(7)

    const audit = await pool.query(
      `select action, details
         from plane_audit_events
        where action='container.migration.state' and resource_id=$1
        order by id`,
      [migration.migrationId]
    )
    expect(audit.rows).toHaveLength(8)
    expect(audit.rows[0]?.details).toMatchObject({
      created: true,
      cutoverMode: 'manual',
      sourceRetentionHours: 24,
    })
    expect(audit.rows[1]?.details).toMatchObject({ from: 'planned', to: 'quiescing' })
    expect(audit.rows.at(-1)?.details).toMatchObject({ from: 'cutover', to: 'done' })
  })

  it('serializes concurrent drivers for one migration', async () => {
    const fixture = await createFixture()
    const migration = await createContainerMigration(pool, inputFor(fixture, `caller-${suffix}-4`))
    const store = createPostgresContainerMigrationStore(pool)
    const invocations: string[] = []
    const concurrent = fakeExecutors(15, invocations)

    await Promise.all([
      driveContainerMigration(store, migration.migrationId, concurrent, { maxSteps: 1 }),
      driveContainerMigration(store, migration.migrationId, concurrent, { maxSteps: 1 }),
    ])

    expect(invocations.filter((state) => state === 'planned')).toHaveLength(1)
    expect(invocations).toHaveLength(2)
    const row = await pool.query(
      'select state from plane_container_migrations where migration_id=$1',
      [migration.migrationId]
    )
    expect(row.rows[0]?.state).toBe('moving-data')
    const steps = await pool.query(
      'select step_key, attempt from plane_container_migration_steps where migration_id=$1',
      [migration.migrationId]
    )
    expect(steps.rows).toHaveLength(2)
    expect(new Set(steps.rows.map((step) => `${step.step_key}:${step.attempt}`)).size).toBe(2)
  })

  it('enforces one active migration per container and releases the slot when terminal', async () => {
    const fixture = await createFixture()
    const first = await createContainerMigration(pool, inputFor(fixture, `caller-${suffix}-2a`))
    await expect(
      createContainerMigration(pool, inputFor(fixture, `caller-${suffix}-2b`))
    ).rejects.toMatchObject({ code: '23505', constraint: 'plane_container_migrations_one_active' })

    const store = createPostgresContainerMigrationStore(pool)
    await driveContainerMigration(store, first.migrationId, executors)
    const second = await createContainerMigration(pool, inputFor(fixture, `caller-${suffix}-2c`))
    expect(second.state).toBe('planned')
  })

  it('keeps migration history append-only after frozen deployment pruning', async () => {
    const fixture = await createFixture()
    const migration = await createContainerMigration(pool, inputFor(fixture, `caller-${suffix}-5`))

    await expect(
      pool.query('delete from plane_container_migration_events where migration_id=$1', [
        migration.migrationId,
      ])
    ).rejects.toMatchObject({ code: '42501' })

    await pool.query('delete from plane_container_deployments where deployment_id=$1', [
      fixture.deployment,
    ])

    const remaining = await pool.query(
      `select
         (select count(*)::int from plane_container_migrations where migration_id=$1) as migrations,
         (select count(*)::int from plane_container_migration_events where migration_id=$1) as events`,
      [migration.migrationId]
    )
    expect(remaining.rows[0]).toEqual({ migrations: 1, events: 1 })
  })

  it('allows endpoint reconfirmation reversal only before placement is armed', async () => {
    const fixture = await createFixture()
    const migration = await createContainerMigration(pool, inputFor(fixture, `caller-${suffix}-6`))
    const digest = 'c'.repeat(64)
    for (const state of [
      'quiescing',
      'moving-data',
      'deploying',
      'verifying',
      'awaiting-cutover',
    ]) {
      await pool.query('update plane_container_migrations set state=$2 where migration_id=$1', [
        migration.migrationId,
        state,
      ])
    }
    await pool.query(
      'update plane_container_migrations set state=$2, confirmation_digest=$3 where migration_id=$1',
      [migration.migrationId, 'cutover', digest]
    )

    // Keeping the old digest while moving backward is not a reconfirmation.
    await expect(
      pool.query('update plane_container_migrations set state=$2 where migration_id=$1', [
        migration.migrationId,
        'awaiting-cutover',
      ])
    ).rejects.toMatchObject({ code: '23514' })

    await pool.query(
      'update plane_container_migrations set state=$2, confirmation_digest=null where migration_id=$1',
      [migration.migrationId, 'awaiting-cutover']
    )
    await pool.query(
      'update plane_container_migrations set state=$2, confirmation_digest=$3 where migration_id=$1',
      [migration.migrationId, 'cutover', digest]
    )

    // Once the placement transaction armed source retention, the point of no
    // return has been reached even if a buggy writer also clears confirmation.
    await pool.query(
      `update plane_container_migrations
          set source_cleanup_state='retained', source_retain_until=now()+interval '1 hour'
        where migration_id=$1`,
      [migration.migrationId]
    )
    await expect(
      pool.query(
        'update plane_container_migrations set state=$2, confirmation_digest=null where migration_id=$1',
        [migration.migrationId, 'awaiting-cutover']
      )
    ).rejects.toMatchObject({ code: '23514' })
    const row = await pool.query(
      'select state, source_cleanup_state from plane_container_migrations where migration_id=$1',
      [migration.migrationId]
    )
    expect(row.rows[0]).toMatchObject({ state: 'cutover', source_cleanup_state: 'retained' })
  })

  it('rejects invalid state transitions in the database', async () => {
    const fixture = await createFixture()
    const migration = await createContainerMigration(pool, inputFor(fixture, `caller-${suffix}-3`))
    await expect(
      pool.query('update plane_container_migrations set state=$2 where migration_id=$1', [
        migration.migrationId,
        'deploying',
      ])
    ).rejects.toMatchObject({ code: '23514' })
    const row = await pool.query(
      'select state from plane_container_migrations where migration_id=$1',
      [migration.migrationId]
    )
    expect(row.rows[0]?.state).toBe('planned')
  })
})
