import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { collectRenderInputs } from './renderInputs.js'
import { createSecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'
import { workerEnvRef } from './workerEnvRefs.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const cipher = createSecretsCipher('render-inputs-test-secrets-key')

const multiCell = 'ri-batch-cell-multi'
const singleCell = 'ri-batch-cell-single'
const teamA = 'ri-batch-team-a'
const teamB = 'ri-batch-team-b'
const teamSingle = 'ri-batch-team-single'
const goldenFingerprint = 'd2d43a3b008f7d86f9392a15abef09ef98bb1ac2f3210380465b8673b6af4f64'

interface WorkerFixture {
  cell: string
  team: string
  id: string
  name: string
  vars: [string, string][]
  secrets: [string, string][]
}

const fixtures: WorkerFixture[] = [
  {
    cell: multiCell,
    team: teamA,
    id: 'ri-batch-w-a-01',
    name: 'one',
    vars: [
      ['ZULU', 'a01-zulu'],
      ['ALPHA', 'a01-alpha'],
    ],
    secrets: [['TOKEN', 'a01-token']],
  },
  {
    cell: multiCell,
    team: teamA,
    id: 'ri-batch-w-a-02',
    name: 'two',
    vars: [['MIDDLE', 'a02-middle']],
    secrets: [
      ['SECOND', 'a02-second'],
      ['FIRST', 'a02-first'],
    ],
  },
  {
    cell: multiCell,
    team: teamB,
    id: 'ri-batch-w-b-01',
    name: 'one',
    vars: [
      ['GAMMA', 'b01-gamma'],
      ['ALPHA', 'b01-alpha'],
    ],
    secrets: [['KEY', 'b01-key']],
  },
  {
    cell: singleCell,
    team: teamSingle,
    id: 'ri-batch-w-single',
    name: 'one',
    vars: [['ONLY', 'single-var']],
    secrets: [['ONLY', 'single-secret']],
  },
]

maybe('render inputs worker environment batching', () => {
  let pool: Pool

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    await pool.query("delete from plane_workers where id like 'ri-batch-%'")
    for (const fixture of fixtures) await seedWorker(fixture)
  }, 120_000)

  afterAll(async () => {
    await pool.end()
  })

  async function seedWorker(fixture: WorkerFixture) {
    const versionId = `${fixture.id}-version`
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, active_version_id)
       values ($1,$2,$3,$4,$5)`,
      [fixture.id, fixture.team, fixture.cell, fixture.name, versionId]
    )
    await pool.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, row)
       values ($1,$2,$3,$4,$5)`,
      [versionId, fixture.id, '0'.repeat(64), '1'.repeat(64), { bindings: [] }]
    )
    for (const [key, value] of fixture.vars) {
      await pool.query('insert into plane_vars (worker_id, key, value) values ($1,$2,$3)', [
        fixture.id,
        key,
        value,
      ])
    }
    for (const [key, value] of fixture.secrets) {
      await pool.query('insert into plane_secrets (worker_id, key, value) values ($1,$2,$3)', [
        fixture.id,
        key,
        cipher.encrypt(value, secretContexts.workerSecret(fixture.id, key)),
      ])
    }
  }

  async function collectWithQueryLog(cellId: string) {
    const queries: string[] = []
    const original = pool.query
    pool.query = ((...args: unknown[]) => {
      const query = args[0]
      const text =
        typeof query === 'string'
          ? query
          : typeof query === 'object' && query !== null && 'text' in query
            ? (query as { text?: unknown }).text
            : undefined
      if (typeof text === 'string') queries.push(text.replace(/\s+/g, ' ').trim())
      return Reflect.apply(original, pool, args)
    }) as Pool['query']
    try {
      return { result: await collectRenderInputs(pool, cellId, cipher), queries }
    } finally {
      pool.query = original
    }
  }

  it('keeps the grouped worker payload byte-for-byte stable', async () => {
    const render = await collectRenderInputs(pool, multiCell, cipher)

    const expectedTenants = {
      [teamA]: {
        vars: {
          [workerEnvRef('ri-batch-w-a-01', 'ALPHA')]: 'a01-alpha',
          [workerEnvRef('ri-batch-w-a-01', 'ZULU')]: 'a01-zulu',
          [workerEnvRef('ri-batch-w-a-02', 'MIDDLE')]: 'a02-middle',
        },
        secrets: {
          [workerEnvRef('ri-batch-w-a-01', 'TOKEN')]: 'a01-token',
          [workerEnvRef('ri-batch-w-a-02', 'FIRST')]: 'a02-first',
          [workerEnvRef('ri-batch-w-a-02', 'SECOND')]: 'a02-second',
        },
      },
      [teamB]: {
        vars: {
          [workerEnvRef('ri-batch-w-b-01', 'ALPHA')]: 'b01-alpha',
          [workerEnvRef('ri-batch-w-b-01', 'GAMMA')]: 'b01-gamma',
        },
        secrets: {
          [workerEnvRef('ri-batch-w-b-01', 'KEY')]: 'b01-key',
        },
      },
    }
    expect(JSON.stringify(render.tenants)).toBe(JSON.stringify(expectedTenants))
    expect(render.tenants[teamA]?.vars[workerEnvRef('ri-batch-w-a-01', 'ALPHA')]).toBe('a01-alpha')
    expect(render.tenants[teamA]?.secrets[workerEnvRef('ri-batch-w-a-02', 'FIRST')]).toBe(
      'a02-first'
    )
    expect(render.tenants[teamB]?.vars[workerEnvRef('ri-batch-w-b-01', 'GAMMA')]).toBe('b01-gamma')
    expect(render.tenants[teamB]?.secrets[workerEnvRef('ri-batch-w-a-01', 'TOKEN')]).toBeUndefined()
    expect(render.fingerprint).toBe(goldenFingerprint)
    expect(render.containerRegistry).toBeUndefined()
  })

  it('uses a query count independent of the worker count', async () => {
    const multi = await collectWithQueryLog(multiCell)
    const single = await collectWithQueryLog(singleCell)

    expect(multi.queries.length).toBe(single.queries.length)
    for (const queries of [multi.queries, single.queries]) {
      const vars = queries.filter((sql) => sql.includes('from plane_vars'))
      const secrets = queries.filter((sql) => sql.includes('from plane_secrets where'))
      expect(vars).toHaveLength(1)
      expect(secrets).toHaveLength(1)
      expect(vars[0]).toContain('worker_id = any($1::text[])')
      expect(secrets[0]).toContain('worker_id = any($1::text[])')
    }
  })
})
