/* eslint-disable @typescript-eslint/no-explicit-any -- JSON route assertions */
/**
 * Stable installation identity. The singleton row is deployment state carried
 * by the database itself: fresh installs mint it once, upgrades add it, and
 * every later boot/replica must keep returning the same value.
 */
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { applySchema } from './applySchema.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'installation-identity-admin-token'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

class MemoryBundles implements BundleStore {
  async put() {
    return { key: 'unused', sha256: '0'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('stable installation identity', () => {
  const schema = `installation_identity_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const auth = { authorization: `Bearer ${TOKEN}` }

  async function api(path: string, headers: Record<string, string> = auth) {
    const res = await app.request(path, { method: 'GET', headers })
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }

  async function mintKey(label: string, scopes: string[]): Promise<Record<string, string>> {
    const res = await app.request('/api/v1/api-keys', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ label, scopes }),
    })
    const body = (await res.json().catch(() => null)) as any
    expect(res.status).toBe(201)
    return { authorization: `Bearer ${body.data.key.token}` }
  }

  beforeAll(async () => {
    pool = new Pool({
      connectionString: url,
      options: '-c search_path=' + schema + ',public',
    })
    await pool.query('create schema ' + schema)
    // A fresh schema stands in for both a fresh install and an upgraded one:
    // bootstrapping the current schema must create the singleton without any
    // separate operator migration step.
    await applySchema(pool)
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('installation-identity-secrets-key-01'),
    })
  }, 60_000)

  afterAll(async () => {
    await pool.query('drop schema if exists ' + schema + ' cascade').catch(() => {})
    await pool.end()
  }, 60_000)

  it('is initialized once, survives concurrent boots and is immutable in the database', async () => {
    await Promise.all([applySchema(pool), applySchema(pool), applySchema(pool)])
    const first = await pool.query(
      'select installation_id::text as installation_id, created_at from plane_installation_identity'
    )
    expect(first.rows).toHaveLength(1)
    expect(first.rows[0]?.installation_id).toMatch(UUID)

    const before = first.rows[0]?.installation_id
    await applySchema(pool)
    const second = await pool.query(
      'select installation_id::text as installation_id, created_at from plane_installation_identity'
    )
    expect(second.rows).toHaveLength(1)
    expect(second.rows[0]?.installation_id).toBe(before)
    expect(second.rows[0]?.created_at).toEqual(first.rows[0]?.created_at)
    await expect(
      pool.query('insert into plane_installation_identity (id) values (2)')
    ).rejects.toMatchObject({ code: '23514' })

    await expect(
      pool.query(
        'update plane_installation_identity set installation_id=gen_random_uuid() where id=1'
      )
    ).rejects.toMatchObject({ code: '42501' })
    await expect(
      pool.query('delete from plane_installation_identity where id=1')
    ).rejects.toMatchObject({
      code: '42501',
    })
    await expect(pool.query('truncate plane_installation_identity')).rejects.toMatchObject({
      code: '42501',
    })
  })

  it('mints a different id for an independently bootstrapped installation', async () => {
    const otherSchema = `installation_identity_other_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
    const otherPool = new Pool({
      connectionString: url,
      options: '-c search_path=' + otherSchema + ',public',
    })
    try {
      await otherPool.query('create schema ' + otherSchema)
      await applySchema(otherPool)
      const [ours] = (
        await pool.query(
          'select installation_id::text as installation_id from plane_installation_identity'
        )
      ).rows
      const [theirs] = (
        await otherPool.query(
          'select installation_id::text as installation_id from plane_installation_identity'
        )
      ).rows
      expect(ours?.installation_id).toMatch(UUID)
      expect(theirs?.installation_id).toMatch(UUID)
      expect(theirs?.installation_id).not.toBe(ours?.installation_id)
    } finally {
      await otherPool.query('drop schema if exists ' + otherSchema + ' cascade').catch(() => {})
      await otherPool.end()
    }
  }, 60_000)

  it('is exposed as a read-only singleton with the same id on repeated reads', async () => {
    expect((await api('/api/v1/system/installation', {})).status).toBe(401)

    const one = await api('/api/v1/system/installation')
    expect(one.status, JSON.stringify(one.body)).toBe(200)
    expect(one.body.data.installationId).toMatch(UUID)
    expect(Date.parse(one.body.data.createdAt)).not.toBeNaN()

    const two = await api('/api/v1/system/installation')
    expect(two.status).toBe(200)
    expect(two.body.data).toEqual(one.body.data)

    const stored = await pool.query(
      'select installation_id::text as installation_id, created_at from plane_installation_identity where id=1'
    )
    expect(one.body.data.installationId).toBe(stored.rows[0]?.installation_id)
    expect(one.body.data.createdAt).toBe((stored.rows[0]?.created_at as Date).toISOString())
  })

  it('admits operator keys with system:read but not write-only or unrelated keys', async () => {
    const read = await mintKey('installation-identity-read', ['system:read'])
    const write = await mintKey('installation-identity-write', ['system:write'])
    const other = await mintKey('installation-identity-other', ['teams:read'])

    const admitted = await api('/api/v1/system/installation', read)
    expect(admitted.status, JSON.stringify(admitted.body)).toBe(200)
    expect(admitted.body.data.installationId).toMatch(UUID)
    expect((await api('/api/v1/system/installation', write)).status).toBe(403)
    expect((await api('/api/v1/system/installation', other)).status).toBe(403)
  })
})
