import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import { applySchema } from './applySchema.js'
import {
  analyzeHostnameRows,
  hostnameUniqueIndexPresent,
  inspectHostnameMigration,
  migrateHostnameUniqueness,
} from './hostnameMigration.js'
import { normalizeHostname } from './hostnames.js'

describe('hostname migration analyzer', () => {
  it('detects canonical duplicates, invalid rows, and representation-only updates', () => {
    const plan = analyzeHostnameRows([
      { id: 'h1', workerId: 'team:a', hostname: 'Dup.Example.com.' },
      { id: 'h2', workerId: 'team:b', hostname: 'dup.example.com' },
      { id: 'h3', workerId: 'team:c', hostname: 'bad_host.example.com' },
    ])

    expect(plan.duplicates.map((group) => group.hostname)).toEqual(['dup.example.com'])
    expect(plan.invalidRows.map((row) => row.id)).toEqual(['h3'])
    expect(plan.updates).toEqual([
      { id: 'h1', workerId: 'team:a', from: 'Dup.Example.com.', to: 'dup.example.com' },
    ])
    expect(plan.ready).toBe(false)
  })

  it('is ready when only safe canonicalization updates are needed', () => {
    const plan = analyzeHostnameRows([
      { id: 'h1', workerId: 'team:a', hostname: 'Bücher.Example.com.' },
    ])
    expect(plan.ready).toBe(true)
    expect(plan.updates[0]?.to).toBe('xn--bcher-kva.example.com')
  })

  it('detects duplicates across Unicode and punycode spellings', () => {
    const plan = analyzeHostnameRows([
      { id: 'h1', workerId: 'team:a', hostname: 'bücher.example.com' },
      { id: 'h2', workerId: 'team:b', hostname: 'xn--bcher-kva.example.com' },
    ])
    expect(plan.ready).toBe(false)
    expect(plan.duplicates[0]?.hostname).toBe('xn--bcher-kva.example.com')
  })
})

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip

maybe('hostname uniqueness migration', () => {
  let pool: Pool

  beforeAll(() => {
    pool = new Pool({ connectionString: url })
  })
  afterAll(async () => {
    await pool.end()
  })

  const testSuffix = () =>
    `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 20)

  async function insertLegacyHostname(testId: string, hostname: string) {
    const worker = `mig-${testId}`
    const id = `mig-h-${testId}`
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name)
       values ($1,$1,'mig-cell',$2)`,
      [worker, testId]
    )
    await pool.query('insert into plane_hostnames (id, hostname, worker_id) values ($1,$2,$3)', [
      id,
      hostname,
      worker,
    ])
    return { id, worker }
  }

  async function cleanupLegacyHostname(ids: { id: string; worker: string }) {
    await pool.query('delete from plane_hostnames where id=$1', [ids.id]).catch(() => {})
    await pool.query('delete from plane_workers where id=$1', [ids.worker]).catch(() => {})
    await pool
      .query(
        'create unique index if not exists plane_hostnames_hostname_unique on plane_hostnames(hostname)'
      )
      .catch(() => {})
  }

  it('defers cleanly on duplicate legacy data, then normalizes and installs the global index', async () => {
    const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 20)
    const workerA = `mig-a-${suffix}`
    const workerB = `mig-b-${suffix}`
    const raw = `DuP-${suffix}.Example.COM.`
    const canonical = `dup-${suffix}.example.com`
    const ids = [`mig-h1-${suffix}`, `mig-h2-${suffix}`]
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    try {
      await applySchema(pool)
      await pool.query('drop index if exists plane_hostnames_hostname_unique')
      await pool.query(
        `insert into plane_workers (id, team_id, cluster_id, name)
         values ($1,$1,'mig-cell','a'),($2,$2,'mig-cell','b')`,
        [workerA, workerB]
      )
      await pool.query(
        `insert into plane_hostnames (id, hostname, worker_id)
         values ($1,$3,$4),($2,$5,$6)`,
        [ids[0], ids[1], raw, workerA, canonical, workerB]
      )

      // Boot must survive legacy duplicates. The guarded schema migration
      // leaves the final unique index absent instead of failing the deploy.
      await expect(applySchema(pool)).resolves.toBeUndefined()
      expect(await hostnameUniqueIndexPresent(pool)).toBe(false)

      const before = await inspectHostnameMigration(pool)
      expect(before.ready).toBe(false)
      expect(before.duplicates[0]?.hostname).toBe(canonical)
      const blocked = await migrateHostnameUniqueness(pool)
      expect(blocked.status).toBe('blocked')
      expect(await hostnameUniqueIndexPresent(pool)).toBe(false)

      // The operator — not the migration — chooses which duplicate row must go.
      await pool.query('delete from plane_hostnames where id=$1', [ids[1]])
      const applied = await migrateHostnameUniqueness(pool)
      expect(applied.status).toBe('applied')
      expect(applied.before.updates).toEqual([
        { id: ids[0], workerId: workerA, from: raw, to: canonical },
      ])
      expect(applied.after.indexPresent).toBe(true)
      const stored = await pool.query('select hostname from plane_hostnames where id=$1', [ids[0]])
      expect(stored.rows[0]?.hostname).toBe(canonical)

      // Once installed, the database itself is the final defense.
      const violation = await pool
        .query('insert into plane_hostnames (id, hostname, worker_id) values ($1,$2,$3)', [
          `mig-h3-${suffix}`,
          canonical,
          workerB,
        ])
        .then(
          () => null,
          (error: unknown) => error
        )
      expect(violation).toMatchObject({ code: '23505' })
    } finally {
      await pool
        .query('delete from plane_hostnames where id = any($1::text[])', [ids])
        .catch(() => {})
      await pool
        .query('delete from plane_workers where id = any($1::text[])', [[workerA, workerB]])
        .catch(() => {})
      await pool
        .query(
          'create unique index if not exists plane_hostnames_hostname_unique on plane_hostnames(hostname)'
        )
        .catch(() => {})
      warn.mockRestore()
    }
  })

  it.each([
    {
      label: 'uppercase-only',
      raw: (suffix: string) => `UpPer-${suffix}.Example.COM`,
    },
    {
      label: 'trailing-dot-only',
      raw: (suffix: string) => `trail-${suffix}.example.com.`,
    },
    {
      label: 'unicode-idna',
      raw: (suffix: string) => `bücher-${suffix}.example.com`,
    },
  ])(
    'defers enforcement for a $label legacy row until the operator migration',
    async ({ label, raw }) => {
      const suffix = testSuffix()
      const testId = `shape-${label}-${suffix}`
      const input = raw(suffix)
      const canonical = normalizeHostname(input)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      let fixture: { id: string; worker: string } | null = null

      try {
        await applySchema(pool)
        warn.mockClear()
        await pool.query('drop index if exists plane_hostnames_hostname_unique')
        fixture = await insertLegacyHostname(testId, input)

        // There is no exact duplicate, but the row is not in canonical storage
        // form. Installing only a text exact-column unique index here would
        // falsely suggest that canonical uniqueness is enforced.
        await expect(applySchema(pool)).resolves.toBeUndefined()
        expect(await hostnameUniqueIndexPresent(pool)).toBe(false)
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(`non-canonical hostname row ${fixture.id}`)
        )

        const before = await inspectHostnameMigration(pool)
        expect(before.updates).toContainEqual({
          id: fixture.id,
          workerId: fixture.worker,
          from: input,
          to: canonical,
        })
        const applied = await migrateHostnameUniqueness(pool)
        expect(applied.status).toBe('applied')
        expect(applied.after.indexPresent).toBe(true)
        const stored = await pool.query('select hostname from plane_hostnames where id=$1', [
          fixture.id,
        ])
        expect(stored.rows[0]?.hostname).toBe(canonical)
      } finally {
        if (fixture) await cleanupLegacyHostname(fixture)
        warn.mockRestore()
      }
    }
  )

  it('warns when the exact global index already exists but representation updates remain', async () => {
    const suffix = testSuffix()
    const testId = `exact-index-${suffix}`
    const input = `Mixed-${suffix}.Example.com`
    const canonical = normalizeHostname(input)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let fixture: { id: string; worker: string } | null = null

    try {
      // Start with the exact-column index installed, as an upgraded deployment
      // may already have it from the older schema migration behavior.
      await applySchema(pool)
      expect(await hostnameUniqueIndexPresent(pool)).toBe(true)
      fixture = await insertLegacyHostname(testId, input)
      warn.mockClear()

      await expect(applySchema(pool)).resolves.toBeUndefined()
      expect(await hostnameUniqueIndexPresent(pool)).toBe(true)
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('hostname canonicalization migration required')
      )
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`non-canonical hostname row ${fixture.id}`)
      )

      const before = await inspectHostnameMigration(pool)
      expect(before.indexPresent).toBe(true)
      expect(before.updates).toContainEqual({
        id: fixture.id,
        workerId: fixture.worker,
        from: input,
        to: canonical,
      })
      const applied = await migrateHostnameUniqueness(pool)
      expect(applied.status).toBe('applied')
      expect(applied.after.updates).toEqual([])
      const stored = await pool.query('select hostname from plane_hostnames where id=$1', [
        fixture.id,
      ])
      expect(stored.rows[0]?.hostname).toBe(canonical)
    } finally {
      if (fixture) await cleanupLegacyHostname(fixture)
      warn.mockRestore()
    }
  })
})
