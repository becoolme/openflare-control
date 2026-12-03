/**
 * Fail-closed hostname write gate tests.
 *
 * These tests need genuinely empty/dirty plane_hostnames states, which the
 * shared scratch database cannot provide without coupling to other files.
 * Each test therefore rebuilds an isolated PostgreSQL schema (search_path)
 * from scratch, making the file order-independent both internally and
 * against the rest of the suite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool, type PoolClient } from 'pg'
import { applySchema } from './applySchema.js'
import { claimHostname, resetHostnameWriteGateForTests } from './hostnames.js'
import { hostnameUniqueIndexPresent, migrateHostnameUniqueness } from './hostnameMigration.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip

maybe('hostname write gate', () => {
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 18)
  const schema = `wg${suffix}`
  let adminPool: Pool
  let pool: Pool

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: url })
    await adminPool.query(`create schema ${schema}`)
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` })
  })
  afterAll(async () => {
    await pool.end()
    await adminPool.query(`drop schema if exists ${schema} cascade`).catch(() => {})
    await adminPool.end()
  })

  beforeEach(async () => {
    // Rebuild the schema contents so every test starts from the same clean,
    // fully migrated baseline regardless of what a previous test simulated.
    await adminPool.query(`drop schema if exists ${schema} cascade`)
    await adminPool.query(`create schema ${schema}`)
    resetHostnameWriteGateForTests()
    await applySchema(pool)
  })

  async function insertWorker(id: string) {
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name) values ($1,$1,'wg-cell',$1)`,
      [id]
    )
  }

  async function claim(workerId: string, hostname: string) {
    const client = await pool.connect()
    try {
      await client.query('begin')
      const result = await claimHostname(client, { workerId, hostname })
      await client.query('commit')
      return result
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  }

  async function claimOnClient(client: PoolClient, workerId: string, hostname: string) {
    return claimHostname(client, { workerId, hostname })
  }

  async function insertLegacyHostname(id: string, hostname: string, worker: string) {
    await pool.query('insert into plane_hostnames (id, hostname, worker_id) values ($1,$2,$3)', [
      id,
      hostname,
      worker,
    ])
  }

  it('installs the global unique index automatically on a clean table and enforces canonical uniqueness', async () => {
    // Requirement: a clean/empty table receives the final database defense
    // during schema application, with no operator migration needed.
    expect(await hostnameUniqueIndexPresent(pool)).toBe(true)

    await insertWorker('wg-a')
    await insertWorker('wg-b')
    const host = `claim-${suffix}.example.com`
    const first = await claim('wg-a', `CLAIM-${suffix}.Example.COM.`)
    expect(first.created).toBe(true)
    expect(first.hostname).toBe(host)

    // A second worker claiming the same canonical hostname hits the public
    // 409 contract.
    await expect(claim('wg-b', host)).rejects.toMatchObject({
      status: 409,
      errorCode: 'VRT_HOSTNAME_TAKEN',
    })

    // The index itself is the final defense even for writers bypassing the
    // claim path's advisory serialization.
    const violation = await pool
      .query('insert into plane_hostnames (id, hostname, worker_id) values ($1,$2,$3)', [
        'wg-direct-dupe',
        host,
        'wg-b',
      ])
      .then(
        () => null,
        (error: unknown) => error
      )
    expect(violation).toMatchObject({ code: '23505' })
  })

  it('fails closed with a typed 503 even on an empty table while the index is missing', async () => {
    await insertWorker('wg-a')
    await pool.query('drop index plane_hostnames_hostname_unique')

    await expect(claim('wg-a', `empty-${suffix}.example.com`)).rejects.toMatchObject({
      status: 503,
      errorCode: 'VRT_HOSTNAME_MIGRATION_REQUIRED',
    })
  })

  it('fails closed typed when a legacy non-canonical row exists without the index', async () => {
    await insertWorker('wg-a')
    await insertWorker('wg-b')
    await pool.query('drop index plane_hostnames_hostname_unique')
    // A pre-canonicalization row: invisible to the exact-match claim path,
    // yet DNS-equivalent to any canonical claim for the same name.
    await insertLegacyHostname('wg-legacy', `Legacy-${suffix}.Example.COM.`, 'wg-b')

    const attempt = claim('wg-a', `unrelated-${suffix}.example.com`)
    await expect(attempt).rejects.toMatchObject({
      status: 503,
      errorCode: 'VRT_HOSTNAME_MIGRATION_REQUIRED',
    })
    // No row may have been written for the refused claim.
    const written = await pool.query('select 1 from plane_hostnames where hostname=$1', [
      `unrelated-${suffix}.example.com`,
    ])
    expect(written.rowCount).toBe(0)

    // Read paths are unaffected by the write gate.
    const read = await pool.query('select hostname from plane_hostnames where id=$1', ['wg-legacy'])
    expect(read.rows[0]?.hostname).toBe(`Legacy-${suffix}.Example.COM.`)
  })

  it('fails closed typed when the exact index exists but canonicalization is incomplete', async () => {
    await insertWorker('wg-a')
    await insertWorker('wg-b')
    // Index stays installed, but a legacy row in non-canonical storage form
    // is invisible to exact-match claims: the dangerous intermediate state an
    // upgraded deployment can carry.
    await insertLegacyHostname('wg-legacy', `Mixed-${suffix}.Example.com`, 'wg-b')
    expect(await hostnameUniqueIndexPresent(pool)).toBe(true)

    await expect(claim('wg-a', `mixed-${suffix}.example.com`)).rejects.toMatchObject({
      status: 503,
      errorCode: 'VRT_HOSTNAME_MIGRATION_REQUIRED',
    })
  })

  it('resumes writes in the same process once the operator migration completes', async () => {
    await insertWorker('wg-a')
    await insertWorker('wg-b')
    await pool.query('drop index plane_hostnames_hostname_unique')
    const raw = `Resume-${suffix}.Example.COM.`
    const canonical = `resume-${suffix}.example.com`
    await insertLegacyHostname('wg-legacy', raw, 'wg-b')

    await expect(claim('wg-a', `after-${suffix}.example.com`)).rejects.toMatchObject({
      status: 503,
      errorCode: 'VRT_HOSTNAME_MIGRATION_REQUIRED',
    })

    const applied = await migrateHostnameUniqueness(pool)
    expect(applied.status).toBe('applied')
    expect(applied.after.indexPresent).toBe(true)

    // No cache reset here: the dirty verdict must not be cached, so the very
    // next write re-audits, observes the completed migration, and succeeds.
    const result = await claim('wg-a', `after-${suffix}.example.com`)
    expect(result.created).toBe(true)

    // The migration canonicalized the legacy representation in place.
    const stored = await pool.query('select hostname from plane_hostnames where id=$1', [
      'wg-legacy',
    ])
    expect(stored.rows[0]?.hostname).toBe(canonical)

    // And the previously invisible legacy row now blocks a cross-worker claim
    // of its DNS-equivalent canonical spelling through the normal 409 path.
    await expect(claim('wg-a', canonical)).rejects.toMatchObject({
      status: 409,
      errorCode: 'VRT_HOSTNAME_TAKEN',
    })
  })

  it('re-audits rather than caching probe failures or dirty verdicts', async () => {
    await insertWorker('wg-a')
    await insertWorker('wg-b')
    await insertLegacyHostname('wg-legacy', `Cache-${suffix}.Example.com`, 'wg-b')

    // Two consecutive refused writes prove the negative verdict is re-evaluated
    // every time rather than latched.
    await expect(claim('wg-a', `one-${suffix}.example.com`)).rejects.toMatchObject({
      errorCode: 'VRT_HOSTNAME_MIGRATION_REQUIRED',
    })
    await expect(claim('wg-a', `two-${suffix}.example.com`)).rejects.toMatchObject({
      errorCode: 'VRT_HOSTNAME_MIGRATION_REQUIRED',
    })

    const applied = await migrateHostnameUniqueness(pool)
    expect(applied.after.indexPresent).toBe(true)
    const result = await claim('wg-a', `one-${suffix}.example.com`)
    expect(result.created).toBe(true)
  })

  it('exposes the reset hook for simulated post-verdict regressions', async () => {
    // Documents the production cache contract: a clean verdict is latched for
    // the boot because legitimate writers cannot regress migration state.
    // Tests that simulate the regression must reset the hook explicitly.
    await insertWorker('wg-a')
    const first = await claim('wg-a', `latched-${suffix}.example.com`)
    expect(first.created).toBe(true)

    await pool.query('drop index plane_hostnames_hostname_unique')
    resetHostnameWriteGateForTests()
    await expect(claim('wg-a', `regressed-${suffix}.example.com`)).rejects.toMatchObject({
      status: 503,
      errorCode: 'VRT_HOSTNAME_MIGRATION_REQUIRED',
    })
  })

  it('maps the gate error through the transactional claim helper unchanged', async () => {
    // claimHostname runs inside caller transactions; confirm the typed error
    // propagates out of a client-managed transaction without being swallowed.
    await insertWorker('wg-a')
    await pool.query('drop index plane_hostnames_hostname_unique')
    const client = await pool.connect()
    try {
      await client.query('begin')
      await expect(claimOnClient(client, 'wg-a', `tx-${suffix}.example.com`)).rejects.toMatchObject(
        {
          status: 503,
          errorCode: 'VRT_HOSTNAME_MIGRATION_REQUIRED',
        }
      )
    } finally {
      await client.query('rollback').catch(() => {})
      client.release()
    }
  })
})
