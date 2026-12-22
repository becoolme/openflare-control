/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Team-owner role end-to-end contract. The matrix this pins is documented in
 * docs/security/authorization-inventory.md: owner inherits deployer powers in
 * its own team, governs that team's memberships and member-policy switch, and
 * crosses neither the account-administration nor the instance-administration
 * boundary. Personal member API keys deliberately never become membership
 * governance credentials.
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'
import { applySchema } from './applySchema.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'team-owner-admin-token-0123456789abcdef'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    this.objects.set(key, body)
    return { key, sha256: createHash('sha256').update(body).digest('hex') }
  }
  async get(key: string) {
    const body = this.objects.get(key)
    if (!body) return null
    return {
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body)
          controller.close()
        },
      }),
      bytes: body.byteLength,
    }
  }
}

type Headers = Record<string, string>

function connectionFor(database: string) {
  const parsed = new URL(url ?? 'postgresql://skipped/')
  parsed.pathname = `/${database}`
  return parsed.toString()
}

maybe('team owner role e2e', () => {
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

  async function signIn(login: string, credential: string): Promise<Headers> {
    const res = await call(
      'POST',
      '/api/v1/auth/sign-in',
      { 'content-type': 'application/json' },
      { login, password: credential }
    )
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    return {
      authorization: `Session ${res.body.data.token}`,
      'content-type': 'application/json',
      'x-openflare-console-request': '1',
    }
  }

  interface Fixture {
    team: string
    ownerLogin: string
    ownerCredential: string
    ownerSession: Headers
    ownerBearer: Headers
    viewer: Headers
    deployer: Headers
    targetLogin: string
    targetCredential: string
  }

  async function fixture(label: string): Promise<Fixture> {
    const suffix = `${label}${randomBytes(4).toString('hex')}`.toLowerCase()
    const team = `to-${suffix}`.slice(0, 60)
    await ok('POST', '/api/v1/teams', { teamId: team, name: team })
    const make = async (login: string, role: string) => {
      const created = await ok('POST', '/api/v1/members', { login, teamId: team, role })
      return created.data.credential as string
    }
    const short = randomBytes(3).toString('hex')
    const ownerLogin = `ow-${short}`
    const ownerCredential = await make(ownerLogin, 'owner')
    const viewerCredential = await make(`vw-${short}`, 'viewer')
    const deployerCredential = await make(`dp-${short}`, 'deployer')
    const targetLogin = `tg-${short}`
    const targetCredential = await make(targetLogin, 'viewer')
    return {
      team,
      ownerLogin,
      ownerCredential,
      ownerSession: await signIn(ownerLogin, ownerCredential),
      ownerBearer: bearer(ownerCredential),
      viewer: bearer(viewerCredential),
      deployer: bearer(deployerCredential),
      targetLogin,
      targetCredential,
    }
  }

  const grantPath = (team: string, login: string) =>
    `/api/v1/teams/${team}/members/${encodeURIComponent(login)}`

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      signing: resolvePlaneSigningKey('team-owner-signing-secret-test-000001'),
      secrets: createSecretsCipher('team-owner-secrets-key-test-000000001'),
      activationAckTimeoutMs: 0,
      bundleStore: new MemoryBundles(),
      metrics: testMetricsStore(),
    })
  })

  afterAll(async () => {
    await pool.end()
  })

  it('enforces the documented owner/deployer/viewer permission matrix', async () => {
    const f = await fixture('matrix')
    const listPath = `/api/v1/teams/${f.team}/members`

    const list = await call('GET', listPath, f.ownerSession)
    expect(list.status, JSON.stringify(list.body)).toBe(200)
    expect(list.body.data.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ login: f.ownerLogin, role: 'owner' }),
        expect.objectContaining({ login: f.targetLogin, role: 'viewer' }),
      ])
    )

    for (const [who, auth] of [
      ['viewer', f.viewer],
      ['deployer', f.deployer],
    ] as const) {
      for (const [what, res] of [
        ['list', await call('GET', listPath, auth)],
        ['grant', await call('PUT', grantPath(f.team, f.targetLogin), auth, { role: 'deployer' })],
        ['revoke', await call('DELETE', grantPath(f.team, f.targetLogin), auth)],
        [
          'team policy',
          await call('PATCH', `/api/v1/teams/${f.team}`, auth, {
            allowMemberContainerDeploy: true,
          }),
        ],
      ] as const) {
        expect(res.status, `${who} ${what}: ${JSON.stringify(res.body)}`).toBe(403)
        expect(res.body.error.code, `${who} ${what} code`).toBe('OF_TEAM_OWNER_REQUIRED')
      }
    }

    // Owner inherits the deployer write surface in its own team. A project
    // create is the low-side-effect proof; viewers remain denied at admission.
    const project = await call('POST', `/api/v1/teams/${f.team}/projects`, f.ownerSession, {
      name: 'owner-project',
    })
    expect(project.status, JSON.stringify(project.body)).toBe(201)
    expect(
      (await call('POST', `/api/v1/teams/${f.team}/projects`, f.viewer, { name: 'viewer-project' }))
        .status
    ).toBe(403)

    // The owner-only team-policy switch is available to an owner, while the
    // instance-operated parts of the team resource stay closed to members.
    expect(
      (
        await call('PATCH', `/api/v1/teams/${f.team}`, f.ownerSession, {
          allowMemberContainerDeploy: true,
        })
      ).status
    ).toBe(200)
    for (const body of [
      { name: 'renamed' },
      { plan: 'Enterprise' },
      { quotas: { workersMax: 9 } },
    ]) {
      const res = await call('PATCH', `/api/v1/teams/${f.team}`, f.ownerSession, body)
      expect(res.status, JSON.stringify({ body, res: res.body })).toBe(403)
      expect(res.body.error.message).toContain('instance owners and admins')
    }

    // Account administration is not delegated by a team role.
    expect(
      (
        await call('POST', '/api/v1/members', f.ownerSession, {
          login: `new-${randomBytes(3).toString('hex')}`,
          teamId: f.team,
          role: 'viewer',
        })
      ).status
    ).toBe(403)
    expect((await call('DELETE', `/api/v1/members/${f.targetLogin}`, f.ownerSession)).status).toBe(
      403
    )

    // A member bearer cannot step up. The owner is past the authorization
    // boundary when the refusal is the cataloged teams.member.grant step-up
    // challenge rather than the viewer/deployer authorization denial.
    const stepup = await call('PUT', grantPath(f.team, f.targetLogin), f.ownerBearer, {
      role: 'deployer',
    })
    expect(stepup.status, JSON.stringify(stepup.body)).toBe(403)
    expect(stepup.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'teams.member.grant',
    })
    expect(stepup.body.error.methods).toEqual([])
  })

  it('transfers ownership, protects the last owner, and audits role changes', async () => {
    const f = await fixture('transfer')
    const self = grantPath(f.team, f.ownerLogin)
    const target = grantPath(f.team, f.targetLogin)

    for (const attempt of [
      () => call('PUT', self, f.ownerSession, { role: 'deployer' }),
      () => call('DELETE', self, f.ownerSession),
    ]) {
      const res = await attempt()
      expect(res.status, JSON.stringify(res.body)).toBe(409)
      expect(res.body.error.code).toBe('OF_TEAM_LAST_OWNER')
    }

    const promote = await call('PUT', target, f.ownerSession, { role: 'owner' })
    expect(promote.status, JSON.stringify(promote.body)).toBe(200)
    expect(promote.body.data.role).toBe('owner')

    const audit = await pool.query(
      `select actor_kind, actor_id, team_id, action, resource_kind, resource_id, outcome, details
         from plane_audit_events
        where team_id=$1 and action='team.member.grant' and resource_id=$2
        order by id desc limit 1`,
      [f.team, f.targetLogin]
    )
    expect(audit.rows[0]).toMatchObject({
      actor_kind: 'member',
      actor_id: f.ownerLogin,
      team_id: f.team,
      resource_kind: 'member',
      outcome: 'success',
    })
    expect(audit.rows[0].details).toMatchObject({ role: 'owner', previousRole: 'viewer' })

    // Once a second owner exists, demoting the first one is a transfer. The
    // old owner immediately loses the governance surface even though it is
    // still a deployer of the team.
    expect((await call('PUT', self, f.ownerSession, { role: 'deployer' })).status).toBe(200)
    expect((await call('PUT', target, f.ownerSession, { role: 'viewer' })).status).toBe(403)

    const targetSession = await signIn(f.targetLogin, f.targetCredential)
    expect((await call('DELETE', self, targetSession)).status).toBe(200)

    // An instance owner/admin may deliberately remove the last owner. Zero
    // owners is the documented upgrade state and remains a valid end state.
    expect((await call('DELETE', target, admin)).status).toBe(200)
    const remaining = await pool.query(
      `select count(*)::int as count from plane_team_members where team_id=$1 and role='owner'`,
      [f.team]
    )
    expect(remaining.rows[0].count).toBe(0)
  })

  it('lets an owner deploy like a deployer inside the mutation transaction', async () => {
    const f = await fixture('deploy')
    const cell = `tocell${randomBytes(4).toString('hex')}`
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    const created = await call('POST', `/api/v1/cells/${cell}/workers`, admin, {
      teamId: f.team,
      name: 'app',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const path = `/api/v1/cells/${cell}/teams/${f.team}/workers/app/deploy-source`
    const source = {
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: `// ${randomBytes(4).toString('hex')}\nexport default { fetch() { return new Response('ok') } }\n`,
        },
      ],
    }
    // The admission layer already proved the point at request start; the
    // regression this pins is the in-transaction grant revalidation, which
    // must treat the owner as deploy-capable too.
    const state = await call(
      'GET',
      `/api/v1/cells/${cell}/teams/${f.team}/workers/app/deployment-state`,
      admin
    )
    expect(state.status, JSON.stringify(state.body)).toBe(200)
    const res = await call('POST', path, f.ownerBearer, {
      ...source,
      baseVersionId: state.body.data.activeVersionId,
    })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const denied = await call('POST', path, f.viewer, {
      ...source,
      baseVersionId: state.body.data.activeVersionId,
    })
    expect(denied.status).toBe(403)
  })

  it('counts only active owners when protecting the last owner', async () => {
    const f = await fixture('revoked')
    const self = grantPath(f.team, f.ownerLogin)
    const target = grantPath(f.team, f.targetLogin)

    // Two active owners: either one can still be demoted. Once the second
    // owner's account is revoked its grant row is inert — a revoked account
    // can never exercise a role — so the remaining active owner is the last
    // one again and self-service demotion or removal closes.
    expect((await call('PUT', target, f.ownerSession, { role: 'owner' })).status).toBe(200)
    expect((await call('PUT', self, f.ownerSession, { role: 'deployer' })).status).toBe(200)

    const restore = await call('PUT', self, await signIn(f.targetLogin, f.targetCredential), {
      role: 'owner',
    })
    expect(restore.status, JSON.stringify(restore.body)).toBe(200)
    expect((await call('DELETE', `/api/v1/members/${f.targetLogin}`, admin)).status).toBe(200)

    for (const attempt of [
      () => call('PUT', self, f.ownerSession, { role: 'deployer' }),
      () => call('DELETE', self, f.ownerSession),
    ]) {
      const res = await attempt()
      expect(res.status, JSON.stringify(res.body)).toBe(409)
      expect(res.body.error.code).toBe('OF_TEAM_LAST_OWNER')
    }
    // An instance owner/admin can still deliberately retire the last one.
    expect((await call('DELETE', self, admin)).status).toBe(200)
  })

  it('does not turn a member API key into a membership-governance credential', async () => {
    const f = await fixture('memberkey')
    const mintKey = async (scopes: string[]) => {
      const minted = await call('POST', '/api/v1/auth/member-api-keys', f.ownerSession, {
        label: 'owner automation',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        scopes,
        password: f.ownerCredential,
      })
      expect(minted.status, JSON.stringify(minted.body)).toBe(201)
      return bearer(minted.body.data.key.token)
    }
    const wildcard = await mintKey(['*'])

    // Positive control: the key is valid and inherits the owner's deploy-capable
    // project surface. Governance routes are the deliberate exception, under a
    // wildcard scope and under the narrower teams scope alike.
    expect(
      (await call('POST', `/api/v1/teams/${f.team}/projects`, wildcard, { name: 'key-project' }))
        .status
    ).toBe(201)
    for (const [label, key] of [
      ['*', wildcard],
      ['teams:write', await mintKey(['teams:write'])],
    ] as const) {
      for (const [method, path, body] of [
        ['GET', `/api/v1/teams/${f.team}/members`, undefined],
        ['PUT', grantPath(f.team, f.targetLogin), { role: 'deployer' }],
        ['DELETE', grantPath(f.team, f.targetLogin), undefined],
        ['PATCH', `/api/v1/teams/${f.team}`, { allowMemberContainerDeploy: true }],
      ] as [string, string, unknown?][]) {
        const res = await call(method, path, key, body)
        expect(res.status, `${label} ${method} ${path}: ${JSON.stringify(res.body)}`).toBe(403)
      }
    }
  })

  it('invites can assign a first team owner without a manual database step', async () => {
    const f = await fixture('invite')
    const email = `owner-${randomBytes(4).toString('hex')}@example.test`
    const invite = await call('POST', '/api/v1/invites', admin, {
      email,
      platformRole: 'member',
      teamId: f.team,
      teamRole: 'owner',
    })
    expect(invite.status, JSON.stringify(invite.body)).toBe(201)
    expect(invite.body.data.invite.teamRole).toBe('owner')

    const login = `in-${randomBytes(3).toString('hex')}`
    const accepted = await call(
      'POST',
      '/api/v1/invites/accept',
      { 'content-type': 'application/json' },
      {
        token: invite.body.data.token,
        login,
        password: `Aa1!${randomBytes(18).toString('hex')}`,
      }
    )
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201)
    const grant = await pool.query(
      'select role from plane_team_members where team_id=$1 and login=$2',
      [f.team, login]
    )
    expect(grant.rows[0]?.role).toBe('owner')
  })

  it('upgrades an existing install to the documented zero-or-more-owner state', async () => {
    const database = `ofto${randomBytes(6).toString('hex')}`
    const adminPool = new Pool({ connectionString: connectionFor('postgres') })
    await adminPool.query(`create database ${database}`)
    const migrationPool = new Pool({ connectionString: connectionFor(database) })
    try {
      const oldSchema = readFileSync(
        path.join(root, 'contract/migrations/published/v0.10.2/schema.sql'),
        'utf8'
      )
      await migrationPool.query(oldSchema)
      await migrationPool.query(
        `insert into plane_teams (team_id, name) values ('upgrade-team','Upgrade Team')`
      )
      await migrationPool.query(
        `insert into plane_members (login, credential_hash) values
           ('upgrade-viewer','v'), ('upgrade-deployer','d')`
      )
      await migrationPool.query(
        `insert into plane_team_members (team_id, login, role) values
           ('upgrade-team','upgrade-viewer','viewer'),
           ('upgrade-team','upgrade-deployer','deployer')`
      )

      await applySchema(migrationPool)
      // Bootstrapping is idempotent: a second apply must leave both the new
      // constraint and the pre-existing membership rows untouched.
      await applySchema(migrationPool)

      const roles = await migrationPool.query(
        'select login, role from plane_team_members where team_id=$1 order by login',
        ['upgrade-team']
      )
      expect(roles.rows).toEqual([
        { login: 'upgrade-deployer', role: 'deployer' },
        { login: 'upgrade-viewer', role: 'viewer' },
      ])
      const owners = await migrationPool.query(
        `select count(*)::int as count from plane_team_members where team_id='upgrade-team' and role='owner'`
      )
      expect(owners.rows[0].count).toBe(0)
      await migrationPool.query(
        `insert into plane_members (login, credential_hash) values ('upgrade-owner','o')`
      )
      await expect(
        migrationPool.query(
          `insert into plane_team_members (team_id, login, role) values ('upgrade-team','upgrade-owner','owner')`
        )
      ).resolves.toMatchObject({ rowCount: 1 })
      const constraint = await migrationPool.query(
        `select pg_get_constraintdef(oid) as definition from pg_constraint where conname='plane_team_members_role_check'`
      )
      expect(constraint.rows[0].definition).toContain('owner')
    } finally {
      await migrationPool.end().catch(() => {})
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          await adminPool.query(`drop database if exists ${database}`)
          break
        } catch {
          // ignore: a just-closed migration connection can still hold the database; retry the drop
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
      await adminPool.end()
    }
  }, 60_000)
})
