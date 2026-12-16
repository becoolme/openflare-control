/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Step-up policy storage and API against Postgres: defaults without a row,
 * partial updates, presets, validation, persistence and the
 * `auth.policy.updated` audit event. Access control for non-master
 * principals is pinned in authz.e2e.test.ts.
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
import { STEP_UP_ACTIONS } from './stepUp/catalog.js'
import { presetModes } from './stepUp/policy.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'stepup-admin-token-0123456789abcdef00'
const POLICY = '/api/v1/auth/step-up/policy'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('step-up policy e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  // The audit table is append-only: only look at events after this id.
  let auditFloor = 0

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }

  async function lastPolicyEvents(): Promise<any[]> {
    const { rows } = await pool.query(
      `select actor_kind, actor_id, action, resource_kind, resource_id, outcome, details
         from plane_audit_events
        where action = 'auth.policy.updated' and outcome = 'success' and id > $1
        order by id`,
      [auditFloor]
    )
    return rows
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    await pool.query('delete from plane_step_up_policy')
    const { rows } = await pool.query('select coalesce(max(id), 0) as id from plane_audit_events')
    auditFloor = Number(rows[0].id)
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      signing: resolvePlaneSigningKey('stepup-signing-secret-test-000000001'),
      secrets: createSecretsCipher('stepup-secrets-key-test-0000000000001'),
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
    })
  })

  afterAll(async () => {
    await pool?.query('delete from plane_step_up_policy')
    await pool?.end()
  })

  it('serves the catalog', async () => {
    const res = await call('GET', '/api/v1/auth/step-up/actions')
    expect(res.status).toBe(200)
    const actions = res.body.data.categories.flatMap((c: any) => c.actions)
    expect(actions.length).toBe(STEP_UP_ACTIONS.length)
    expect(actions.find((a: any) => a.id === 'auth.policy.update')).toEqual({
      id: 'auth.policy.update',
      label: 'Change the step-up policy',
      risk: 'critical',
      recommended: 'grace',
      alwaysProtected: true,
      mutation: true,
      reserved: false,
    })
  })

  it('returns the Recommended policy while no row is stored', async () => {
    const res = await call('GET', POLICY)
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({
      preset: 'recommended',
      requireEnrollment: 'off',
      requireEnrollmentMin: 'off',
      signInRequired: true,
      graceMinutes: 5,
      memberBearerAllowed: false,
      actions: presetModes('recommended'),
      updatedAt: null,
      updatedBy: null,
    })
    expect((await pool.query('select 1 from plane_step_up_policy')).rowCount).toBe(0)
  })

  it('applies a partial update, persists it and audits a before/after diff', async () => {
    const res = await call('PUT', POLICY, {
      graceMinutes: 15,
      requireEnrollment: 'admin',
      actions: { 'workers.deploy': 'always', 'workers.secret.set': 'always' },
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.data).toMatchObject({
      preset: 'custom',
      requireEnrollment: 'admin',
      signInRequired: true,
      graceMinutes: 15,
      memberBearerAllowed: false,
      updatedBy: 'admin:master',
    })
    expect(res.body.data.actions['workers.deploy']).toBe('always')
    expect(res.body.data.actions['workers.delete']).toBe('grace')
    expect(res.body.data.updatedAt).toEqual(expect.any(String))
    expect((await call('GET', POLICY)).body.data).toEqual(res.body.data)

    const { rows } = await pool.query('select actions from plane_step_up_policy where id = 1')
    expect(rows[0].actions['workers.deploy']).toBe('always')

    const events = await lastPolicyEvents()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actor_kind: 'admin',
      actor_id: 'master',
      resource_kind: 'auth.policy',
      resource_id: 'step-up',
      outcome: 'success',
    })
    expect(events[0].details).toEqual({
      presetBefore: 'recommended',
      presetAfter: 'custom',
      settings: [
        { field: 'requireEnrollment', before: 'off', after: 'admin' },
        { field: 'graceMinutes', before: 5, after: 15 },
      ],
      actionChanges: [
        { action: 'workers.secret.set', before: 'grace', after: 'always' },
        { action: 'workers.deploy', before: 'off', after: 'always' },
      ],
      actionChangesTotal: 2,
    })
  })

  it('applies a preset, keeping omitted settings, with a capped diff', async () => {
    const res = await call('PUT', POLICY, { preset: 'strict' })
    expect(res.status).toBe(200)
    expect(res.body.data.preset).toBe('strict')
    expect(res.body.data.graceMinutes).toBe(15)
    expect(res.body.data.actions).toEqual(presetModes('strict'))
    const events = await lastPolicyEvents()
    expect(events).toHaveLength(2)
    const details = events[1].details
    expect(details.preset).toBe('strict')
    expect(details.settings).toEqual([])
    expect(details.actionChangesTotal).toBeGreaterThan(30)
    expect(details.actionChanges).toHaveLength(30)

    const off = await call('PUT', POLICY, { preset: 'off', graceMinutes: 1 })
    expect(off.body.data.preset).toBe('off')
    expect(off.body.data.actions['auth.policy.update']).toBe('grace')
    expect(off.body.data.actions['workers.delete']).toBe('off')
  })

  it('rejects invalid updates without changing the policy or auditing', async () => {
    const before = (await call('GET', POLICY)).body.data
    const events = (await lastPolicyEvents()).length
    for (const [body, code] of [
      [{ actions: { 'auth.mfa.enroll': 'off' } }, 'OF_STEP_UP_ALWAYS_PROTECTED'],
      [{ actions: { 'members.mfa.reset': 'off' }, graceMinutes: 9 }, 'OF_STEP_UP_ALWAYS_PROTECTED'],
      [{ actions: { 'workers.nuke': 'grace' } }, 'OF_STEP_UP_UNKNOWN_ACTION'],
      [{ graceMinutes: 0 }, undefined],
      [{ graceMinutes: 61 }, undefined],
      [{ requireEnrollment: 'members' }, undefined],
      [{ unknownField: true }, undefined],
    ] as [unknown, string | undefined][]) {
      const res = await call('PUT', POLICY, body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      if (code) expect(res.body.error.code).toBe(code)
    }
    expect((await call('GET', POLICY)).body.data).toEqual(before)
    expect((await lastPolicyEvents()).length).toBe(events)
  })

  it('restores Recommended explicitly', async () => {
    const res = await call('PUT', POLICY, {
      preset: 'recommended',
      requireEnrollment: 'off',
      graceMinutes: 5,
    })
    expect(res.body.data.preset).toBe('recommended')
    expect(res.body.data.actions).toEqual(presetModes('recommended'))
  })

  it('resets a single action to Recommended with null', async () => {
    const changed = await call('PUT', POLICY, { actions: { 'teams.delete': 'always' } })
    expect(changed.body.data.preset).toBe('custom')
    const reset = await call('PUT', POLICY, { actions: { 'teams.delete': null } })
    expect(reset.status).toBe(200)
    expect(reset.body.data.actions['teams.delete']).toBe(presetModes('recommended')['teams.delete'])
    expect(reset.body.data.preset).toBe('recommended')
  })
})
