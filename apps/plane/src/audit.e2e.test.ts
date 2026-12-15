/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Platform audit log (docs/security/audit-log.md): one event per action
 * category with the right actor, no secret material in the table, the
 * append-only trigger, retention pruning and the master-only read API.
 * Requires DATABASE_URL; skipped otherwise.
 */
import { readFile } from 'node:fs/promises'
import { beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'
import { pruneAuditEvents } from './retention.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'audit-admin-token-0123456789abcdef0000'
const CONSOLE_PASSWORD = 'audit-console-password-0123456789'
const SECRET_VALUE = 'audit-known-secret-7f3c9a1e5b'
const MEMBER_SECRET = 'audit-member-secret-9b1d3f5a7c'
const REGISTRY_PASSWORD = 'audit-registry-pat-2d8e6b4c0a'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

type Headers = Record<string, string>

maybe('audit log e2e', () => {
  let app: ReturnType<typeof createApp>
  let pool: Pool
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`
  const cell = `audit-cell-${suffix}`
  const team = `audit-${suffix}`
  const worker = `/api/v1/cells/${cell}/teams/${team}/workers/app`
  const admin: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const bearer = (token: string): Headers => ({
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  })
  const leaked: string[] = [SECRET_VALUE, MEMBER_SECRET, REGISTRY_PASSWORD]

  async function call(method: string, path: string, headers: Headers, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json: any = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = text
    }
    return { status: res.status, body: json, text, headers: res.headers }
  }

  async function ok(method: string, path: string, body?: unknown, headers = admin) {
    const res = await call(method, path, headers, body)
    expect(res.status, `${method} ${path}: ${res.text}`).toBeLessThan(300)
    return res.body
  }

  async function events(where: string, values: unknown[]): Promise<any[]> {
    const { rows } = await pool.query(
      `select * from plane_audit_events where ${where} order by id`,
      values
    )
    return rows
  }

  let memberLogin: string
  let memberToken: string
  let apiKeyId: string
  let apiKeyToken: string

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      consolePassword: CONSOLE_PASSWORD,
      signing: resolvePlaneSigningKey('audit-signing-secret-test-000000001'),
      secrets: createSecretsCipher('audit-secrets-key-test-0000000000001'),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await ok('POST', '/api/v1/teams', { teamId: team, name: team })
  })

  it('records one event per action category with the acting principal', async () => {
    // Worker lifecycle (master token).
    await ok('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: 'app' })
    await ok('PUT', `${worker}/secrets/API_TOKEN`, { value: SECRET_VALUE })

    // API keys: create, change, use, revoke.
    const key = await ok('POST', '/api/v1/api-keys', {
      label: `audit ${suffix}`,
      scopes: ['teams:read', 'teams:write'],
    })
    apiKeyId = key.data.key.id
    apiKeyToken = key.data.key.token
    leaked.push(apiKeyToken)
    await ok('PATCH', `/api/v1/api-keys/${apiKeyId}`, { label: `audit ${suffix} renamed` })

    // Members: create (credential), team grant, rotate.
    memberLogin = `auditor-${suffix}`
    const member = await ok('POST', '/api/v1/members', {
      login: memberLogin,
      teamId: team,
      role: 'deployer',
    })
    leaked.push(member.data.credential)
    const rotated = await ok('POST', `/api/v1/members/${memberLogin}/rotate`)
    memberToken = rotated.data.credential
    leaked.push(memberToken)
    await ok('PUT', `/api/v1/teams/${team}/members/${memberLogin}`, { role: 'deployer' })

    // A member signs in to the console (login probe), then oversteps.
    await ok('GET', '/api/v1/identity', undefined, {
      ...bearer(memberToken),
      'x-openflare-audit-login': '1',
    })
    const denied = await call('PUT', `${worker}/secrets/MEMBER_TOKEN`, bearer(memberToken), {
      value: MEMBER_SECRET,
    })
    expect(denied.status).toBe(403)

    // Worker-scoped API token.
    const minted = await ok('POST', `${worker}/api-tokens`, {
      label: 'ci',
      scopes: ['logs:read'],
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    })
    leaked.push(minted.data.token)

    // Registry credential (container surface, handler-recorded in its tx).
    await ok('POST', `/api/v1/teams/${team}/registry-credentials`, {
      name: 'ghcr',
      registry: 'ghcr.io',
      username: 'bot',
      password: REGISTRY_PASSWORD,
      repositoryPrefix: 'acme/',
    })

    const byAction = async (action: string) =>
      (
        await events(
          "action=$1 and (team_id=$2 or team_id is null) and occurred_at > now() - interval '5 minutes'",
          [action, team]
        )
      ).at(-1)

    expect(await byAction('worker.create')).toMatchObject({
      actor_kind: 'admin',
      actor_id: 'master',
      team_id: team,
      outcome: 'success',
    })
    expect(
      (
        await events('action=$1 and resource_id=$2', ['worker.secret.set', `${cell}/app/API_TOKEN`])
      )[0]
    ).toMatchObject({ actor_kind: 'admin', team_id: team, outcome: 'success' })
    const created = (await events('action=$1 and resource_id=$2', ['api_key.create', apiKeyId]))[0]
    expect(created).toMatchObject({ actor_kind: 'admin', actor_id: 'master' })
    expect(created.details).toMatchObject({ scopes: ['teams:read', 'teams:write'] })
    expect(
      (await events('action=$1 and resource_id=$2', ['api_key.update', apiKeyId]))[0]
    ).toBeTruthy()
    expect(
      (await events('action=$1 and resource_id=$2', ['member.create', memberLogin])).length
    ).toBe(1)
    expect(
      (await events('action=$1 and resource_id=$2', ['member.rotate', memberLogin])).length
    ).toBe(1)
    expect(await byAction('team.member.grant')).toMatchObject({
      actor_kind: 'admin',
      team_id: team,
    })
    expect(
      (
        await events('action=$1 and resource_id=$2', [
          'worker.secret.set',
          `${cell}/app/MEMBER_TOKEN`,
        ])
      )[0]
    ).toMatchObject({
      actor_kind: 'member',
      actor_id: memberLogin,
      team_id: team,
      outcome: 'denied',
    })
    expect(
      (await events('action=$1 and actor_id=$2', ['member.login', memberLogin]))[0]
    ).toMatchObject({ actor_kind: 'member', outcome: 'success' })
    expect(await byAction('worker.api_token.create')).toMatchObject({
      actor_kind: 'admin',
      team_id: team,
      resource_kind: 'worker_token',
    })
    expect(await byAction('team.create')).toMatchObject({ team_id: team, resource_id: team })
    expect(await byAction('registry_credential.create')).toMatchObject({
      actor_kind: 'admin',
      team_id: team,
    })
  })

  it('records API-key use, denials and credential failures', async () => {
    // A key with teams:write acting on a team-scoped mutation → api_key actor.
    const res = await call('PATCH', `/api/v1/teams/${team}`, bearer(apiKeyToken), {
      name: `${team} renamed`,
    })
    const keyEvents = await events('actor_kind=$1 and actor_id=$2', ['api_key', apiKeyId])
    expect(keyEvents.length).toBeGreaterThan(0)
    expect(keyEvents.at(-1).outcome).toBe(
      res.status < 400 ? 'success' : res.status === 403 ? 'denied' : 'failed'
    )

    // Out-of-scope → denied, attributed to the key.
    expect((await call('DELETE', worker, bearer(apiKeyToken))).status).toBe(403)
    expect(
      (
        await events('actor_id=$1 and outcome=$2 and action=$3', [
          apiKeyId,
          'denied',
          'worker.delete',
        ])
      ).length
    ).toBe(1)

    // Revoked key → auth.failed naming the key id, never the token.
    await ok('DELETE', `/api/v1/api-keys/${apiKeyId}`)
    expect(
      (await events('action=$1 and resource_id=$2', ['api_key.revoke', apiKeyId])).length
    ).toBe(1)
    expect((await call('GET', '/api/v1/teams', bearer(apiKeyToken))).status).toBe(401)
    const failed = (
      await events('action=$1 and actor_kind=$2 and actor_id=$3', [
        'auth.failed',
        'api_key',
        apiKeyId,
      ])
    ).at(-1)
    expect(failed).toMatchObject({ outcome: 'failed' })
    expect(failed.details.reason).toBe('revoked_or_expired')

    // Unknown bearer → auth.failed with an empty actor id.
    const bogus = 'ofk_' + '0'.repeat(48)
    expect((await call('GET', '/api/v1/teams', bearer(bogus))).status).toBe(401)
    const unknown = (
      await events('action=$1 and details->>$2=$3', ['auth.failed', 'reason', 'unknown_credential'])
    ).at(-1)
    expect(unknown).toMatchObject({ actor_kind: 'api_key', actor_id: '' })
  })

  it('carries the request id end to end', async () => {
    const res = await call('POST', `/api/v1/members/${memberLogin}/rotate`, {
      ...admin,
      'x-request-id': `req-${suffix}`,
    })
    expect(res.status).toBe(200)
    leaked.push(res.body.data.credential)
    const requestId = res.headers.get('x-request-id')
    expect(requestId).toMatch(/^[0-9a-f]{24}$/)
    expect(requestId).not.toBe(`req-${suffix}`)
    expect((await events('request_id=$1', [requestId]))[0]).toMatchObject({
      action: 'member.rotate',
      details: expect.objectContaining({ parentRequestId: `req-${suffix}` }),
    })
    expect(await events('request_id=$1', [`req-${suffix}`])).toEqual([])
  })

  it('never stores a known secret value', async () => {
    const { rows } = await pool.query(
      'select row_to_json(e)::text as row from plane_audit_events e'
    )
    const dump = rows.map((r) => r.row).join('\n')
    for (const secret of leaked)
      expect(dump, 'secret leaked into the audit log').not.toContain(secret)
    expect(dump).not.toContain(ADMIN)
  })

  it('serves filters, cursor pagination, exports and console reports to the master token', async () => {
    const first = await call('GET', `/api/v1/audit-events?team=${team}&limit=2`, admin)
    expect(first.status).toBe(200)
    expect(first.body.data.events).toHaveLength(2)
    expect(first.body.data.nextCursor).toBe(first.body.data.events[1].id)
    const second = await call(
      'GET',
      `/api/v1/audit-events?team=${team}&limit=2&cursor=${first.body.data.nextCursor}`,
      admin
    )
    expect(Number(second.body.data.events[0].id)).toBeLessThan(Number(first.body.data.events[1].id))

    const prefixed = await call('GET', '/api/v1/audit-events?action=api_key.*&limit=50', admin)
    expect(prefixed.body.data.events.length).toBeGreaterThan(0)
    for (const e of prefixed.body.data.events) expect(e.action.startsWith('api_key.')).toBe(true)
    const byActor = await call('GET', `/api/v1/audit-events?actor=member:${memberLogin}`, admin)
    expect(byActor.body.data.events.every((e: any) => e.actor.id === memberLogin)).toBe(true)
    expect((await call('GET', '/api/v1/audit-events?bogus=1', admin)).status).toBe(400)

    const csv = await call('GET', `/api/v1/audit-events?team=${team}&format=csv`, admin)
    expect(csv.status).toBe(200)
    expect(csv.headers.get('content-type')).toContain('text/csv')
    expect(csv.text.split('\r\n')[0]).toBe(
      'id,occurred_at,actor_kind,actor_id,team_id,action,resource_kind,resource_id,outcome,request_id,source_ip,details'
    )
    expect(csv.text).toContain('worker.create')
    const json = await call('GET', `/api/v1/audit-events?team=${team}&format=json`, admin)
    expect(Array.isArray(json.body)).toBe(true)
    expect((await events('action=$1', ['audit.export'])).length).toBeGreaterThanOrEqual(2)

    const report = await call('POST', '/api/v1/audit-events', admin, {
      action: 'console.login.failed',
      outcome: 'failed',
      actorId: 'admin',
      sourceIp: '198.51.100.9',
      details: { password: 'typed-wrong' },
    })
    expect(report.status).toBe(201)
    const reported = (await events('action=$1', ['console.login.failed'])).at(-1)
    expect(reported.details).toMatchObject({ password: '[redacted]', clientIp: '198.51.100.9' })
    // The console cannot forge plane-side history.
    expect(
      (await call('POST', '/api/v1/audit-events', admin, { action: 'api_key.create' })).status
    ).toBe(400)
  })

  it('rejects audit reports from an admin console session; only the master bearer reports', async () => {
    const signIn = await call(
      'POST',
      '/api/v1/auth/sign-in',
      { 'content-type': 'application/json' },
      { login: 'admin', password: CONSOLE_PASSWORD }
    )
    expect(signIn.status, signIn.text).toBe(201)
    const sessionToken = signIn.body.data.token as string
    expect(sessionToken).toMatch(/^ofs_[0-9a-f]{64}$/)
    const forged = await call(
      'POST',
      '/api/v1/audit-events',
      {
        authorization: `Session ${sessionToken}`,
        'content-type': 'application/json',
        'x-openflare-console-request': '1',
      },
      { action: 'console.forged.by.session', actorId: 'victim-admin', outcome: 'success' }
    )
    expect(forged.status).toBe(403)
    expect(forged.body.error.code).toBe('OF_AUDIT_MASTER_ONLY')
    // Nothing was planted under the forged action; the 403 itself is the
    // denied middleware row attributed to the session principal.
    expect((await events('action=$1', ['console.forged.by.session'])).length).toBe(0)
    // The master-bearer path is unchanged.
    const reported = await call('POST', '/api/v1/audit-events', admin, {
      action: 'console.forged.by.session',
      actorId: 'victim-admin',
      outcome: 'success',
    })
    expect(reported.status).toBe(201)
    expect((await events('action=$1', ['console.forged.by.session'])).length).toBe(1)
  })

  it('is append-only except for the retention sweep', async () => {
    const [row] = await events('team_id=$1', [team])
    await expect(
      pool.query('update plane_audit_events set action=$1 where id=$2', ['tampered', row.id])
    ).rejects.toThrow(/append-only/)
    await expect(
      pool.query('delete from plane_audit_events where id=$1', [row.id])
    ).rejects.toThrow(/append-only/)

    // Age one row past retention; the sweep removes it and nothing newer.
    const old = await pool.query(
      `insert into plane_audit_events (actor_kind, actor_id, action, occurred_at)
       values ('system', 'test', 'test.ancient', now() - interval '400 days') returning id`
    )
    expect(await pruneAuditEvents(pool, 0)).toBe(0)
    expect(await pruneAuditEvents(pool, 365)).toBeGreaterThanOrEqual(1)
    expect((await events('id=$1', [old.rows[0].id])).length).toBe(0)
    expect((await events('id=$1', [row.id])).length).toBe(1)
    // The prune switch is transaction-local: plain deletes are still refused.
    await expect(
      pool.query('delete from plane_audit_events where id=$1', [row.id])
    ).rejects.toThrow(/append-only/)
  })

  it('keeps a team’s audit history after the team is deleted', async () => {
    const doomed = `audit-gone-${suffix}`
    await ok('POST', '/api/v1/teams', { teamId: doomed, name: doomed })
    const res = await call('DELETE', `/api/v1/teams/${doomed}`, admin)
    expect(res.status, res.text).toBeLessThan(300)
    const kept = await events('team_id=$1', [doomed])
    expect(kept.map((e) => e.action)).toEqual(
      expect.arrayContaining(['team.create', 'team.delete'])
    )
  })
})
