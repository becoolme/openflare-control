/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Team deletion serialization e2e (#1012): the DELETE transaction must take
 * the same advisory locks resource creation holds — the per-team worker
 * quota lock and the project catalog lock — so a creation in flight cannot
 * slip a row past the emptiness count. Proven directly: while a foreign
 * session holds either lock, the deletion cannot even complete.
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'team-deletion-lock-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('team deletion serialization', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('team-deletion-signing-secret-0123456789abcdef'),
      secrets: createSecretsCipher('team-deletion-secrets-key'),
    })
  })

  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  async function createTeam(tag: string): Promise<string> {
    const teamId = `team-del-${tag}-${suffix}`
    expect((await call('POST', '/api/v1/teams', { teamId, name: teamId })).status).toBe(201)
    return teamId
  }

  /**
   * Drive the locked-deletion dance directly: hold `lockKey` in a foreign
   * transaction, start the delete, prove it cannot settle, then release and
   * prove it completes. On unfixed code the delete never touches the lock, so
   * it settles while still held and the test fails at the first assertion.
   */
  async function expectDeletionBlockedBy(
    tag: string,
    lockKeyOf: (teamId: string) => string
  ): Promise<void> {
    const teamId = await createTeam(tag)
    const client = await pool.connect()
    try {
      await client.query('begin')
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
        lockKeyOf(teamId),
      ])
      let settled = false
      const pending = call('DELETE', `/api/v1/teams/${teamId}`).then((r) => {
        settled = true
        return r
      })
      await new Promise((resolve) => setTimeout(resolve, 1000))
      expect(settled).toBe(false)
      await client.query('rollback')
      const res = await pending
      expect(res.status).toBe(200)
    } finally {
      client.release()
    }
  }

  it('deletion cannot complete while the worker-quota lock is held (#1012)', async () => {
    await expectDeletionBlockedBy('wlock', (teamId) => `plane-worker-team:${teamId}`)
  })

  it('deletion cannot complete while the project catalog lock is held (#1012)', async () => {
    await expectDeletionBlockedBy('plock', (teamId) => `projects:${teamId}`)
  })

  it('deletion proceeds once the lock is released and the team is empty', async () => {
    const teamId = await createTeam('free')
    const client = await pool.connect()
    await client.query('begin')
    await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `plane-worker-team:${teamId}`,
    ])
    let settled = false
    const pending = call('DELETE', `/api/v1/teams/${teamId}`).then((r) => {
      settled = true
      return r
    })
    await new Promise((resolve) => setTimeout(resolve, 750))
    expect(settled).toBe(false)
    await client.query('rollback')
    client.release()
    const res = await pending
    expect(res.status).toBe(200)
    expect((await call('GET', `/api/v1/teams/${teamId}`)).status).toBe(404)
  })

  it('still refuses to delete a team with workers', async () => {
    const teamId = await createTeam('nonempty')
    const cell = `cell-del-${suffix}`
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/workers`, {
          teamId,
          name: 'blocking-worker',
          entrypoint: 'src/index.ts',
        })
      ).status
    ).toBe(201)
    const res = await call('DELETE', `/api/v1/teams/${teamId}`)
    expect(res.status).toBe(409)
    expect(res.body?.error?.code ?? res.body?.code).toBe('OF_TEAM_NOT_EMPTY')
  })
})
