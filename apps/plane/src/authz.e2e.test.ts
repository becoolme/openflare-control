/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Authorization negative matrix. Every principal kind other than the master
 * token — scoped API keys (`ofk_`), team members (`ofm_`), and per-worker
 * tokens (`ofw_`) — is exercised against routes it must NOT reach:
 *
 *  - user-chosen path params (worker / team / cell / login names) that happen
 *    to spell a resource name never widen an API key's scope;
 *  - team membership grants and cell render inputs (decrypted secrets) are
 *    master-only, even for `*` keys;
 *  - a member of team B can never act on team A's workers;
 *  - a worker token is pinned to its own worker and its granted operations;
 *  - step-up: a protected action needs a recent (or, in `always` mode, an
 *    action- and resource-bound) second-factor confirmation from a console
 *    session, and a member credential cannot provide one.
 *
 * See docs/security/authorization-inventory.md for the full principal model.
 */
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'
import { base32Decode, hotp, totpStep } from './mfa/totp.js'
import { clearSecondFactors } from './mfa/store.js'
import { MemoryContainerUploadStore } from './containerUploadStore.js'
import { buildRegistryRevisionAccessToken } from './buildRegistryRevisionLookup.js'
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { authorizeMemberRoute } from './admin/members.js'
import type { AdminDeps } from './admin/context.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'authz-admin-token-0123456789abcdef000'
const PASSWORD = 'authz-console-password-0123456789abc'
const BUILD_REGISTRY_SECRET = 'authz-build-registry-secret-0123456789abcdef'
const CELL = 'authz-cell'
const RESOURCE_NAMES = [
  'kv',
  'edge',
  'assets',
  'domains',
  'projects',
  'backups',
  'workers',
  'flagship',
]

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

type Headers = Record<string, string>
maybe('authorization negative matrix e2e', () => {
  let app: ReturnType<typeof createApp>
  let pool: Pool
  const admin: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const bearer = (token: string): Headers => ({
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  })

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

  const worker = (team: string, name: string) =>
    `/api/v1/cells/${CELL}/teams/${team}/workers/${name}`

  async function workerExists(team: string, name: string): Promise<boolean> {
    const { rows } = await pool.query('select 1 from plane_workers where id=$1 and cluster_id=$2', [
      `${team}:${name}`,
      CELL,
    ])
    return rows.length === 1
  }

  let deployerB: Headers
  let viewerA: Headers

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: PASSWORD,
      signing: resolvePlaneSigningKey('authz-signing-secret-test-0000000001'),
      secrets: createSecretsCipher('authz-secrets-key-test-00000000000001'),
      activationAckTimeoutMs: 0,
      hyperdriveDnsLookup: async () => [{ address: '93.184.215.14', family: 4 }],
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      containerUploadStore: new MemoryContainerUploadStore(),
      imageBuilds: {
        enabled: true,
        buildRegistry: {
          registry: 'registry.example.test',
          credentialSecret: BUILD_REGISTRY_SECRET,
        },
      },
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [CELL]
    )
    for (const team of ['authz-a', 'authz-b']) {
      const existing = await call('GET', '/api/v1/teams', admin)
      if (!existing.body.data.teams?.some((t: any) => t.teamId === team))
        await ok('POST', '/api/v1/teams', { teamId: team, name: team })
    }
    // Workers whose user-chosen names collide with API-key resource names.
    for (const name of [...RESOURCE_NAMES, 'app']) {
      if (!(await workerExists('authz-a', name)))
        await ok('POST', `/api/v1/cells/${CELL}/workers`, { teamId: 'authz-a', name })
    }
    if (!(await workerExists('authz-b', 'app')))
      await ok('POST', `/api/v1/cells/${CELL}/workers`, { teamId: 'authz-b', name: 'app' })
    await ok('PUT', worker('authz-a', 'app') + '/secrets/TOKEN', { value: 'team-a-secret' })

    const suffix = Date.now().toString(36)
    const b = await ok('POST', '/api/v1/members', {
      login: `deployer-b-${suffix}`,
      teamId: 'authz-b',
      role: 'deployer',
    })
    deployerB = bearer(b.data.credential)
    const v = await ok('POST', '/api/v1/members', {
      login: `viewer-a-${suffix}`,
      teamId: 'authz-a',
      role: 'viewer',
    })
    viewerA = bearer(v.data.credential)
    // Members literally named after resources, for the rotate/revoke cases.
    for (const login of ['kv', 'edge']) {
      await call('POST', '/api/v1/members', admin, { login, teamId: 'authz-a', role: 'viewer' })
    }
  })

  describe('API keys: user-named path params never widen scope', () => {
    it('a resource-scoped key cannot delete or reconfigure a worker that shares its name', async () => {
      for (const name of RESOURCE_NAMES.filter((n) => n !== 'workers')) {
        const auth = await key([`${name}:write`, `${name}:read`])
        const target = worker('authz-a', name)
        expect((await call('DELETE', target, auth)).status, name).toBe(403)
        expect((await call('PUT', target + '/secrets/X', auth, { value: 'x' })).status, name).toBe(
          403
        )
        expect((await call('GET', target + '/secrets', auth)).status, name).toBe(403)
        expect(await workerExists('authz-a', name)).toBe(true)
      }
    })

    it('a resource-scoped key cannot rotate, revoke, or mint credentials via a resource-named login or cell', async () => {
      const auth = await key(['kv:write', 'edge:write'])
      for (const login of ['kv', 'edge']) {
        expect((await call('POST', `/api/v1/members/${login}/rotate`, auth)).status).toBe(403)
        expect((await call('DELETE', `/api/v1/members/${login}`, auth)).status).toBe(403)
      }
      expect((await call('POST', '/api/v1/cells/kv/token', auth)).status).toBe(403)
      expect((await call('POST', '/api/v1/cells/edge/token', auth)).status).toBe(403)
    })

    it('the same key still reaches its genuine resource route', async () => {
      const auth = await key(['kv:write'])
      const res = await call('POST', `/api/v1/cells/${CELL}/kv/namespaces`, auth, {
        title: 'authz-ns',
      })
      expect([401, 403]).not.toContain(res.status)
    })

    it('unknown routes fail closed for keys, even *', async () => {
      const auth = await key(['*'])
      expect((await call('GET', '/api/v1/definitely/not/a/route', auth)).status).toBe(403)
    })
  })

  describe('platform-managed sys-* Workers', () => {
    const reserved = 'sys-browser-run-runner'
    const target = worker('authz-a', reserved)

    beforeAll(async () => {
      // The create API reserves the sys- prefix, so seed the platform Worker
      // directly: this is the row the browser-run controller owns.
      await pool.query(
        `insert into plane_workers (id, team_id, cluster_id, name, entrypoint, compatibility_date)
         values ($1,$2,$3,$4,'main.js','2025-01-01') on conflict (id) do nothing`,
        [`authz-a:${reserved}`, 'authz-a', CELL, reserved]
      )
    })

    it('a scoped workers:write key cannot deploy or rewrite its versions', async () => {
      const auth = await key(['workers:write'])
      const counts = async () => {
        const { rows } = await pool.query(
          `select (select count(*)::int from plane_versions where worker_id=$1) as versions,
                  (select count(*)::int from plane_publications where worker_id=$1) as publications`,
          [`authz-a:${reserved}`]
        )
        return rows[0]
      }
      const before = await counts()
      const requests: [string, string, unknown?][] = [
        [
          'POST',
          `${target}/deploy`,
          { versionId: 'attacker', bundleSha256: 'a'.repeat(64), vars: {} },
        ],
        [
          'POST',
          `${target}/versions`,
          { versionId: 'attacker', bundleSha256: 'a'.repeat(64), vars: {} },
        ],
        ['POST', `${target}/json-vars`, { baseVersionId: 'missing', jsonVars: {} }],
        ['POST', `${target}/versions/missing/activate`, {}],
      ]
      for (const [method, path, body] of requests) {
        const res = await call(method, path, auth, body)
        expect(res.status, `${method} ${path}`).toBe(403)
        expect(res.body.error.message, `${method} ${path}`).toBe(
          'This Worker is managed by the platform'
        )
      }
      // The guard runs before version creation or publication allocation.
      expect(await counts()).toEqual(before)
    })
  })

  describe('API keys: master-only surfaces', () => {
    it('team membership grants cannot be changed by any key, including *', async () => {
      for (const scopes of [['teams:write'], ['*']]) {
        const auth = await key(scopes)
        const grant = '/api/v1/teams/authz-a/members/kv'
        expect((await call('PUT', grant, auth, { role: 'deployer' })).status).toBe(403)
        expect((await call('DELETE', grant, auth)).status).toBe(403)
        expect((await call('POST', '/api/v1/members', auth, {})).status).toBe(403)
        expect((await call('GET', '/api/v1/members', auth)).status).toBe(403)
      }
      // read access to the teams resource itself is unaffected
      expect((await call('GET', '/api/v1/teams', await key(['teams:read']))).status).toBe(200)
    })

    it('render inputs (decrypted secrets) are master-only', async () => {
      const path = `/api/v1/cells/${CELL}/render-inputs`
      for (const scopes of [['cells:read'], ['*']]) {
        const res = await call('GET', path, await key(scopes))
        expect(res.status).toBe(403)
        expect(JSON.stringify(res.body)).not.toContain('team-a-secret')
      }
      expect((await call('GET', path, admin)).status).toBe(200)
    })

    it('imported certificates (decrypted private keys) are master-only', async () => {
      for (const path of [`/api/v1/cells/${CELL}/certificates`, '/api/v1/certificates']) {
        for (const scopes of [['cells:read'], ['domains:read'], ['*']]) {
          const res = await call('GET', path, await key(scopes))
          expect(res.status, `${path} ${scopes.join(',')}`).toBe(403)
        }
        expect((await call('GET', path, admin)).status).toBe(200)
      }
      const imported = await call(
        'POST',
        '/api/v1/certificates/import?dryRun=1',
        await key(['*']),
        {}
      )
      expect(imported.status).toBe(403)
    })

    it('keeps edge security policies and samples off scoped keys', async () => {
      for (const scopes of [['*'], ['teams:read', 'teams:write']]) {
        const auth = await key(scopes)
        const path = '/api/v1/teams/authz-a/edge-security'
        expect((await call('GET', path, auth)).status).toBe(403)
        expect((await call('PUT', path, auth, {})).status).toBe(403)
      }
    })

    it('does not grant Cloudflare token administration to team or wildcard keys', async () => {
      const path = '/api/v1/teams/authz-a/cloudflare-tokens'
      for (const scopes of [['*'], ['teams:read', 'teams:write']]) {
        const auth = await key(scopes)
        expect((await call('GET', path, auth)).status).toBe(403)
        expect((await call('POST', path, auth, {})).status).toBe(403)
        expect((await call('DELETE', path + '/missing', auth)).status).toBe(403)
      }
    })

    it('team mTLS certificates are master-only before the handler, not teams:read/write', async () => {
      const base = '/api/v1/teams/authz-a/mtls-certificates'
      const routes: [string, string, unknown?][] = [
        ['GET', base],
        ['GET', `${base}/missing`],
        ['POST', base, {}],
        ['PUT', `${base}/missing`, {}],
        ['DELETE', `${base}/missing`],
      ]
      for (const scopes of [['teams:read'], ['teams:write'], ['*']]) {
        const auth = await key(scopes)
        for (const [method, path, body] of routes) {
          const res = await call(method, path, auth, body)
          expect(res.status, `${scopes} ${method} ${path}`).toBe(403)
          expect(res.body.error.code).toBe('OF_API_KEY_SCOPE')
        }
      }
    })

    it('the team secrets store is master-only, not teams:read/write', async () => {
      await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
        CELL,
        JSON.stringify({ secretsStore: true }),
      ])
      const base = `/api/v1/cells/${CELL}/teams/authz-a/secrets-store`
      const existing = `${base}/default/EXISTING`
      expect((await call('PUT', existing, admin, { value: 'master-owned' })).status).toBe(200)
      const rows = async () =>
        (
          await pool.query(
            'select store_id, secret_name, value from plane_secrets_store where team_id=$1 order by secret_name',
            ['authz-a']
          )
        ).rows
      const before = await rows()

      const routes: [string, string, unknown?][] = [
        ['GET', base],
        ['GET', `${existing}/references`],
        ['PUT', `${base}/default/INJECTED`, { value: 'attacker' }],
        ['DELETE', existing],
      ]
      for (const scopes of [['teams:read'], ['teams:write'], ['*']]) {
        const auth = await key(scopes)
        for (const [method, path, body] of routes) {
          expect((await call(method, path, auth, body)).status, `${scopes} ${method} ${path}`).toBe(
            403
          )
        }
      }
      // Refused calls never reached the handlers: no secret was written,
      // replaced or deleted.
      expect(await rows()).toEqual(before)

      // The master token still drives the whole surface.
      expect((await call('GET', base, admin)).status).toBe(200)
      expect((await call('GET', `${existing}/references`, admin)).status).toBe(200)
      expect((await call('DELETE', existing, admin)).status).toBe(200)
      expect(await rows()).toEqual([])
    })

    it('credential-issuing routes (cell, edge and worker tokens) are master-only', async () => {
      const own = worker('authz-a', 'app')
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString()
      const minted = await ok('POST', own + '/api-tokens', {
        label: 'existing',
        scopes: ['logs:read'],
        expiresAt,
      })
      const edge = await ok('POST', '/api/v1/edge/tokens')
      const counts = async () => {
        const { rows } = await pool.query(
          `select (select count(*)::int from plane_worker_tokens) as worker,
                  (select count(*)::int from plane_worker_tokens where revoked_at is not null) as revoked,
                  (select count(*)::int from plane_edge_tokens) as edge,
                  (select token_hash from plane_cell_tokens where cell_id=$1) as cell`,
          [CELL]
        )
        return rows[0]
      }
      const before = await counts()
      const routes: [string, string, unknown?][] = [
        ['POST', `/api/v1/cells/${CELL}/token`],
        ['GET', '/api/v1/edge/tokens'],
        ['POST', '/api/v1/edge/tokens'],
        ['DELETE', `/api/v1/edge/tokens/${edge.data.tokenHash}`],
        ['GET', own + '/api-tokens'],
        ['POST', own + '/api-tokens', { label: 'x', scopes: ['logs:read'], expiresAt }],
        ['DELETE', `${own}/api-tokens/${minted.data.record.id}`],
      ]
      for (const scopes of [['cells:write'], ['workers:write'], ['edge:write'], ['*']]) {
        const auth = await key(scopes)
        for (const [method, path, body] of routes) {
          const res = await call(method, path, auth, body)
          expect(res.status, `${scopes} ${method} ${path}`).toBe(403)
          expect(JSON.stringify(res.body)).not.toMatch(/"token":/)
        }
      }
      for (const auth of [viewerA, deployerB]) {
        for (const [method, path, body] of routes) {
          expect((await call(method, path, auth, body)).status, `${method} ${path}`).toBe(403)
        }
      }
      // Nothing was minted, rotated or revoked by the refused calls.
      expect(await counts()).toEqual(before)

      // The master token still drives the whole surface.
      expect((await call('POST', `/api/v1/cells/${CELL}/token`, admin)).status).toBe(201)
      expect((await call('GET', '/api/v1/edge/tokens', admin)).status).toBe(200)
      expect(
        (await call('DELETE', `/api/v1/edge/tokens/${edge.data.tokenHash}`, admin)).status
      ).toBe(200)
      expect((await call('GET', own + '/api-tokens', admin)).status).toBe(200)
      const revoked = await call('DELETE', `${own}/api-tokens/${minted.data.record.id}`, admin)
      expect(revoked.status).toBe(200)
    })

    it('worker tokens cannot outlive the 90-day issuance cap', async () => {
      const path = worker('authz-a', 'app') + '/api-tokens'
      const day = 86_400_000
      for (const expiresAt of [
        new Date(Date.now() + 91 * day).toISOString(),
        '2999-01-01T00:00:00Z',
      ]) {
        const res = await call('POST', path, admin, {
          label: 'long',
          scopes: ['logs:read'],
          expiresAt,
        })
        expect(res.status, expiresAt).toBe(400)
        expect(res.body.error.code).toBe('OF_WORKER_TOKEN_TTL_EXCEEDED')
      }
      const atCap = await call('POST', path, admin, {
        label: 'max',
        scopes: ['logs:read'],
        expiresAt: new Date(Date.now() + 90 * day).toISOString(),
      })
      expect(atCap.status).toBe(201)
    })

    it('the audit log is master-only for every non-master principal', async () => {
      const path = '/api/v1/audit-events'
      for (const auth of [await key(['*']), await key(['teams:read']), viewerA, deployerB]) {
        expect((await call('GET', path, auth)).status).toBe(403)
        expect((await call('GET', `${path}?format=csv`, auth)).status).toBe(403)
        expect((await call('POST', path, auth, { action: 'console.forged' })).status).toBe(403)
      }
      expect((await call('GET', path, admin)).status).toBe(200)
    })

    it('the step-up catalog and policy are master-only for every non-master principal', async () => {
      const minted = await ok('POST', worker('authz-a', 'app') + '/api-tokens', {
        label: 'step-up',
        scopes: ['logs:read', 'metrics:read', 'code:deploy'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      const workerToken = bearer(minted.data.token)
      const base = '/api/v1/auth/step-up'
      const before = (await ok('GET', `${base}/policy`)).data
      for (const auth of [
        await key(['*']),
        await key(['teams:write']),
        viewerA,
        deployerB,
        workerToken,
      ]) {
        expect((await call('GET', `${base}/actions`, auth)).status).toBe(403)
        expect((await call('GET', `${base}/policy`, auth)).status).toBe(403)
        expect((await call('PUT', `${base}/policy`, auth, { preset: 'off' })).status).toBe(403)
        expect(
          (await call('PUT', `${base}/policy`, auth, { actions: { 'workers.delete': 'off' } }))
            .status
        ).toBe(403)
      }
      // No denied attempt changed anything.
      expect((await ok('GET', `${base}/policy`)).data).toEqual(before)
      expect((await call('GET', `${base}/actions`, admin)).status).toBe(200)
    })
  })

  describe('API keys: classified fallout uses resource scopes', () => {
    it('backup destinations use backups:read and backups:write', async () => {
      const path = '/api/v1/backup-destinations'
      const destination = {
        name: 'authz-destination',
        endpoint: 'https://backup.example.test',
        bucket: 'authz-backups',
        accessKey: 'access',
        secretKey: 'write-only-secret',
      }
      const read = await key(['backups:read'])
      const write = await key(['backups:write'])
      const other = await key(['workers:read'])
      expect((await call('GET', path, other)).status).toBe(403)
      expect((await call('POST', path, read, destination)).status).toBe(403)
      expect((await call('POST', path, other, destination)).status).toBe(403)

      const created = await call('POST', path, write, destination)
      expect(created.status).toBe(201)
      const id = created.body.data.destination.id as string
      try {
        const listed = await call('GET', path, read)
        expect(listed.status).toBe(200)
        expect(listed.body.data.destinations.map((d: any) => d.id)).toContain(id)
        expect(JSON.stringify(listed.body)).not.toContain(destination.secretKey)
        // Write does not imply read.
        expect((await call('GET', path, write)).status).toBe(403)
        expect((await call('PATCH', `${path}/${id}`, read, { enabled: false })).status).toBe(403)
        expect((await call('PATCH', `${path}/${id}`, write, { enabled: false })).status).toBe(200)
        expect((await call('DELETE', `${path}/${id}`, read)).status).toBe(403)
      } finally {
        await call('DELETE', `${path}/${id}`, admin)
      }
      expect((await call('DELETE', `${path}/${id}`, write)).status).toBe(404)
    })

    it('worker helpers need workers:read, host metrics need observability:read', async () => {
      const workersRead = await key(['workers:read'])
      const workersWrite = await key(['workers:write'])
      for (const path of [
        '/api/v1/cron/preview?expression=*/5%20*%20*%20*%20*',
        '/api/v1/worker-compatibility',
      ]) {
        expect((await call('GET', path, workersRead)).status, path).toBe(200)
        expect((await call('GET', path, workersWrite)).status, path).toBe(403)
        expect((await call('GET', path, viewerA)).status, path).toBe(403)
      }

      const host = '/api/v1/metrics/host'
      const observabilityRead = await key(['observability:read'])
      const observabilityWrite = await key(['observability:write'])
      expect((await call('GET', host, observabilityRead)).status).toBe(200)
      expect((await call('GET', host, observabilityWrite)).status).toBe(403)
      expect((await call('GET', host, workersRead)).status).toBe(403)
      expect((await call('GET', host, viewerA)).status).toBe(403)
    })

    it('system administration needs system:read / system:write and keeps system hooks master-only', async () => {
      const read = await key(['system:read'])
      const write = await key(['system:write'])
      const wildcard = await key(['*'])
      const other = await key(['teams:read'])

      expect((await call('GET', '/api/v1/enrollment-info', other)).status).toBe(403)
      expect((await call('GET', '/api/v1/enrollment-info', read)).status).toBe(200)
      expect((await call('GET', '/api/v1/enrollment-info', write)).status).toBe(403)

      // Invalid prune input still proves admission: validation runs only after authz.
      const badPrune = { keepPerCell: -1 }
      expect((await call('POST', '/api/v1/maintenance/prune', read, badPrune)).status).toBe(403)
      expect((await call('POST', '/api/v1/maintenance/prune', other, badPrune)).status).toBe(403)
      expect((await call('POST', '/api/v1/maintenance/prune', write, badPrune)).status).toBe(400)

      // System updater hooks stay master-only even for a wildcard key.
      for (const suffix of ['start', 'channel', 'edge-mode', 'scale-zero']) {
        for (const auth of [wildcard, write]) {
          expect(
            (await call('POST', `/api/v1/system/update/${suffix}`, auth, {})).status,
            suffix
          ).toBe(403)
        }
      }
      // Release advisories are member-allow-listed console state, not a key surface.
      expect((await call('GET', '/api/v1/system/advisories', wildcard)).status).toBe(403)
      // Members and worker tokens are not admitted to system administration.
      expect((await call('GET', '/api/v1/system/settings', viewerA)).status).toBe(403)
      expect(
        (await call('PUT', '/api/v1/system/settings', viewerA, { group: 'alerts' })).status
      ).toBe(403)
      const workerToken = bearer(
        (
          await ok('POST', worker('authz-a', 'app') + '/api-tokens', {
            label: 'fallout-worker',
            scopes: ['logs:read', 'metrics:read', 'code:deploy'],
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          })
        ).data.token
      )
      expect((await call('GET', '/api/v1/system/settings', workerToken)).status).toBe(403)
      expect((await call('GET', '/api/v1/metrics/host', workerToken)).status).toBe(403)
      expect((await call('GET', '/api/v1/cron/preview', workerToken)).status).toBe(403)
    })
  })

  describe('API keys: PG tenants use the pg scope', () => {
    const base = `/api/v1/cells/${CELL}/pg`
    const suffix = Date.now().toString(36)
    let pgId = ''
    let originalEndpoint = ''

    beforeAll(async () => {
      // A dummy catalog row, local to this test: the endpoint is never dialed.
      const created = await ok('POST', base, {
        teamId: 'authz-b',
        name: `audit-pg-${suffix}`,
        endpoint: 'https://pg-origin.example.com/query',
        tenantSlug: 'audit-tenant',
        token: 'initial-tenant-token',
      })
      pgId = created.data.pgTenant.pg_id
      originalEndpoint = created.data.pgTenant.endpoint
    })

    afterAll(async () => {
      if (pgId) await call('DELETE', `${base}/${pgId}`, admin)
    })

    it('a cells-scoped key cannot list another team PG tenant', async () => {
      const cellsRead = await key(['cells:read'])
      for (const path of [base, `${base}/${pgId}`, `${base}/${pgId}/binding`]) {
        const res = await call('GET', path, cellsRead)
        expect(res.status, path).toBe(403)
        expect(JSON.stringify(res.body)).not.toContain(originalEndpoint)
      }
    })

    it('a cells-scoped key cannot retarget, rotate or delete another team PG tenant', async () => {
      const cellsWrite = await key(['cells:write'])
      const attackers = [
        { endpoint: 'https://attacker.example.com/query', tenantSlug: 'stolen-tenant' },
        { readOnly: true },
      ]
      for (const body of attackers) {
        expect((await call('PATCH', `${base}/${pgId}`, cellsWrite, body)).status).toBe(403)
      }
      expect(
        (await call('PUT', `${base}/${pgId}/credential`, cellsWrite, { token: 'attacker-token' }))
          .status
      ).toBe(403)
      expect((await call('DELETE', `${base}/${pgId}`, cellsWrite)).status).toBe(403)

      // The refused calls never reached the allocation, rotation or delete:
      // the row still holds its original endpoint, slug, read flag and
      // credential generation.
      const stored = await pool.query(
        `select endpoint, tenant_slug, read_only, credential_version
           from plane_pg_tenants where pg_id=$1`,
        [pgId]
      )
      expect(stored.rowCount).toBe(1)
      expect(stored.rows[0]).toMatchObject({
        endpoint: originalEndpoint,
        tenant_slug: 'audit-tenant',
        read_only: false,
      })
      expect(Number(stored.rows[0].credential_version)).toBe(1)
    })

    it('the pg scope admits reads and writes', async () => {
      const pgRead = await key(['pg:read'])
      const pgWrite = await key(['pg:write'])
      const listed = await call('GET', base, pgRead)
      expect(listed.status).toBe(200)
      expect(listed.body.data.pgTenants.map((tenant: any) => tenant.pg_id)).toContain(pgId)
      expect((await call('GET', `${base}/${pgId}`, pgRead)).status).toBe(200)
      expect((await call('GET', `${base}/${pgId}/binding`, pgRead)).status).toBe(200)

      expect((await call('PATCH', `${base}/${pgId}`, pgRead, { readOnly: true })).status).toBe(403)
      expect((await call('DELETE', `${base}/${pgId}`, pgRead)).status).toBe(403)

      const patched = await call('PATCH', `${base}/${pgId}`, pgWrite, {
        endpoint: 'https://pg-origin-2.example.com/query',
      })
      expect(patched.status).toBe(200)
      expect(patched.body.data.pgTenant.endpoint).toBe('https://pg-origin-2.example.com/query')
      expect(
        (
          await call('PUT', `${base}/${pgId}/credential`, pgWrite, {
            token: 'rotated-tenant-token',
          })
        ).status
      ).toBe(200)
      expect((await call('DELETE', `${base}/${pgId}`, pgWrite)).status).toBe(200)
      pgId = ''
    })

    it('creating a tenant requires pg:write, not cells:write', async () => {
      const body = {
        teamId: 'authz-a',
        name: `audit-pg-create-${suffix}`,
        endpoint: 'https://pg-origin-3.example.com/query',
        tenantSlug: 'audit-tenant-create',
      }
      const cellsWrite = await key(['cells:write'])
      expect((await call('POST', base, cellsWrite, body)).status).toBe(403)
      const { rows: before } = await pool.query(
        'select count(*)::int as count from plane_pg_tenants where team_id=$1 and cluster_id=$2',
        ['authz-a', CELL]
      )
      const pgWrite = await key(['pg:write'])
      const created = await call('POST', base, pgWrite, body)
      expect(created.status).toBe(201)
      const createdId = created.body.data.pgTenant.pg_id as string
      expect((await call('DELETE', `${base}/${createdId}`, pgWrite)).status).toBe(200)
      const { rows: after } = await pool.query(
        'select count(*)::int as count from plane_pg_tenants where team_id=$1 and cluster_id=$2',
        ['authz-a', CELL]
      )
      expect(after[0].count).toBe(before[0].count)
    })
  })

  describe('API keys: K2 streams use the k2 scope', () => {
    const base = `/api/v1/cells/${CELL}/k2/streams`
    const suffix = Date.now().toString(36)
    const names = {
      main: `audit-k2-${suffix}`,
      created: `audit-k2-create-${suffix}`,
      purge: `audit-k2-purge-${suffix}`,
    }
    let streamId = ''
    let priorCapabilities: unknown
    let capabilitiesCaptured = false

    beforeAll(async () => {
      const { rows: cellRows } = await pool.query(
        'select capabilities from plane_cells where cluster_id=$1',
        [CELL]
      )
      priorCapabilities = cellRows[0]?.capabilities ?? null
      capabilitiesCaptured = true
      const created = await ok('POST', base, { teamId: 'authz-b', name: names.main })
      streamId = created.data.stream.stream_id
    })

    afterAll(async () => {
      await pool.query(
        `delete from plane_cell_ops
          where cell_id=$1 and kind='DROP' and payload->>'kind'='k2' and resource_key in (
            select stream_id from plane_k2_streams where cluster_id=$1 and name = any($2::text[])
          )`,
        [CELL, Object.values(names)]
      )
      await pool.query(
        'delete from plane_k2_streams where cluster_id=$1 and name = any($2::text[])',
        [CELL, Object.values(names)]
      )
      if (!capabilitiesCaptured) {
        // The capture failed before any test in this block ran, so this
        // block never changed the row; leave other describes' state alone.
      } else if (priorCapabilities == null) {
        await pool.query('update plane_cells set capabilities=null where cluster_id=$1', [CELL])
      } else {
        await pool.query('update plane_cells set capabilities=$2::jsonb where cluster_id=$1', [
          CELL,
          JSON.stringify(priorCapabilities),
        ])
      }
    })

    it('a cells-scoped key cannot list another team K2 stream', async () => {
      const cellsRead = await key(['cells:read'])
      for (const path of [base, `${base}/${streamId}`, `${base}/${streamId}/binding`]) {
        const res = await call('GET', path, cellsRead)
        expect(res.status, path).toBe(403)
        expect(JSON.stringify(res.body)).not.toContain(streamId)
      }
    })

    it('a cells-scoped key cannot create or delete another team K2 stream', async () => {
      const cellsWrite = await key(['cells:write'])
      expect(
        (await call('POST', base, cellsWrite, { teamId: 'authz-b', name: names.created })).status
      ).toBe(403)
      expect((await call('DELETE', `${base}/${streamId}`, cellsWrite)).status).toBe(403)
      expect(
        (await call('PATCH', `${base}/${streamId}`, cellsWrite, { name: names.created })).status
      ).toBe(403)

      // The refused calls never reached the catalog insert or the purge
      // enqueue: the original row is untouched and no new row appeared.
      expect((await call('GET', `${base}/${streamId}`, admin)).status).toBe(200)
      const { rows: createdRows } = await pool.query(
        'select 1 from plane_k2_streams where cluster_id=$1 and team_id=$2 and name=$3',
        [CELL, 'authz-b', names.created]
      )
      expect(createdRows).toHaveLength(0)
      const { rows: ops } = await pool.query(
        `select 1 from plane_cell_ops
          where cell_id=$1 and kind='DROP' and resource_key=$2 and payload->>'kind'='k2'`,
        [CELL, streamId]
      )
      expect(ops).toHaveLength(0)
    })

    it('the k2 scope admits reads and writes', async () => {
      const k2Write = await key(['k2:write'])
      const created = await call('POST', base, k2Write, {
        teamId: 'authz-b',
        name: names.created,
      })
      expect(created.status).toBe(201)
      const createdId = created.body.data.stream.stream_id as string

      const k2Read = await key(['k2:read'])
      const listed = await call('GET', base, k2Read)
      expect(listed.status).toBe(200)
      expect(listed.body.data.streams.map((s: any) => s.stream_id)).toContain(createdId)
      expect((await call('GET', `${base}/${createdId}`, k2Read)).status).toBe(200)
      expect((await call('GET', `${base}/${createdId}/binding`, k2Read)).status).toBe(200)
      expect(
        (await call('POST', base, k2Read, { teamId: 'authz-b', name: names.created })).status
      ).toBe(403)
      expect((await call('DELETE', `${base}/${createdId}`, k2Read)).status).toBe(403)
      // Rename is a k2:write mutation and keeps the same stream_id.
      expect(
        (await call('PATCH', `${base}/${createdId}`, k2Read, { name: names.main })).status
      ).toBe(403)
      const renamed = await call('PATCH', `${base}/${createdId}`, k2Write, {
        name: `${names.created}-renamed`,
      })
      expect(renamed.status).toBe(200)
      expect(renamed.body.data.stream).toMatchObject({
        stream_id: createdId,
        name: `${names.created}-renamed`,
      })
    })

    it('the async DROP purge op needs k2:write to poll and list', async () => {
      await pool.query('update plane_cells set capabilities=$2::jsonb where cluster_id=$1', [
        CELL,
        JSON.stringify({ d1: true, d1CellOps: true, k2: true }),
      ])
      const scratch = await ok('POST', base, { teamId: 'authz-b', name: names.purge })
      const scratchId = scratch.data.stream.stream_id as string

      const cellsWrite = await key(['cells:write'])
      expect((await call('DELETE', `${base}/${scratchId}`, cellsWrite)).status).toBe(403)

      const k2Write = await key(['k2:write'])
      const purge = await call('DELETE', `${base}/${scratchId}`, k2Write)
      expect(purge.status).toBe(202)
      const opId = purge.body.data.opId as string

      const poll = `/api/v1/cells/${CELL}/ops/${opId}`
      expect((await call('GET', poll, cellsWrite)).status).toBe(403)
      expect((await call('GET', poll, await key(['k2:read']))).status).toBe(403)
      expect((await call('GET', poll, k2Write)).status).toBe(200)

      const ledgerPath = `/api/v1/cells/${CELL}/cell-ops`
      const k2Ledger = await call('GET', ledgerPath, k2Write)
      expect(k2Ledger.status).toBe(200)
      expect(k2Ledger.body.data.ops.map((op: any) => op.id)).toContain(opId)
      const cellsLedger = await call('GET', ledgerPath, cellsWrite)
      expect(cellsLedger.status).toBe(200)
      expect(cellsLedger.body.data.ops.map((op: any) => op.id)).not.toContain(opId)
    })
  })

  describe('API keys: flagship apps use the flagship scope', () => {
    const base = `/api/v1/cells/${CELL}/teams/authz-a/flagship/apps`
    const appPath = `${base}/checkout`
    const config = { flags: {} }
    const stored = async () =>
      (
        await pool.query('select config from plane_flagship_apps where team_id=$1 and app_id=$2', [
          'authz-a',
          'checkout',
        ])
      ).rows

    beforeAll(async () => {
      await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
        CELL,
        JSON.stringify({ flagship: true }),
      ])
      await pool.query('delete from plane_flagship_apps where team_id=$1 and app_id=$2', [
        'authz-a',
        'checkout',
      ])
    })

    afterAll(async () => {
      await pool.query('delete from plane_flagship_apps where team_id=$1 and app_id=$2', [
        'authz-a',
        'checkout',
      ])
    })

    it('a teams-scoped key cannot list, overwrite or delete another team flagship config', async () => {
      expect((await call('PUT', appPath, admin, { config })).status).toBe(201)
      const before = await stored()
      expect(before).toHaveLength(1)

      const routes: [string, string, unknown?][] = [
        ['GET', base],
        [
          'PUT',
          appPath,
          {
            config: {
              flags: {
                injected: {
                  type: 'boolean',
                  enabled: true,
                  variants: { on: true },
                  defaultVariant: 'on',
                },
              },
            },
          },
        ],
        ['DELETE', appPath],
      ]
      for (const scopes of [['teams:read'], ['teams:write'], ['cells:read'], ['cells:write']]) {
        const auth = await key(scopes)
        for (const [method, path, body] of routes) {
          const res = await call(method, path, auth, body)
          expect(res.status, `${scopes} ${method} ${path}`).toBe(403)
          expect(JSON.stringify(res.body)).not.toContain('checkout')
        }
      }
      // Refused calls never reached the handler: the stored config is unchanged.
      expect(await stored()).toEqual(before)
    })

    it('flagship:read lists but cannot write; flagship:write writes and deletes', async () => {
      const reader = await key(['flagship:read'])
      const listed = await call('GET', base, reader)
      expect(listed.status).toBe(200)
      expect(listed.body.data.apps.map((app: any) => app.appId)).toContain('checkout')
      expect((await call('PUT', appPath, reader, { config })).status).toBe(403)
      expect((await call('DELETE', appPath, reader)).status).toBe(403)

      const writer = await key(['flagship:write'])
      expect((await call('GET', base, writer)).status).toBe(403)
      expect((await call('PUT', appPath, writer, { config })).status).toBe(201)
      expect((await call('DELETE', appPath, writer)).status).toBe(200)
      expect(await stored()).toEqual([])

      // The master token still drives the whole surface.
      expect((await call('PUT', appPath, admin, { config })).status).toBe(201)
      expect((await call('GET', base, admin)).status).toBe(200)
      expect((await call('DELETE', appPath, admin)).status).toBe(200)
    })

    it('a wildcard key still reaches flagship routes', async () => {
      const auth = await key(['*'])
      expect((await call('PUT', appPath, auth, { config })).status).toBe(201)
      expect((await call('GET', base, auth)).status).toBe(200)
      expect((await call('DELETE', appPath, auth)).status).toBe(200)
    })
  })

  describe('members: no cross-team reach', () => {
    it('a deployer of team B cannot read or mutate team A workers', async () => {
      const a = worker('authz-a', 'app')
      const denied: [string, string, unknown?][] = [
        ['GET', a],
        ['GET', a + '/deployment-state'],
        ['GET', a + '/metrics'],
        ['GET', a + '/limits'],
        ['GET', a + '/versions/v1/source'],
        ['GET', a + '/secrets'],
        ['PUT', a + '/secrets/TOKEN', { value: 'pwned' }],
        ['DELETE', a],
        [
          'POST',
          a + '/deploy-source',
          { modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }] },
        ],
        ['POST', a + '/cron/run', { cron: '* * * * *' }],
        [
          'POST',
          a + '/api-tokens',
          { label: 'x', scopes: ['logs:read'], expiresAt: '2999-01-01T00:00:00Z' },
        ],
        ['GET', `/api/v1/cells/${CELL}/logs?workerId=authz-a:app`],
        // a B grant must not leak through a URL that names team B but A's worker
        ['GET', worker('authz-b', 'kv') + '/deployment-state'],
      ]
      for (const [method, path, body] of denied) {
        const res = await call(method, path, deployerB, body)
        expect([403, 404], `${method} ${path} -> ${res.status}`).toContain(res.status)
      }
      expect(await workerExists('authz-a', 'app')).toBe(true)
      // sanity: the same credential reaches its own team's worker
      const own = await call('GET', worker('authz-b', 'app') + '/deployment-state', deployerB)
      expect([401, 403]).not.toContain(own.status)
    })

    it('a viewer can read but not deploy, run crons, or touch secrets/teams', async () => {
      const a = worker('authz-a', 'app')
      const read = await call('GET', a + '/deployment-state', viewerA)
      expect([401, 403]).not.toContain(read.status)
      for (const [method, path, body] of [
        ['POST', a + '/deploy-source', { modules: [] }],
        ['POST', a + '/cron/run', { cron: '* * * * *' }],
        ['PUT', a + '/secrets/TOKEN', { value: 'x' }],
        ['GET', a + '/secrets'],
        ['GET', '/api/v1/members'],
        ['PUT', '/api/v1/teams/authz-a/members/kv', { role: 'deployer' }],
        ['GET', `/api/v1/cells/${CELL}/render-inputs`],
        ['GET', `/api/v1/cells/${CELL}/certificates`],
        ['GET', '/api/v1/api-keys'],
      ] as [string, string, unknown?][]) {
        const res = await call(method, path, viewerA, body)
        expect(res.status, `${method} ${path}`).toBe(403)
      }
    })
  })

  describe('container build-context uploads: containers authorization boundary', () => {
    it('rejects other-team members, viewers and non-write keys before intake', async () => {
      const path = `/api/v1/cells/${CELL}/teams/authz-a/containers/buildapp/uploads`
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['viewer-a', viewerA],
        ['containers-read-key', await key(['containers:read'])],
        ['workers-write-key', await key(['workers:write'])],
      ] as [string, Headers][]) {
        const res = await call('POST', path, auth, {})
        expect(res.status, who).toBe(403)
      }
      // A write-scoped key reaches the handler. The JSON test body is then
      // refused as the wrong media type, proving authorization did not widen.
      const writeKey = await key(['containers:write'])
      const res = await call('POST', path, writeKey, {})
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('OF_BUILD_CONTEXT_CONTENT_TYPE')
    })
  })

  describe('upload-backed container deployments: containers authorization boundary', () => {
    it('rejects other-team members, viewers and non-write keys before enqueue', async () => {
      const path = `/api/v1/cells/${CELL}/teams/authz-a/containers/buildapp/deployments`
      const body = { source: { upload: `upl_${'a'.repeat(24)}` } }
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['viewer-a', viewerA],
        ['containers-read-key', await key(['containers:read'])],
        ['workers-write-key', await key(['workers:write'])],
      ] as [string, Headers][]) {
        const res = await call('POST', path, auth, body)
        expect(res.status, who).toBe(403)
      }

      await pool.query(
        `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
        [CELL]
      )
      const writeKey = await key(['containers:write'])
      const res = await call('POST', path, writeKey, body)
      expect(res.status).toBe(404)
      expect(res.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')
    })
  })

  describe('container build cancellation: containers authorization boundary', () => {
    it('rejects other-team members, viewers and non-write keys before cancellation', async () => {
      const path =
        `/api/v1/cells/${CELL}/teams/authz-a/containers/buildapp/` +
        'deployments/dep_00000000000000000000/cancel'
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['viewer-a', viewerA],
        ['containers-read-key', await key(['containers:read'])],
        ['workers-write-key', await key(['workers:write'])],
      ] as [string, Headers][]) {
        const res = await call('POST', path, auth, {})
        expect(res.status, who).toBe(403)
      }

      const writeKey = await key(['containers:write'])
      const res = await call('POST', path, writeKey, {})
      expect(res.status).toBe(404)
      expect(res.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')
    })
  })

  describe('container upload detection preview: same authorization as upload', () => {
    const path = (team: string) =>
      `/api/v1/cells/${CELL}/teams/${team}/containers/buildapp/uploads/` +
      `upl_${'a'.repeat(24)}/detection-preview`

    it('rejects other-team members, viewers, worker tokens and non-write keys', async () => {
      const minted = await ok('POST', worker('authz-a', 'app') + '/api-tokens', {
        label: 'ci-upload-preview',
        scopes: ['logs:read', 'metrics:read', 'code:deploy'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      const workerToken = bearer(minted.data.token)
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['viewer-a', viewerA],
        ['worker-token-a', workerToken],
        ['containers-read-key', await key(['containers:read'])],
        ['workers-write-key', await key(['workers:write'])],
      ] as [string, Headers][]) {
        const res = await call('GET', path('authz-a'), auth)
        expect(res.status, who).toBe(403)
      }
    })

    it('admits a containers:write key to the handler', async () => {
      const writeKey = await key(['containers:write'])
      const res = await call('GET', path('authz-a'), writeKey)
      // Scope admits the request; the unknown upload id is a handler 404.
      expect(res.status).toBe(404)
      expect(res.body.error.code).toBe('OF_BUILD_CONTEXT_NOT_FOUND')
    })
  })

  describe('effective Dockerfile download: containers read boundary', () => {
    const path = (team: string) =>
      `/api/v1/cells/${CELL}/teams/${team}/containers/buildapp/deployments/` +
      `dep_${'a'.repeat(20)}/dockerfile`

    it('admits container readers and refuses other teams and non-container keys', async () => {
      // A viewer of the owning team reads container build metadata, like the
      // deployment list; the unknown deployment is a handler 404.
      const viewer = await call('GET', path('authz-a'), viewerA)
      expect(viewer.status).toBe(404)
      // The container does not exist yet in this suite; reaching the handler
      // (rather than a 403) is what admission means here.
      expect(viewer.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')

      const readKey = await key(['containers:read'])
      const read = await call('GET', path('authz-a'), readKey)
      expect(read.status).toBe(404)
      expect(read.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')

      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['workers-write-key', await key(['workers:write'])],
      ] as [string, Headers][]) {
        const res = await call('GET', path('authz-a'), auth)
        expect(res.status, who).toBe(403)
      }
    })
  })

  describe('container build logs: containers read boundary', () => {
    const fixtureId = `authzlog${Date.now().toString(36)}`
    const containerName = `logapp-${fixtureId}`
    const containerId = `ctr_${fixtureId}`
    const deploymentId = `dep_${fixtureId}`

    beforeAll(async () => {
      const projectId = `prj_${fixtureId}`
      const environmentId = `env_${fixtureId}`
      const buildId = `bld_${createHash('sha256').update(fixtureId).digest('hex').slice(0, 24)}`
      await pool.query('insert into plane_projects (project_id, team_id, name) values ($1,$2,$1)', [
        projectId,
        'authz-a',
      ])
      await pool.query(
        'insert into plane_project_environments (environment_id, project_id, name) values ($1,$2,$1)',
        [environmentId, projectId]
      )
      await pool.query(
        `insert into plane_containers
           (container_id, team_id, cluster_id, environment_id, name, status)
         values ($1,'authz-a',$2,$3,$4,'ACTIVE')`,
        [containerId, CELL, environmentId, containerName]
      )
      // A container with no active deployment always reserves the spec its
      // first build activates; a spec-less pending row is not a state the
      // plane produces, and the boot-time queued-build cancel of a later
      // plane started on this database could never make it terminal.
      await pool.query(
        `insert into plane_container_deployments
           (deployment_id, container_id, spec, cause, created_by, status, source, source_ref)
         values ($1,$2,$3::jsonb,'DEPLOY','test','BUILDING','upload',$4)`,
        [
          deploymentId,
          containerId,
          JSON.stringify({ image: `registry.invalid/authz-a/${containerName}:pending` }),
          'a'.repeat(64),
        ]
      )
      await pool.query(
        `insert into plane_image_builds
           (build_id, team_id, cell_id, container_id, deployment_id, strategy,
            strategy_version, dockerfile_path, source_kind, source_ref, source_bytes)
         values ($1,'authz-a',$2,$3,$4,'dockerfile','dockerfile-v1','Dockerfile',
                 'upload',$5,16)`,
        [buildId, CELL, containerId, deploymentId, 'a'.repeat(64)]
      )
      await pool.query(
        'update plane_container_deployments set build_id=$2 where deployment_id=$1',
        [deploymentId, buildId]
      )
      await pool.query(
        `insert into plane_build_stage_logs (build_id, attempt, stage, stdout, stderr, truncated)
         values ($1,1,'build','compiled','',true)`,
        [buildId]
      )
    })

    const logsPath = (team: string) =>
      `/api/v1/cells/${CELL}/teams/${team}/containers/${containerName}/deployments/${deploymentId}/logs`

    it('rejects other-team members, worker tokens and non-container keys', async () => {
      const minted = await ok('POST', worker('authz-a', 'app') + '/api-tokens', {
        label: 'ci-build-logs',
        scopes: ['logs:read', 'metrics:read', 'code:deploy'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      const workerToken = bearer(minted.data.token)
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['worker-token-a', workerToken],
        ['workers-write-key', await key(['workers:write'])],
      ] as [string, Headers][]) {
        const res = await call('GET', logsPath('authz-a'), auth)
        expect(res.status, who).toBe(403)
      }
      // A team B credential reaches team B's path but cannot resolve the
      // team A deployment inside the team B container boundary.
      const crossTeam = await call('GET', logsPath('authz-b'), deployerB)
      expect(crossTeam.status).toBe(404)
      expect(crossTeam.body.error.code).toBe('OF_DEPLOYMENT_NOT_FOUND')
    })

    it('admits a same-team viewer and container-scoped keys', async () => {
      const viewer = await call('GET', logsPath('authz-a'), viewerA)
      expect(viewer.status).toBe(200)
      expect(viewer.body.data.logs).toHaveLength(1)
      expect(viewer.body.data.logs[0]).toMatchObject({
        attempt: 1,
        stage: 'build',
        truncated: true,
        bytes: Buffer.byteLength('compiled'),
      })
      for (const scopes of [['containers:read'], ['containers:write']]) {
        const res = await call('GET', logsPath('authz-a'), await key(scopes))
        expect(res.status, scopes.join(',')).toBe(200)
      }
      const detail = await call('GET', logsPath('authz-a') + '/1/build', viewerA)
      expect(detail.status).toBe(200)
      expect(detail.body.data.log).toMatchObject({
        stage: 'build',
        truncated: true,
        stdout: 'compiled',
      })
    })
  })

  describe('container build environment: containers authorization boundary', () => {
    const envPath = (team: string) =>
      `/api/v1/cells/${CELL}/teams/${team}/containers/buildapp/build-environment`
    const onePath = (team: string) => `${envPath(team)}/NPM_TOKEN`
    const mutations = (team: string): [string, string, unknown?][] => [
      ['PUT', envPath(team), { variables: [{ name: 'NPM_TOKEN', secret: true, value: 'x' }] }],
      ['DELETE', onePath(team)],
    ]

    it('rejects other-team members, viewers on writes, worker tokens and non-write keys', async () => {
      const minted = await ok('POST', worker('authz-a', 'app') + '/api-tokens', {
        label: 'ci-build-env',
        scopes: ['logs:read', 'metrics:read', 'code:deploy'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      const workerToken = bearer(minted.data.token)
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['viewer-a', viewerA],
        ['worker-token-a', workerToken],
        ['containers-read-key', await key(['containers:read'])],
        ['workers-write-key', await key(['workers:write'])],
      ] as [string, Headers][]) {
        for (const [method, path, body] of mutations('authz-a')) {
          const res = await call(method, path, auth, body)
          expect(res.status, `${who} ${method} ${path}`).toBe(403)
        }
      }
      // Reads are closed to the other team, worker tokens and non-container
      // keys; same-team members and container read keys are pinned below.
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['worker-token-a', workerToken],
        ['workers-write-key', await key(['workers:write'])],
      ] as [string, Headers][]) {
        const res = await call('GET', envPath('authz-a'), auth)
        expect(res.status, `${who} GET`).toBe(403)
      }
    })

    it('admits a same-team viewer and container keys to reads, containers:write to writes', async () => {
      // No container named buildapp exists here, so an admitted request
      // reaches the handler and answers 404, never the authorizer's 403.
      expect((await call('GET', envPath('authz-a'), viewerA)).status).toBe(404)
      const reader = await key(['containers:read'])
      expect((await call('GET', envPath('authz-a'), reader)).status).toBe(404)
      expect((await call('PUT', envPath('authz-a'), reader, { variables: [] })).status).toBe(403)
      const writer = await key(['containers:write'])
      expect((await call('GET', envPath('authz-a'), writer)).status).toBe(404)
      expect((await call('PUT', envPath('authz-a'), writer, { variables: [] })).status).toBe(404)
      expect((await call('DELETE', onePath('authz-a'), writer)).status).toBe(404)
    })
  })

  describe('container migrations: containers authorization boundary', () => {
    const base = (team: string) =>
      `/api/v1/cells/${CELL}/teams/${team}/containers/migapp/migrations`
    const one = (team: string) => `${base(team)}/mig_any`
    const createBody = { targetCellId: 'authz-other-cell', callerKey: 'authz-mig-1' }
    const confirmBody = { endpointDiffDigest: 'a'.repeat(64) }
    const mutations = (team: string): [string, string, unknown?][] => [
      ['POST', base(team), createBody],
      ['POST', one(team) + '/rollback', {}],
      ['POST', one(team) + '/confirm-cutover', confirmBody],
    ]

    it('rejects other-team members, viewers, worker tokens and non-write keys on mutations', async () => {
      const minted = await ok('POST', worker('authz-a', 'app') + '/api-tokens', {
        label: 'ci-migrations',
        scopes: ['logs:read', 'metrics:read', 'code:deploy'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      const workerToken = bearer(minted.data.token)
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['viewer-a', viewerA],
        ['worker-token-a', workerToken],
        ['containers-read-key', await key(['containers:read'])],
        ['workers-write-key', await key(['workers:write'])],
      ] as [string, Headers][]) {
        for (const [method, path, body] of mutations('authz-a')) {
          const res = await call(method, path, auth, body)
          expect(res.status, `${who} ${method} ${path}`).toBe(403)
        }
        // The read is closed to worker tokens and non-container keys too;
        // team members follow the container read rule and are pinned below.
      }
      for (const auth of [workerToken, await key(['workers:write'])]) {
        expect((await call('GET', one('authz-a'), auth)).status).toBe(403)
      }
    })

    it('admits containers-scoped keys, members and the master to the handlers', async () => {
      // No container named migapp exists in this database, so an admitted
      // request reaches the handler and answers 404 (or 400 validation),
      // never the authorizer's 403.
      const reader = await key(['containers:read', 'containers:write'])
      expect((await call('GET', one('authz-a'), reader)).status).toBe(404)
      expect((await call('POST', base('authz-a'), reader, {})).status).toBe(400)
      expect((await call('POST', one('authz-a') + '/rollback', reader, {})).status).toBe(404)
      expect(
        (await call('POST', one('authz-a') + '/confirm-cutover', reader, confirmBody)).status
      ).toBe(404)
      // A viewer of the team reads through the container allow-list.
      expect((await call('GET', one('authz-a'), viewerA)).status).toBe(404)
      expect((await call('GET', one('authz-a'), admin)).status).toBe(404)
    })
  })

  describe('notification channels: team-scoped, global is master/key only', () => {
    const teamA = '/api/v1/teams/authz-a/notifications/channels'
    const teamB = '/api/v1/teams/authz-b/notifications/channels'
    const global = '/api/v1/notifications/channels'
    const hook = { kind: 'webhook', name: 'ops', url: 'https://1.1.1.1/hook', events: [] }

    it('members of another team, viewers and narrow keys cannot reach team A channels', async () => {
      const created = await ok('POST', teamA, { ...hook, events: ['deploy.failed'] })
      const channel = `${teamA}/${created.data.id}`
      const globalChannel = await ok('POST', global, { ...hook, events: ['backup.failed'] })
      const g = `${global}/${globalChannel.data.id}`

      for (const [method, path, body] of [
        ['GET', teamA],
        ['GET', channel],
        ['GET', channel + '/deliveries'],
        ['POST', teamA, hook],
        ['PATCH', channel, { enabled: false }],
        ['POST', channel + '/rotate-secret'],
        ['POST', channel + '/reveal-secret'],
        ['POST', channel + '/test'],
        ['DELETE', channel],
        // A's channel id under B's URL must not resolve either.
        ['GET', `${teamB}/${created.data.id}`],
        ['DELETE', `${teamB}/${created.data.id}`],
        // Installation-wide channels are not member surface at all.
        ['GET', global],
        ['GET', g],
        ['POST', global, hook],
      ] as [string, string, unknown?][]) {
        const res = await call(method, path, deployerB, body)
        expect([403, 404], `deployerB ${method} ${path} -> ${res.status}`).toContain(res.status)
      }

      // Viewer of A reads (masked URL, no secret) but never writes.
      const listed = await call('GET', teamA, viewerA)
      expect(listed.status).toBe(200)
      expect(JSON.stringify(listed.body)).not.toContain('whsec_')
      for (const [method, path, body] of [
        ['POST', teamA, hook],
        ['PATCH', channel, { enabled: false }],
        ['POST', channel + '/rotate-secret'],
        ['POST', channel + '/reveal-secret'],
        ['POST', channel + '/test'],
        ['DELETE', channel],
        ['GET', global],
      ] as [string, string, unknown?][]) {
        const res = await call(method, path, viewerA, body)
        expect(res.status, `viewerA ${method} ${path}`).toBe(403)
      }

      // API keys: notifications:read reads, never writes; other scopes get nothing.
      const reader = await key(['notifications:read'])
      expect((await call('GET', channel, reader)).status).toBe(200)
      expect((await call('GET', g, reader)).status).toBe(200)
      for (const [method, path, body] of [
        ['PATCH', channel, { enabled: false }],
        ['POST', channel + '/reveal-secret'],
        ['POST', channel + '/test'],
        ['POST', g + '/rotate-secret'],
        ['POST', g + '/reveal-secret'],
        ['DELETE', g],
      ] as [string, string, unknown?][]) {
        expect((await call(method, path, reader, body)).status, `${method} ${path}`).toBe(403)
      }
      const unrelated = await key(['workers:write', 'teams:write', 'backups:write'])
      for (const [method, path] of [
        ['GET', channel],
        ['DELETE', channel],
        ['GET', g],
        ['GET', '/api/v1/notifications/event-types'],
      ]) {
        expect((await call(method!, path!, unrelated)).status, `${method} ${path}`).toBe(403)
      }

      // The channels survived every denied call.
      expect((await call('GET', channel, admin)).status).toBe(200)
      expect((await call('GET', g, admin)).status).toBe(200)
      await ok('DELETE', channel)
      await ok('DELETE', g)
    })
  })

  describe('worker tokens: pinned to one worker and its scopes', () => {
    it('cannot cross to a sibling worker or reach non-granted operations', async () => {
      const own = worker('authz-a', 'app')
      const minted = await ok('POST', own + '/api-tokens', {
        label: 'ci',
        scopes: ['logs:read', 'metrics:read', 'code:deploy'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      const auth = bearer(minted.data.token)
      expect([401, 403]).not.toContain((await call('GET', own + '/metrics', auth)).status)
      // logs:read also grants the per-worker logs route for its own worker.
      const ownLogs = await call('GET', own + '/logs', auth)
      expect(ownLogs.status).toBe(200)
      expect(ownLogs.body.data).toMatchObject({ logs: expect.any(Array) })
      const sibling = worker('authz-a', 'kv')
      for (const [method, path, body] of [
        ['GET', sibling + '/logs'],
        ['GET', sibling + '/metrics'],
        ['GET', sibling + '/deployment-state'],
        ['POST', sibling + '/deploy-source', { modules: [] }],
        ['GET', worker('authz-b', 'app') + '/metrics'],
        ['GET', `/api/v1/cells/${CELL}/logs?workerId=authz-a:kv`],
        ['GET', `/api/v1/cells/${CELL}/logs?workerId=authz-a:app&workerId=authz-a:kv`],
        ['GET', own + '/secrets'],
        ['PUT', own + '/secrets/TOKEN', { value: 'x' }],
        ['DELETE', own],
        [
          'POST',
          own + '/api-tokens',
          { label: 'x', scopes: ['logs:read'], expiresAt: '2999-01-01T00:00:00Z' },
        ],
        ['GET', `/api/v1/cells/${CELL}/render-inputs`],
        ['GET', '/api/v1/members'],
      ] as [string, string, unknown?][]) {
        const res = await call(method, path, auth, body)
        expect(res.status, `${method} ${path}`).toBe(403)
      }
    })
  })

  describe('pull request previews: operator-only management surface', () => {
    const scope = (team: string) => worker(team, 'app') + '/git-deploy'
    const routes = (team: string): [string, string, unknown?][] => [
      ['GET', scope(team) + '/preview-settings'],
      ['PUT', scope(team) + '/preview-settings', { enabled: true }],
      ['GET', scope(team) + '/previews'],
      ['GET', scope(team) + '/previews/pv-any'],
      ['POST', scope(team) + '/previews/pv-any/link', {}],
      ['POST', scope(team) + '/previews/pv-any/approve', { headSha: 'a'.repeat(40) }],
      ['DELETE', scope(team) + '/previews/pv-any'],
    ]

    it('members (any team, any role) and worker tokens cannot reach preview routes', async () => {
      const minted = await ok('POST', worker('authz-a', 'app') + '/api-tokens', {
        label: 'ci-previews',
        scopes: ['logs:read', 'metrics:read', 'code:deploy'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      const workerToken = bearer(minted.data.token)
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['viewer-a', viewerA],
        ['worker-token-a', workerToken],
      ] as [string, Headers][]) {
        for (const [method, path, body] of routes('authz-a')) {
          const res = await call(method, path, auth, body)
          expect(res.status, `${who} ${method} ${path}`).toBe(403)
        }
      }
      // Team quota (previewsMax) is operator configuration too.
      const quota = await call('PATCH', '/api/v1/teams/authz-b', deployerB, {
        quotas: { previewsMax: 999 },
      })
      expect(quota.status).toBe(403)
    })

    it('API keys need git-deploy scope; read keys cannot mint links, approve or delete', async () => {
      for (const scopes of [['workers:write'], ['teams:write'], ['kv:write']]) {
        const auth = await key(scopes)
        for (const [method, path, body] of routes('authz-a')) {
          const res = await call(method, path, auth, body)
          expect(res.status, `${scopes} ${method} ${path}`).toBe(403)
        }
      }
      const reader = await key(['git-deploy:read'])
      for (const [method, path, body] of routes('authz-a')) {
        const res = await call(method, path, reader, body)
        if (method === 'GET') expect([401, 403], `${method} ${path}`).not.toContain(res.status)
        else expect(res.status, `read key ${method} ${path}`).toBe(403)
      }
    })
  })

  describe('saved Worker version previews: workers authorization boundary', () => {
    const base = (team: string) => worker(team, 'app')
    const previewId = 'pv0000000000000000000000a1'
    const routes = (team: string): [string, string, unknown?][] => [
      ['GET', base(team) + '/version-previews'],
      ['GET', `${base(team)}/version-previews/${previewId}`],
      ['POST', `${base(team)}/versions/v1/preview`, {}],
      ['POST', `${base(team)}/version-previews/${previewId}/link`, {}],
      ['DELETE', `${base(team)}/version-previews/${previewId}`],
    ]

    it('members (any team, any role), worker tokens and non-worker keys cannot reach preview routes', async () => {
      const minted = await ok('POST', base('authz-a') + '/api-tokens', {
        label: 'ci-version-previews',
        scopes: ['logs:read', 'metrics:read', 'code:deploy'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      const workerToken = bearer(minted.data.token)
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['viewer-a', viewerA],
        ['worker-token-a', workerToken],
      ] as [string, Headers][]) {
        for (const [method, path, body] of routes('authz-a')) {
          const res = await call(method, path, auth, body)
          expect(res.status, `${who} ${method} ${path}`).toBe(403)
        }
      }
      for (const scopes of [['git-deploy:write'], ['teams:write'], ['kv:write']]) {
        const auth = await key(scopes)
        for (const [method, path, body] of routes('authz-a')) {
          const res = await call(method, path, auth, body)
          expect(res.status, `${scopes} ${method} ${path}`).toBe(403)
        }
      }
    })

    it('workers keys follow read/write scopes', async () => {
      const reader = await key(['workers:read'])
      for (const [method, path, body] of routes('authz-a')) {
        const res = await call(method, path, reader, body)
        if (method === 'GET') {
          expect([401, 403], `GET ${path}`).not.toContain(res.status)
        } else {
          expect(res.status, `read key ${method} ${path}`).toBe(403)
        }
      }
      const writer = await key(['workers:write'])
      const missing = await call('POST', `${base('authz-a')}/versions/missing/preview`, writer, {})
      expect(missing.status).toBe(409)
      expect(missing.body.error.code).toBe('OF_PREVIEW_DOMAIN_MISSING')
    })
  })

  describe('standalone app previews: containers authorization boundary', () => {
    const scope = (team: string, container = 'buildapp') =>
      `/api/v1/cells/${CELL}/teams/${team}/containers/${container}/git-deploy`
    const path = (team: string, container = 'buildapp') =>
      `${scope(team, container)}/preview-settings`
    const previews = (team: string) => `${scope(team)}/previews`
    const preview = (team: string) => `${previews(team)}/pv0000000000000000000000a1`

    it('rejects other-team members, worker tokens and non-container keys', async () => {
      const minted = await ok('POST', worker('authz-a', 'app') + '/api-tokens', {
        label: 'ci-app-previews',
        scopes: ['logs:read', 'metrics:read', 'code:deploy'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      const workerToken = bearer(minted.data.token)
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['worker-token-a', workerToken],
        ['workers-write-key', await key(['workers:write'])],
        ['git-deploy-read-key', await key(['git-deploy:read'])],
      ] as [string, Headers][]) {
        const read = await call('GET', path('authz-a'), auth)
        expect(read.status, `${who} GET`).toBe(403)
        const write = await call('PUT', path('authz-a'), auth, { enabled: true })
        expect(write.status, `${who} PUT`).toBe(403)
        const list = await call('GET', previews('authz-a'), auth)
        expect(list.status, `${who} previews GET`).toBe(403)
        const link = await call('POST', `${preview('authz-a')}/link`, auth, {})
        expect(link.status, `${who} link`).toBe(403)
        const approve = await call('POST', `${preview('authz-a')}/approve`, auth, {
          headSha: 'a'.repeat(40),
        })
        expect(approve.status, `${who} approve`).toBe(403)
        const resume = await call('POST', `${preview('authz-a')}/resume`, auth, {})
        expect(resume.status, `${who} resume`).toBe(403)
        const teardown = await call('DELETE', preview('authz-a'), auth)
        expect(teardown.status, `${who} delete`).toBe(403)
      }
    })

    it('lets a same-team viewer read but not write, and requires containers:write', async () => {
      const read = await call('GET', path('authz-a'), viewerA)
      // Member read is admitted; the missing binding is a handler 404.
      expect(read.status).toBe(404)
      expect(read.body.error.code).toBe('OF_GIT_BINDING_NOT_FOUND')
      const write = await call('PUT', path('authz-a'), viewerA, { enabled: true })
      expect(write.status).toBe(403)
      const listed = await call('GET', previews('authz-a'), viewerA)
      expect(listed.status).toBe(404)
      expect(listed.body.error.code).toBe('OF_GIT_BINDING_NOT_FOUND')
      const viewerLink = await call('POST', `${preview('authz-a')}/link`, viewerA, {})
      expect(viewerLink.status).toBe(403)
      const viewerApprove = await call('POST', `${preview('authz-a')}/approve`, viewerA, {
        headSha: 'a'.repeat(40),
      })
      expect(viewerApprove.status).toBe(403)
      const viewerResume = await call('POST', `${preview('authz-a')}/resume`, viewerA, {})
      expect(viewerResume.status).toBe(403)

      const reader = await key(['containers:read'])
      const readerRead = await call('GET', path('authz-a'), reader)
      expect(readerRead.status).toBe(404)
      const readerWrite = await call('PUT', path('authz-a'), reader, { enabled: true })
      expect(readerWrite.status).toBe(403)
      const readerLink = await call('POST', `${preview('authz-a')}/link`, reader, {})
      expect(readerLink.status).toBe(403)
      const readerApprove = await call('POST', `${preview('authz-a')}/approve`, reader, {
        headSha: 'a'.repeat(40),
      })
      expect(readerApprove.status).toBe(403)
      const readerResume = await call('POST', `${preview('authz-a')}/resume`, reader, {})
      expect(readerResume.status).toBe(403)

      const writer = await key(['containers:write'])
      const writerRead = await call('GET', path('authz-a'), writer)
      expect(writerRead.status).toBe(404)
      const writerWrite = await call('PUT', path('authz-a'), writer, { enabled: true })
      expect(writerWrite.status).toBe(404)
      const writerList = await call('GET', previews('authz-a'), writer)
      expect(writerList.status).toBe(404)
      expect(writerList.body.error.code).toBe('OF_GIT_BINDING_NOT_FOUND')
    })
  })

  describe('app git source discovery: containers authorization boundary', () => {
    const discover = (team: string) =>
      `/api/v1/cells/${CELL}/teams/${team}/containers/git-deploy/installations`
    const catalog = (team: string, installationId: string) =>
      `${discover(team)}/${installationId}/catalog`
    const unclaimedId = '900641001'
    const foreignId = '900641002'
    const ownId = '900641003'
    const claimBindingId = `gb${'641'.padEnd(24, '0')}`
    const ownClaimBindingId = `gb${'642'.padEnd(24, '0')}`

    let deployerA: Headers
    let workerToken: Headers

    const setAllowA = (allowed: boolean) =>
      pool.query('update plane_teams set allow_member_container_deploy=$2 where team_id=$1', [
        'authz-a',
        allowed,
      ])

    beforeAll(async () => {
      const member = await ok('POST', '/api/v1/members', {
        login: `deployer-a-${Date.now().toString(36)}`,
        teamId: 'authz-a',
        role: 'deployer',
      })
      deployerA = bearer(member.data.credential)
      const minted = await ok('POST', worker('authz-a', 'app') + '/api-tokens', {
        label: 'ci-discovery',
        scopes: ['logs:read', 'metrics:read', 'code:deploy'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      workerToken = bearer(minted.data.token)
      for (const installationId of [unclaimedId, foreignId, ownId]) {
        await pool.query(
          `insert into plane_github_installations
             (installation_id, app_id, account_login, account_type, status,
              private_key_secret_ref, webhook_secret_ref)
           values ($1, '5001', 'authz-acct', 'Organization', 'ACTIVE',
              'file:/run/secrets/authz-private.pem', 'env-file:AUTHZ_WEBHOOK_SENTINEL')
           on conflict (installation_id) do nothing`,
          [installationId]
        )
      }
      // Team B claims the second installation through a repository binding.
      if (!(await workerExists('authz-b', 'discovery-claim')))
        await ok('POST', `/api/v1/cells/${CELL}/workers`, {
          teamId: 'authz-b',
          name: 'discovery-claim',
        })
      await pool.query(
        `insert into plane_git_repositories
           (binding_id, installation_id, team_id, cell_id, worker_id, worker_name,
            repo_owner, repo_name, branch)
         values ($1, $2, 'authz-b', $3, 'authz-b:discovery-claim', 'discovery-claim',
            'acme', 'site', 'main')
         on conflict (binding_id) do nothing`,
        [claimBindingId, foreignId, CELL]
      )
      if (!(await workerExists('authz-a', 'discovery-own')))
        await ok('POST', `/api/v1/cells/${CELL}/workers`, {
          teamId: 'authz-a',
          name: 'discovery-own',
        })
      await pool.query(
        `insert into plane_git_repositories
           (binding_id, installation_id, team_id, cell_id, worker_id, worker_name,
            repo_owner, repo_name, branch)
         values ($1, $2, 'authz-a', $3, 'authz-a:discovery-own', 'discovery-own',
            'acme', 'owned-site', 'main')
         on conflict (binding_id) do nothing`,
        [ownClaimBindingId, ownId, CELL]
      )
    })

    afterAll(async () => {
      await setAllowA(false)
      await pool.query('delete from plane_git_repositories where binding_id in ($1,$2)', [
        claimBindingId,
        ownClaimBindingId,
      ])
      await pool.query('delete from plane_workers where id in ($1,$2)', [
        'authz-b:discovery-claim',
        'authz-a:discovery-own',
      ])
      await pool.query(
        'delete from plane_github_installations where installation_id in ($1,$2,$3)',
        [foreignId, unclaimedId, ownId]
      )
    })

    it('lets a same-team deployer list usable installations only when the team allows member container deploy', async () => {
      await setAllowA(false)
      expect((await call('GET', discover('authz-a'), deployerA)).status).toBe(403)
      await setAllowA(true)
      const res = await call('GET', discover('authz-a'), deployerA)
      expect(res.status).toBe(200)
      const ids = res.body.data.installations.map((i: any) => i.installationId)
      expect(ids).toContain(unclaimedId)
      expect(ids).toContain(ownId)
      expect(ids).not.toContain(foreignId)
      const text = JSON.stringify(res.body)
      expect(text).not.toContain('authz-private')
      expect(text).not.toContain('AUTHZ_WEBHOOK_SENTINEL')
    })

    it('denies viewers, other-team deployers and worker tokens on both discovery routes', async () => {
      await setAllowA(true)
      for (const [who, auth] of [
        ['viewer-a', viewerA],
        ['deployer-b', deployerB],
        ['worker-token-a', workerToken],
      ] as [string, Headers][]) {
        expect((await call('GET', discover('authz-a'), auth)).status, `${who} list`).toBe(403)
        expect(
          (await call('GET', catalog('authz-a', unclaimedId), auth)).status,
          `${who} catalog`
        ).toBe(403)
      }
    })

    it('API keys need containers:write; a write key is filtered by the first-team claim', async () => {
      for (const scopes of [['containers:read'], ['git-deploy:read'], ['workers:write']]) {
        const auth = await key(scopes)
        expect((await call('GET', discover('authz-a'), auth)).status, `${scopes} list`).toBe(403)
        expect(
          (await call('GET', catalog('authz-a', unclaimedId), auth)).status,
          `${scopes} catalog`
        ).toBe(403)
      }
      const writer = await key(['containers:write'])
      const list = await call('GET', discover('authz-a'), writer)
      expect(list.status).toBe(200)
      const ids = list.body.data.installations.map((i: any) => i.installationId)
      expect(ids).toContain(unclaimedId)
      expect(ids).toContain(ownId)
      expect(ids).not.toContain(foreignId)
      // An installation team B claimed first is refused in the handler.
      const foreign = await call('GET', catalog('authz-a', foreignId), writer)
      expect(foreign.status).toBe(403)
      expect(foreign.body.error.code).toBe('OF_GIT_INSTALLATION_NOT_OWNED')
      // An unclaimed installation reaches the runner catalog, which this app
      // does not configure: 503 proves the handler admitted the request.
      expect((await call('GET', catalog('authz-a', unclaimedId), writer)).status).toBe(503)
    })

    describe('app source detection preview', () => {
      const preview = (team: string, installationId: string) =>
        `${discover(team)}/${installationId}/detection-preview?` +
        new URLSearchParams({
          repositoryOwner: 'acme',
          repositoryName: 'site',
          branch: 'main',
          rootDirectory: '.',
        }).toString()
      // The seeded private key reference does not resolve in this test, so a
      // request that passed authorization and the claim rule stops at the
      // credentials read: 503 proves the handler admitted it.
      const admitted = (res: { status: number; body: any }, who: string) => {
        expect(res.status, `${who}: ${JSON.stringify(res.body)}`).toBe(503)
        expect(res.body.error.code).toBe('OF_GITHUB_APP_CREDENTIALS_UNAVAILABLE')
      }
      const notOwned = (res: { status: number; body: any }, who: string) => {
        expect(res.status, `${who}: ${JSON.stringify(res.body)}`).toBe(403)
        expect(res.body.error.code).toBe('OF_GIT_INSTALLATION_NOT_OWNED')
      }

      it('admits a same-team deployer only on an installation the team binds', async () => {
        await setAllowA(false)
        expect((await call('GET', preview('authz-a', ownId), deployerA)).status).toBe(403)
        await setAllowA(true)
        admitted(await call('GET', preview('authz-a', ownId), deployerA), 'deployer-a')
      })

      it('rejects unclaimed, foreign-claimed and unknown installations', async () => {
        await setAllowA(true)
        notOwned(await call('GET', preview('authz-a', unclaimedId), deployerA), 'deployer-a')
        notOwned(await call('GET', preview('authz-a', foreignId), deployerA), 'deployer-a')
        const unknown = await call('GET', preview('authz-a', '900641999'), deployerA)
        expect(unknown.status).toBe(404)
        expect(unknown.body.error.code).toBe('OF_GITHUB_INSTALLATION_NOT_FOUND')
      })

      it('denies viewers, other-team deployers and worker tokens', async () => {
        await setAllowA(true)
        for (const [who, auth] of [
          ['viewer-a', viewerA],
          ['deployer-b', deployerB],
          ['worker-token-a', workerToken],
        ] as [string, Headers][]) {
          const res = await call('GET', preview('authz-a', unclaimedId), auth)
          expect(res.status, `${who} preview`).toBe(403)
          expect(res.body?.error?.code, who).not.toBe('OF_GITHUB_APP_CREDENTIALS_UNAVAILABLE')
        }
      })

      it('API keys need containers:write; a write key still needs a team binding', async () => {
        for (const scopes of [['containers:read'], ['git-deploy:read'], ['workers:write']]) {
          const auth = await key(scopes)
          expect(
            (await call('GET', preview('authz-a', ownId), auth)).status,
            `${scopes} preview`
          ).toBe(403)
        }
        const writer = await key(['containers:write'])
        admitted(await call('GET', preview('authz-a', ownId), writer), 'containers-write')
        notOwned(await call('GET', preview('authz-a', unclaimedId), writer), 'containers-write')
        notOwned(await call('GET', preview('authz-a', foreignId), writer), 'containers-write')
      })

      it('keeps the operator preview on its bound-installation rule', async () => {
        const reader = await key(['git-deploy:read'])
        const operator =
          `/api/v1/cells/${CELL}/teams/authz-a/git-deploy/detection-preview?` +
          new URLSearchParams({
            installationId: unclaimedId,
            repositoryOwner: 'acme',
            repositoryName: 'site',
            branch: 'main',
            rootDirectory: '.',
          }).toString()
        notOwned(await call('GET', operator, reader), 'git-deploy-read operator')
      })
    })
  })

  describe('standalone app git source settings: containers authorization boundary', () => {
    const path = (team: string, container = 'buildapp') =>
      `/api/v1/cells/${CELL}/teams/${team}/containers/${container}/git-deploy/binding`
    const body = {
      installationId: '123456',
      repository: 'OpenFlare-Test/repo',
      branch: 'main',
    }

    it('rejects other-team members, worker tokens and non-container keys', async () => {
      const minted = await ok('POST', worker('authz-a', 'app') + '/api-tokens', {
        label: 'ci-app-git-source',
        scopes: ['logs:read', 'metrics:read', 'code:deploy'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      const workerToken = bearer(minted.data.token)
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['worker-token-a', workerToken],
        ['workers-write-key', await key(['workers:write'])],
        ['git-deploy-read-key', await key(['git-deploy:read'])],
        ['teams-write-key', await key(['teams:write'])],
      ] as [string, Headers][]) {
        const read = await call('GET', path('authz-a'), auth)
        expect(read.status, `${who} GET`).toBe(403)
        const write = await call('PUT', path('authz-a'), auth, body)
        expect(write.status, `${who} PUT`).toBe(403)
        const remove = await call('DELETE', path('authz-a'), auth)
        expect(remove.status, `${who} DELETE`).toBe(403)
      }
    })

    it('lets a same-team viewer read but not write, and requires containers:write', async () => {
      const read = await call('GET', path('authz-a'), viewerA)
      // Member read is admitted; the missing container is a handler 404.
      expect(read.status).toBe(404)
      expect(read.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')
      expect((await call('PUT', path('authz-a'), viewerA, body)).status).toBe(403)
      expect((await call('DELETE', path('authz-a'), viewerA)).status).toBe(403)

      const reader = await key(['containers:read'])
      const readerRead = await call('GET', path('authz-a'), reader)
      expect(readerRead.status).toBe(404)
      expect(readerRead.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')
      expect((await call('PUT', path('authz-a'), reader, body)).status).toBe(403)
      expect((await call('DELETE', path('authz-a'), reader)).status).toBe(403)

      const writer = await key(['containers:write'])
      const writerRead = await call('GET', path('authz-a'), writer)
      expect(writerRead.status).toBe(404)
      expect(writerRead.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')
      const writerWrite = await call('PUT', path('authz-a'), writer, body)
      expect(writerWrite.status).toBe(404)
      expect(writerWrite.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')
      const writerDelete = await call('DELETE', path('authz-a'), writer)
      expect(writerDelete.status).toBe(404)
      expect(writerDelete.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')
    })
  })

  describe('standalone app manual redeploy: containers authorization boundary', () => {
    const path = (team: string, container = 'buildapp') =>
      `/api/v1/cells/${CELL}/teams/${team}/containers/${container}/git-deploy/redeploy`

    it('rejects other-team members, worker tokens and non-container keys', async () => {
      const minted = await ok('POST', worker('authz-a', 'app') + '/api-tokens', {
        label: 'ci-app-redeploy',
        scopes: ['logs:read', 'metrics:read', 'code:deploy'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      const workerToken = bearer(minted.data.token)
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['worker-token-a', workerToken],
        ['workers-write-key', await key(['workers:write'])],
        ['git-deploy-read-key', await key(['git-deploy:read'])],
        ['teams-write-key', await key(['teams:write'])],
      ] as [string, Headers][]) {
        const res = await call('POST', path('authz-a'), auth, {})
        expect(res.status, `${who} POST`).toBe(403)
      }
    })

    it('requires containers:write for same-team members and API keys', async () => {
      const viewer = await call('POST', path('authz-a'), viewerA, {})
      expect(viewer.status).toBe(403)

      const reader = await key(['containers:read'])
      const readerWrite = await call('POST', path('authz-a'), reader, {})
      expect(readerWrite.status).toBe(403)

      const writer = await key(['containers:write'])
      const writerWrite = await call('POST', path('authz-a'), writer, {})
      // The scope admits the request; the missing container is a handler 404.
      expect(writerWrite.status).toBe(404)
      expect(writerWrite.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')
    })
  })

  describe('git detection preview: operator-only read surface', () => {
    const path = (team: string) =>
      `/api/v1/cells/${CELL}/teams/${team}/git-deploy/detection-preview?` +
      new URLSearchParams({
        installationId: '900001',
        repositoryOwner: 'acme',
        repositoryName: 'site',
        branch: 'main',
        rootDirectory: '.',
      }).toString()

    it('members and worker tokens cannot reach detection preview', async () => {
      const minted = await ok('POST', worker('authz-a', 'app') + '/api-tokens', {
        label: 'ci-detection',
        scopes: ['logs:read', 'metrics:read', 'code:deploy'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      const workerToken = bearer(minted.data.token)
      for (const [who, auth] of [
        ['deployer-b', deployerB],
        ['viewer-a', viewerA],
        ['worker-token-a', workerToken],
      ] as [string, Headers][]) {
        const res = await call('GET', path('authz-a'), auth)
        expect(res.status, `${who} ${path('authz-a')}`).toBe(403)
      }
    })

    it('API keys need git-deploy scope', async () => {
      for (const scopes of [['workers:write'], ['teams:write'], ['kv:write']]) {
        const auth = await key(scopes)
        const res = await call('GET', path('authz-a'), auth)
        expect(res.status, `${scopes} ${path('authz-a')}`).toBe(403)
      }
      const reader = await key(['git-deploy:read'])
      const res = await call('GET', path('authz-a'), reader)
      // Scope admits the request; the unknown installation is a handler 404.
      expect(res.status).toBe(404)
    })
  })

  describe('step-up: protected actions need a second-factor confirmation', () => {
    const stepUpRequired = (res: { status: number; body: any }, action: string) => {
      expect(res.status, JSON.stringify(res.body)).toBe(403)
      expect(res.body.error).toMatchObject({ code: 'OF_STEP_UP_REQUIRED', action })
    }
    const session = (token: string, stepUp?: string): Headers => ({
      authorization: `Session ${token}`,
      'content-type': 'application/json',
      'x-openflare-console-request': '1',
      ...(stepUp ? { 'x-openflare-step-up': stepUp } : {}),
    })
    let token = ''
    let secret = ''
    const code = async () => {
      await pool.query("update plane_mfa_totp set last_step=null where principal_kind='admin'")
      return hotp(base32Decode(secret), totpStep(Date.now()))
    }
    const expireGrace = () =>
      pool.query(
        `update plane_console_sessions set step_up_at = now() - interval '1 hour' where id_hash=$1`,
        [createHash('sha256').update(token).digest('hex')]
      )

    beforeAll(async () => {
      await pool.query('delete from plane_step_up_policy where id = 1')
      await clearSecondFactors(pool, 'admin', 'admin')
      await pool.query("delete from plane_mfa_attempts where principal_kind='admin'")
      const signedIn = await call(
        'POST',
        '/api/v1/auth/sign-in',
        {
          'content-type': 'application/json',
        },
        { login: 'admin', password: PASSWORD }
      )
      const started = await call(
        'POST',
        '/api/v1/auth/mfa/totp',
        session(signedIn.body.data.token),
        {
          password: PASSWORD,
        }
      )
      secret = started.body.data.secret
      const confirmed = await call(
        'POST',
        '/api/v1/auth/mfa/totp/confirm',
        session(signedIn.body.data.token),
        { code: hotp(base32Decode(secret), totpStep(Date.now())) }
      )
      expect(confirmed.status).toBe(200)
      token = confirmed.body.data.token
    })

    afterAll(async () => {
      await pool.query('delete from plane_step_up_policy where id = 1')
      await clearSecondFactors(pool, 'admin', 'admin')
      await pool.query("delete from plane_mfa_attempts where principal_kind='admin'")
    })

    it('missing step-up and expired grace are refused', async () => {
      await expireGrace()
      stepUpRequired(
        await call('POST', '/api/v1/api-keys', session(token), { label: 'x', scopes: ['*'] }),
        'api_keys.create'
      )
      stepUpRequired(
        await call('DELETE', worker('authz-a', 'app'), session(token)),
        'workers.delete'
      )
      stepUpRequired(
        await call('PUT', worker('authz-a', 'app') + '/secrets/TOKEN', session(token), {
          value: 'x',
        }),
        'workers.secret.set'
      )
      stepUpRequired(await call('GET', '/api/v1/audit-events', session(token)), 'audit.read')
      // Adding another factor counts too (the existing one must confirm it).
      stepUpRequired(
        await call('POST', '/api/v1/auth/mfa/totp', session(token), { password: PASSWORD }),
        'auth.mfa.enroll'
      )
      expect(await workerExists('authz-a', 'app')).toBe(true)
    })

    it('a step-up token for another action or resource is refused', async () => {
      const policy = await call('PUT', '/api/v1/auth/step-up/policy', admin, {
        actions: { 'workers.delete': 'always', 'workers.secret.set': 'always' },
      })
      expect(policy.status).toBe(200)
      const minted = await call('POST', '/api/v1/auth/verify', session(token), {
        purpose: 'step_up',
        method: 'totp',
        code: await code(),
        action: 'workers.secret.set',
        resource: worker('authz-a', 'app') + '/secrets/OTHER',
      })
      expect(minted.status).toBe(200)
      const stepUp = minted.body.data.stepUpToken as string
      // Another action on the same worker.
      stepUpRequired(
        await call('DELETE', worker('authz-a', 'app'), session(token, stepUp)),
        'workers.delete'
      )
      // The same action on another resource.
      stepUpRequired(
        await call('PUT', worker('authz-a', 'app') + '/secrets/TOKEN', session(token, stepUp), {
          value: 'pwned',
        }),
        'workers.secret.set'
      )
      // A token is no substitute for the session it was minted for.
      const other = await key(['*'])
      const viaKey = await call('DELETE', worker('authz-a', 'kv'), {
        ...other,
        'x-openflare-step-up': stepUp,
      })
      expect(viaKey.body?.error?.code).not.toBe('OF_STEP_UP_REQUIRED')
      expect(await workerExists('authz-a', 'app')).toBe(true)
    })

    it('keeps the build-registry revision lookup scoped to the shim credential', async () => {
      const path = '/api/internal/build-registry/credential-revisions/authz-a'
      const wildcard = await key(['*'])
      for (const headers of [
        { 'content-type': 'application/json' },
        admin,
        wildcard,
        viewerA,
        bearer('ofw_' + '0'.repeat(64)),
      ]) {
        const refused = await call('GET', path, headers)
        expect(refused.status).toBe(401)
        expect(refused.body.error.code).toBe('OF_BUILD_REGISTRY_REVISION_UNAUTHORIZED')
      }
      const valid = await call(
        'GET',
        path,
        bearer(buildRegistryRevisionAccessToken(BUILD_REGISTRY_SECRET))
      )
      expect(valid.status).toBe(200)
      expect(valid.body.data).toEqual({ teamId: 'authz-a', revision: 1 })
    })

    it('hides system build-registry credentials from members and other teams', async () => {
      const ref = 'rc_' + 'a'.repeat(24)
      await pool.query(
        `insert into plane_registry_credentials
           (credential_ref, team_id, name, registry, username, password, repository_prefix, kind)
         values ($1,'authz-a','__build_registry_pull','registry.example.test','of1.pull.authz-a.1',
                 'derived-password','authz-a/','build_registry_pull')
         on conflict (credential_ref) do nothing`,
        [ref]
      )
      try {
        const path = `/api/v1/teams/authz-a/registry-credentials`
        const listed = await call('GET', path, viewerA)
        expect(listed.status).toBe(200)
        expect(listed.body.data.credentials.some((entry: any) => entry.credentialRef === ref)).toBe(
          false
        )
        expect(JSON.stringify(listed.body)).not.toContain('derived-password')
        expect((await call('GET', `${path}/${ref}`, viewerA)).status).toBe(404)
        // A viewer is refused before the route can even look the row up; the
        // audit row above shows the read path hides it.
        expect((await call('PATCH', `${path}/${ref}`, viewerA, { password: 'pwned' })).status).toBe(
          403
        )
        expect((await call('DELETE', `${path}/${ref}`, viewerA)).status).toBe(403)
        // Even the master token and another team cannot address the hidden row
        // through the credential routes.
        expect((await call('GET', `${path}/${ref}`, admin)).status).toBe(404)
        expect((await call('PATCH', `${path}/${ref}`, admin, { password: 'pwned' })).status).toBe(
          404
        )
        expect((await call('DELETE', `${path}/${ref}`, admin)).status).toBe(404)
        expect(
          (await call('GET', `/api/v1/teams/authz-b/registry-credentials/${ref}`, admin)).status
        ).toBe(404)
        const stored = await pool.query(
          'select password from plane_registry_credentials where credential_ref=$1',
          [ref]
        )
        expect(stored.rows[0].password).toBe('derived-password')
      } finally {
        await pool.query('delete from plane_registry_credentials where credential_ref=$1', [ref])
      }
    })

    it('a member credential cannot step up: protected actions are refused with no methods', async () => {
      await pool.query(
        'update plane_teams set allow_member_container_deploy=true where team_id=$1',
        ['authz-b']
      )
      const res = await call('POST', '/api/v1/teams/authz-b/registry-credentials', deployerB, {
        name: 'ghcr',
        registry: 'ghcr.io',
        username: 'bot',
        password: 'registry-password',
        repositoryPrefix: 'acme/',
      })
      stepUpRequired(res, 'registry_credentials.create')
      expect(res.body.error.methods).toEqual([])
      expect(
        (await pool.query("select 1 from plane_registry_credentials where team_id='authz-b'"))
          .rowCount
      ).toBe(0)
      await pool.query(
        'update plane_teams set allow_member_container_deploy=false where team_id=$1',
        ['authz-b']
      )
    })
  })
  describe('member route rules: decided on the routing path', () => {
    const containers = (team: string) => `/api/v1/cells/${CELL}/teams/${team}/containers`
    const upload = `upl_${'a'.repeat(24)}`
    // Each write-like read, spelled plainly and with one percent-encoded
    // unreserved character that the router decodes to the same route.
    const writeLikeReads = (team: string) => [
      [
        `${containers(team)}/buildapp/uploads/${upload}/detection-preview`,
        `${containers(team)}/buildapp/uploads/${upload}/%64etection-preview`,
      ],
      [
        `${containers(team)}/git-deploy/installations`,
        `${containers(team)}/git-deploy/%69nstallations`,
      ],
      [
        `${containers(team)}/git-deploy/installations/900641001/catalog`,
        `${containers(team)}/git-deploy/installations/900641001/%63atalog`,
      ],
      [
        `${containers(team)}/git-deploy/installations/900641001/detection-preview`,
        `${containers(team)}/git-deploy/installations/900641001/%64etection-preview`,
      ],
    ]
    const setAllowA = (allowed: boolean) =>
      pool.query('update plane_teams set allow_member_container_deploy=$2 where team_id=$1', [
        'authz-a',
        allowed,
      ])
    const session = (token: string): Headers => ({
      authorization: `Session ${token}`,
      'content-type': 'application/json',
    })
    async function signIn(login: string, credential: string): Promise<Headers> {
      const res = await call(
        'POST',
        '/api/v1/auth/sign-in',
        { 'content-type': 'application/json' },
        { login, password: credential }
      )
      expect(res.status, JSON.stringify(res.body)).toBe(201)
      return session(res.body.data.token)
    }

    let viewerLogin = ''
    let deployerLogin = ''
    let viewerKey: Headers
    let viewerSession: Headers
    let deployerKey: Headers
    let deployerSession: Headers

    beforeAll(async () => {
      const suffix = Date.now().toString(36)
      viewerLogin = `route-viewer-${suffix}`
      deployerLogin = `route-deployer-${suffix}`
      const v = await ok('POST', '/api/v1/members', {
        login: viewerLogin,
        teamId: 'authz-a',
        role: 'viewer',
      })
      const d = await ok('POST', '/api/v1/members', {
        login: deployerLogin,
        teamId: 'authz-a',
        role: 'deployer',
      })
      viewerKey = bearer(v.data.credential)
      deployerKey = bearer(d.data.credential)
      viewerSession = await signIn(viewerLogin, v.data.credential)
      deployerSession = await signIn(deployerLogin, d.data.credential)
    })

    afterAll(async () => {
      await setAllowA(false)
    })

    it('team members are isolated on worker-log exports and only deployers write them', async () => {
      const collectionA = '/api/v1/teams/authz-a/log-exports'
      const destination = {
        type: 's3',
        endpoint: 'https://minio.example.com',
        bucket: 'authz-logs',
        accessKeyId: 'authz-access',
        secretAccessKey: 'authz-secret',
        region: 'auto',
      }
      const deployerMutation = { ...deployerSession, 'x-openflare-console-request': '1' }
      const viewerMutation = { ...viewerSession, 'x-openflare-console-request': '1' }
      const created = await call('POST', collectionA, deployerMutation, {
        name: 'authz-log-export',
        workerName: 'app',
        destination,
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      const exportId = created.body.data.export.exportId as string
      const detailA = `${collectionA}/${exportId}`
      try {
        expect((await call('GET', collectionA, viewerSession)).status).toBe(200)
        expect((await call('PATCH', detailA, viewerMutation, { enabled: false })).status).toBe(403)
        expect((await call('GET', '/api/v1/teams/authz-b/log-exports', viewerSession)).status).toBe(
          403
        )
        expect(
          (await call('GET', `/api/v1/teams/authz-b/log-exports/${exportId}`, viewerSession)).status
        ).toBe(403)
        // Even a master caller cannot use the id through the wrong team URL:
        // ownership is part of the lookup, so existence does not leak across teams.
        expect(
          (await call('GET', `/api/v1/teams/authz-b/log-exports/${exportId}`, admin)).status
        ).toBe(404)
      } finally {
        expect((await call('DELETE', detailA, deployerMutation)).status).toBe(200)
      }
    })

    it('the API refuses a path that percent-encodes an unreserved character', async () => {
      await setAllowA(false)
      for (const [who, auth] of [
        ['viewer-session', viewerSession],
        ['viewer-key', viewerKey],
        ['deployer-session', deployerSession],
        ['deployer-key', deployerKey],
      ] as [string, Headers][]) {
        for (const [, encoded] of writeLikeReads('authz-a')) {
          const res = await call('GET', encoded!, auth)
          expect(res.status, `${who} ${encoded}`).toBe(400)
        }
      }
    })

    it('legitimately encoded reserved characters still route', async () => {
      // `%2F` and `%20` are not unreserved: the request reaches authorization
      // (and here the member's read grant), not the encoding refusal.
      const res = await call(
        'GET',
        `${containers('authz-a')}/buildapp/uploads/${upload}%2Fx%20y/detection-preview`,
        viewerKey
      )
      expect(res.status).not.toBe(400)
    })

    it('unencoded write-like reads keep their member authorization', async () => {
      await setAllowA(false)
      for (const [who, auth] of [
        ['viewer-session', viewerSession],
        ['viewer-key', viewerKey],
        ['deployer-session', deployerSession],
        ['deployer-key', deployerKey],
      ] as [string, Headers][]) {
        for (const [plain] of writeLikeReads('authz-a')) {
          const res = await call('GET', plain!, auth)
          expect(res.status, `${who} ${plain}`).toBe(403)
        }
      }
      await setAllowA(true)
      for (const auth of [deployerKey, deployerSession]) {
        const res = await call('GET', `${containers('authz-a')}/git-deploy/installations`, auth)
        expect(res.status, JSON.stringify(res.body)).toBe(200)
      }
      for (const auth of [viewerKey, viewerSession]) {
        const res = await call('GET', `${containers('authz-a')}/git-deploy/installations`, auth)
        expect(res.status).toBe(403)
      }
    })

    // The rules themselves, without the encoding refusal in front of them:
    // a bare router dispatching the same route templates to the member
    // authorizer must reach the same decision for both spellings.
    describe('authorizeMemberRoute on a bare router', () => {
      let bare: Hono
      beforeAll(() => {
        bare = new Hono()
        bare.onError((err, c) =>
          c.json(
            { error: err.message },
            (err instanceof OfControlError ? err.status : 500) as 403 | 500
          )
        )
        const handler = async (c: any) => {
          await authorizeMemberRoute(c, { pool } as unknown as AdminDeps, {
            login: c.req.header('x-login')!,
            credentialHash: 'unused',
          })
          return c.json({ admitted: true })
        }
        const base = '/api/v1/cells/:cellId/teams/:teamId/containers'
        bare.get(`${base}/:name/uploads/:uploadId/detection-preview`, handler)
        bare.get(`${base}/git-deploy/installations`, handler)
        bare.get(`${base}/git-deploy/installations/:installationId/catalog`, handler)
        bare.get(`${base}/git-deploy/installations/:installationId/detection-preview`, handler)
      })
      const as = async (login: string, path: string) =>
        (await bare.request(path, { headers: { 'x-login': login } })).status

      it('a viewer is refused both spellings', async () => {
        await setAllowA(true)
        for (const [plain, encoded] of writeLikeReads('authz-a')) {
          expect(await as(viewerLogin, plain!), plain).toBe(403)
          expect(await as(viewerLogin, encoded!), encoded).toBe(403)
        }
      })

      it('a deployer is refused both spellings while member container deploy is off', async () => {
        await setAllowA(false)
        for (const [plain, encoded] of writeLikeReads('authz-a')) {
          expect(await as(deployerLogin, plain!), plain).toBe(403)
          expect(await as(deployerLogin, encoded!), encoded).toBe(403)
        }
      })

      it('a deployer is admitted once member container deploy is on', async () => {
        await setAllowA(true)
        for (const [plain, encoded] of writeLikeReads('authz-a')) {
          expect(await as(deployerLogin, plain!), plain).toBe(200)
          expect(await as(deployerLogin, encoded!), encoded).toBe(200)
        }
      })
    })
  })
})
