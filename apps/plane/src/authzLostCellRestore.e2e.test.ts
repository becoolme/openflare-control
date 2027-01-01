/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Authorization boundaries of the disaster-recovery mutations: scoped keys
 * reach only their own resource handler, while members and workload tokens
 * never reach either one.
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { MemoryContainerUploadStore } from './containerUploadStore.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'authz-lost-restore-admin-token-0123456789abcdef'
const CELL = 'authz-lost-restore-cell'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

type Headers = Record<string, string>
maybe('lost-cell restore authorization e2e', () => {
  let app: ReturnType<typeof createApp>
  let pool: Pool
  const admin: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const bearer = (token: string): Headers => ({
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  })
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`
  const team = `authz-lost-${suffix}`

  async function call(method: string, path: string, headers: Headers, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }

  async function ok(method: string, path: string, body?: unknown): Promise<any> {
    const res = await call(method, path, admin, body)
    expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBeLessThan(300)
    return res.body
  }

  async function key(scopes: string[]): Promise<Headers> {
    const created = await ok('POST', '/api/v1/api-keys', { label: scopes.join(' '), scopes })
    return bearer(created.data.key.token)
  }

  let deployerOtherTeam: Headers
  let viewer: Headers

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      signing: resolvePlaneSigningKey('authz-lost-restore-signing-secret-001'),
      secrets: createSecretsCipher('authz-lost-restore-secrets-key-00001'),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      containerUploadStore: new MemoryContainerUploadStore(),
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [CELL]
    )
    await ok('POST', '/api/v1/teams', { teamId: team, name: team })
    await ok('POST', '/api/v1/teams', { teamId: `${team}-other`, name: `${team}-other` })
    await ok('POST', `/api/v1/cells/${CELL}/workers`, { teamId: team, name: 'app' })
    const deployer = await ok('POST', '/api/v1/members', {
      login: `deployer-other-${suffix}`,
      teamId: `${team}-other`,
      role: 'deployer',
    })
    deployerOtherTeam = bearer(deployer.data.credential)
    const viewerMember = await ok('POST', '/api/v1/members', {
      login: `viewer-${suffix}`,
      teamId: team,
      role: 'viewer',
    })
    viewer = bearer(viewerMember.data.credential)
  })

  afterAll(async () => {
    await pool.end()
  })

  it('rejects members, worker tokens and non-write keys before either handler', async () => {
    const minted = await ok('POST', `/api/v1/cells/${CELL}/teams/${team}/workers/app/api-tokens`, {
      label: 'ci-lost-restore',
      scopes: ['logs:read', 'metrics:read', 'code:deploy'],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    })
    const declarePath = '/api/v1/cells/authz-missing-cell/declare-lost'
    const declareBody = {
      expectLastPollBefore: '2026-01-01T00:00:00.000Z',
      reason: 'authorization matrix',
    }
    const restorePath = `/api/v1/cells/${CELL}/teams/${team}/containers/migapp/restore-elsewhere`
    const restoreBody = {
      targetCellId: 'authz-other-cell',
      deploymentId: 'cd_authz',
      confirmDataLossSince: '2026-01-01T00:00:00.000Z',
      backups: [{ volumeId: 'vol_authz', backupId: 'vbk_authz', sha256: '0'.repeat(64) }],
    }
    const forbidden: [string, Headers][] = [
      ['deployer-other-team', deployerOtherTeam],
      ['viewer', viewer],
      ['worker-token', bearer(minted.data.token)],
      ['cells-read-key', await key(['cells:read'])],
      ['containers-read-key', await key(['containers:read'])],
      ['workers-write-key', await key(['workers:write'])],
    ]
    for (const [who, auth] of forbidden) {
      expect((await call('POST', declarePath, auth, declareBody)).status, `${who} declare`).toBe(
        403
      )
      expect((await call('POST', restorePath, auth, restoreBody)).status, `${who} restore`).toBe(
        403
      )
    }
  })

  it('admits exactly cells:write and containers:write keys to their handlers', async () => {
    // Neither fixture object exists, so admission is visible as the handler's
    // 404 rather than the authorizer's 403.
    const declarePath = '/api/v1/cells/authz-missing-cell/declare-lost'
    const restorePath = `/api/v1/cells/${CELL}/teams/${team}/containers/migapp/restore-elsewhere`
    expect(
      (
        await call('POST', declarePath, await key(['cells:write']), {
          expectLastPollBefore: '2026-01-01T00:00:00.000Z',
          reason: 'authorization matrix',
        })
      ).status
    ).toBe(404)
    expect(
      (
        await call('POST', restorePath, await key(['containers:write']), {
          targetCellId: 'authz-other-cell',
          deploymentId: 'cd_authz',
          confirmDataLossSince: '2026-01-01T00:00:00.000Z',
          backups: [{ volumeId: 'vol_authz', backupId: 'vbk_authz', sha256: '0'.repeat(64) }],
        })
      ).status
    ).toBe(404)
  })
})
