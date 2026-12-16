/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Metric alert state in Postgres and the alert list route: admin sees every
 * alert, a team member only their own team's, host/cell alerts are admin-only.
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { Hono } from 'hono'
import { registerMetricsRoutes } from './admin/metrics.js'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import {
  ALERT_SUBJECT_MAX_BYTES,
  ALERT_TEAM_ID_MAX_BYTES,
  pgAlertStateStore,
  type AlertEvent,
} from './metrics/alerts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'metric-alerts-e2e-token'

maybe('metric alerts e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const tag = suffix.replace(/-/g, '').slice(-12)
  const teamA = `alert-a-${suffix}`
  const teamB = `alert-b-${suffix}`

  async function call(path: string, auth = `Bearer ${TOKEN}`, method = 'GET', body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }

  const event = (over: Partial<AlertEvent>): AlertEvent => ({
    rule: 'container_mem',
    subject: `container:${teamA}:ctr:i1`,
    teamId: teamA,
    state: 'firing',
    startedAt: Date.UTC(2026, 5, 1, 12, 0, 0, 123),
    detail: { instance: 'i1', nested: { n: 1 } },
    ...over,
  })

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    await pool.query('delete from plane_metric_alerts')
    await pool.query('delete from plane_alert_rules')
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: {
        put: async () => ({ key: 'x', sha256: 'f'.repeat(64) }),
        get: async () => null,
      },
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
    })
    for (const t of [teamA, teamB]) {
      expect((await call('/api/v1/teams', undefined, 'POST', { teamId: t, name: t })).status).toBe(
        201
      )
    }
  })
  afterAll(async () => {
    await pool.query('delete from plane_metric_alerts')
    await pool.query('delete from plane_alert_rules')
    await pool.end()
  })

  it('round-trips an alert through pgAlertStateStore unchanged', async () => {
    const state = pgAlertStateStore(pool)
    const firing = event({ notified: true })
    await state.save(firing)
    const loaded = await state.load()
    expect([...loaded.values()]).toEqual([firing])

    const resolved = event({ state: 'resolved', notified: true })
    await state.save(resolved)
    expect([...(await state.load()).values()]).toEqual([resolved])
    const [row] = (
      await pool.query('select resolved_at, last_notified_at from plane_metric_alerts')
    ).rows
    expect(row.resolved_at).not.toBeNull()
    expect(row.last_notified_at).not.toBeNull()

    // A pending (unnotified) save clears last_notified_at so evaluation
    // retries its notification on a later round.
    await state.save(event({ notified: false }))
    expect([...(await state.load()).values()]).toEqual([event({ notified: false })])
    const [pending] = (await pool.query('select last_notified_at from plane_metric_alerts')).rows
    expect(pending.last_notified_at).toBeNull()
    await pool.query('delete from plane_metric_alerts')
  })

  it('persists a sanitized byte-bounded identity for malformed alert text', async () => {
    const state = pgAlertStateStore(pool)
    const malformed = event({
      rule: 'user:ar_malformed',
      subject: `container:bad\u0000${'界'.repeat(800)}`,
      teamId: `${teamA}\u0000${'x'.repeat(300)}`,
      detail: { instance: 'i\u0000zero' },
    })
    try {
      await state.save(malformed)
      const loaded = [...(await state.load()).values()].find(
        (alert) => alert.rule === 'user:ar_malformed'
      )
      expect(loaded).toBeDefined()
      expect(loaded?.subject).not.toContain('\u0000')
      expect(Buffer.byteLength(loaded?.subject ?? '', 'utf8')).toBeLessThanOrEqual(
        ALERT_SUBJECT_MAX_BYTES
      )
      expect(loaded?.teamId).not.toContain('\u0000')
      expect(Buffer.byteLength(loaded?.teamId ?? '', 'utf8')).toBeLessThanOrEqual(
        ALERT_TEAM_ID_MAX_BYTES
      )
      expect(loaded?.detail.instance).toBe('izero')
    } finally {
      await pool.query('delete from plane_metric_alerts where rule=$1', ['user:ar_malformed'])
    }
  })

  it('canonicalizes a legacy overlong identity without duplicating alert state', async () => {
    const state = pgAlertStateStore(pool)
    const legacySubject = `container:legacy-${'x'.repeat(2200)}`
    try {
      await pool.query(
        `insert into plane_metric_alerts (rule, subject, team_id, state, started_at)
         values ($1,$2,$3,'firing',$4)`,
        ['user:ar_legacy_long', legacySubject, teamA, new Date(Date.UTC(2026, 5, 1, 12))]
      )
      const first = [...(await state.load()).values()].filter(
        (alert) => alert.rule === 'user:ar_legacy_long'
      )
      expect(first).toHaveLength(1)
      expect(first[0]).toMatchObject({ state: 'firing', teamId: teamA })
      expect(first[0]!.subject).not.toBe(legacySubject)
      expect(Buffer.byteLength(first[0]!.subject, 'utf8')).toBeLessThanOrEqual(
        ALERT_SUBJECT_MAX_BYTES
      )

      await state.save({ ...first[0]!, state: 'resolved' })
      const second = [...(await state.load()).values()].filter(
        (alert) => alert.rule === 'user:ar_legacy_long'
      )
      expect(second).toHaveLength(1)
      expect(second[0]).toMatchObject({ state: 'resolved', subject: first[0]!.subject })
    } finally {
      await pool.query('delete from plane_metric_alerts where rule=$1', ['user:ar_legacy_long'])
    }
  })

  it('prunes only resolved alerts older than the cutoff', async () => {
    const state = pgAlertStateStore(pool)
    await state.save(event({ subject: 'old-resolved', state: 'resolved' }))
    await state.save(event({ subject: 'new-resolved', state: 'resolved' }))
    await state.save(event({ subject: 'old-firing' }))
    await pool.query(
      `update plane_metric_alerts set resolved_at = now() - interval '40 days'
        where subject = 'old-resolved'`
    )
    await state.prune!(Date.now() - 30 * 86_400_000)
    const left = (await pool.query('select subject from plane_metric_alerts')).rows
    expect(left.map((r) => r.subject).sort()).toEqual(['new-resolved', 'old-firing'])
    await pool.query('delete from plane_metric_alerts')
  })

  it('refuses a caller that is neither the admin token nor a member', async () => {
    // Mounted without the /api/v1 auth middleware: the route itself must not
    // fall through to the unfiltered list for an unknown credential.
    const bare = new Hono()
    // Stand-in for the middleware's master verdict, which the route reads.
    bare.use('*', async (c, next) => {
      if (c.req.header('authorization') === `Bearer ${TOKEN}`) c.set('masterPrincipal', true)
      await next()
    })
    registerMetricsRoutes(bare, { pool, adminToken: TOKEN, metrics: testMetricsStore() } as any)
    bare.onError((err: any, c) => c.json({ error: err.message }, err.status ?? 500))
    const res = await bare.request('/api/v1/metrics/alerts', {
      headers: { authorization: 'Bearer ofw_' + '0'.repeat(64) },
    })
    expect(res.status).toBe(403)
    const ok = await bare.request('/api/v1/metrics/alerts', {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(ok.status).toBe(200)
  })

  it('scopes the alert list by credential', async () => {
    const state = pgAlertStateStore(pool)
    await state.save(event({}))
    await state.save(
      event({ subject: `container:${teamB}:ctr:i1`, teamId: teamB, detail: { instance: 'i1' } })
    )
    await state.save(
      event({ subject: `container:${teamA}:old:i1`, state: 'resolved', detail: { instance: 'i1' } })
    )
    await state.save(event({ rule: 'disk_full', subject: 'host:n1:/', teamId: null, detail: {} }))

    const admin = await call('/api/v1/metrics/alerts')
    expect(admin.status).toBe(200)
    expect(admin.body.data.alerts.map((a: any) => a.subject).sort()).toEqual(
      [`container:${teamA}:ctr:i1`, `container:${teamB}:ctr:i1`, 'host:n1:/'].sort()
    )
    const all = await call('/api/v1/metrics/alerts?state=all')
    expect(all.body.data.alerts).toHaveLength(4)

    const created = await call('/api/v1/members', undefined, 'POST', {
      login: `al${tag}`,
      teamId: teamA,
      role: 'viewer',
    })
    expect(created.status).toBe(201)
    const member = `Bearer ${created.body.data.credential}`
    const mine = await call('/api/v1/metrics/alerts', member)
    expect(mine.status).toBe(200)
    expect(mine.body.data.alerts.map((a: any) => a.subject)).toEqual([`container:${teamA}:ctr:i1`])
    const mineAll = await call('/api/v1/metrics/alerts?state=all', member)
    expect(mineAll.body.data.alerts.map((a: any) => a.teamId)).toEqual([teamA, teamA])

    expect((await call('/api/v1/metrics/alerts?state=nope')).status).toBe(400)
    expect((await call('/api/v1/metrics/alerts', 'Bearer wrong')).status).toBe(401)

    const key = await call('/api/v1/api-keys', undefined, 'POST', {
      label: `al-${suffix}`,
      scopes: ['workers:read'],
    })
    expect((await call('/api/v1/metrics/alerts', `Bearer ${key.body.data.key.token}`)).status).toBe(
      403
    )
  })

  /* ------------------------------------------------------ user-defined rules */

  const ruleBody = (over: Record<string, unknown> = {}) => ({
    name: 'high memory',
    teamId: teamA,
    bucket: 'container',
    metric: 'memory_bytes',
    denominatorMetric: 'memory_max_bytes',
    groupBy: ['team_id', 'container_id', 'instance'],
    comparison: 'gt',
    threshold: 0.9,
    forMs: 300_000,
    ...over,
  })

  it('creates, lists, patches and deletes rules as the admin', async () => {
    const created = await call('/api/v1/metrics/alert-rules', undefined, 'POST', ruleBody())
    expect(created.status).toBe(201)
    const rule = created.body.data.rule
    expect(rule.match).toEqual({ team_id: teamA })
    expect(rule.enabled).toBe(true)

    const list = await call('/api/v1/metrics/alert-rules')
    expect(list.body.data.rules.map((r: any) => r.ruleId)).toContain(rule.ruleId)

    const patch = await call(`/api/v1/metrics/alert-rules/${rule.ruleId}`, undefined, 'PATCH', {
      threshold: 0.8,
      enabled: false,
    })
    expect(patch.status).toBe(200)
    expect(patch.body.data.rule.threshold).toBe(0.8)
    expect(patch.body.data.rule.enabled).toBe(false)

    // The forced team label survives a patch, even one that sends an empty
    // match, and a patch cannot re-point it at another team.
    const stripped = await call(`/api/v1/metrics/alert-rules/${rule.ruleId}`, undefined, 'PATCH', {
      match: {},
    })
    expect(stripped.status, JSON.stringify(stripped.body)).toBe(200)
    expect(stripped.body.data.rule.match).toEqual({ team_id: teamA })
    const repointed = await call(`/api/v1/metrics/alert-rules/${rule.ruleId}`, undefined, 'PATCH', {
      match: { team_id: teamB },
    })
    expect(repointed.status).toBe(400)
    expect(
      (await call('/api/v1/metrics/alert-rules')).body.data.rules.find(
        (r: any) => r.ruleId === rule.ruleId
      ).match
    ).toEqual({ team_id: teamA })

    // Identity fields are not patchable: unknown keys are rejected outright.
    const identity = await call(`/api/v1/metrics/alert-rules/${rule.ruleId}`, undefined, 'PATCH', {
      metric: 'cpu_seconds',
    })
    expect(identity.status).toBe(400)

    const del = await call(`/api/v1/metrics/alert-rules/${rule.ruleId}`, undefined, 'DELETE')
    expect(del.status).toBe(200)
    expect(
      (await call(`/api/v1/metrics/alert-rules/${rule.ruleId}`, undefined, 'PATCH', { name: 'x' }))
        .status
    ).toBe(404)

    // Successes carry the explicit action names; the rejected identity patch
    // is auto-recorded by the audit middleware under the template-derived
    // `metric.alert_rule.update` with a failure outcome, so filter to the
    // successful lifecycle here.
    const audit = await pool.query(
      `select action from plane_audit_events where resource_id=$1 and outcome='success' order by id`,
      [rule.ruleId]
    )
    expect(audit.rows.map((r) => r.action)).toEqual([
      'alert_rule.create',
      'alert_rule.update',
      // threshold/enabled, then the empty match that keeps the team label;
      // the rejected team re-point is a failure, filtered out above.
      'alert_rule.update',
      'alert_rule.delete',
    ])
  })

  it('validates rule input semantics', async () => {
    for (const [label, body] of [
      ['host team rule', ruleBody({ bucket: 'host' })],
      ['worker team rule', ruleBody({ bucket: 'worker' })],
      ['foreign team pin', ruleBody({ match: { team_id: teamB } })],
      ['same denominator', ruleBody({ denominatorMetric: 'memory_bytes' })],
      ['bad metric', ruleBody({ metric: 'CPU' })],
      ['window too small', ruleBody({ forMs: 30_000 })],
      ['window too large', ruleBody({ forMs: 25 * 3_600_000 })],
      ['unknown key', { ...ruleBody(), bogus: 1 }],
    ] as const) {
      const res = await call('/api/v1/metrics/alert-rules', undefined, 'POST', body)
      expect(res.status, label).toBe(400)
    }
    // A nonexistent team is a 404, not a validation error.
    expect(
      (
        await call(
          '/api/v1/metrics/alert-rules',
          undefined,
          'POST',
          ruleBody({ teamId: 'x-no-such' })
        )
      ).status
    ).toBe(404)
  })

  it('caps rules per team with a 409 and leaves other teams unaffected', async () => {
    for (let i = 0; i < 50; i++) {
      const res = await call(
        '/api/v1/metrics/alert-rules',
        undefined,
        'POST',
        ruleBody({ name: `cap ${i}` })
      )
      expect(res.status, `rule ${i}`).toBe(201)
    }
    const over = await call(
      '/api/v1/metrics/alert-rules',
      undefined,
      'POST',
      ruleBody({ name: 'cap 50' })
    )
    expect(over.status).toBe(409)
    expect(over.body.error.code).toBe('OF_ALERT_RULE_LIMIT')
    const { rows } = await pool.query(
      'select count(*)::int as n from plane_alert_rules where team_id=$1',
      [teamA]
    )
    expect(rows[0].n).toBe(50)
    // The cap is per team: another team can still create rules.
    expect(
      (await call('/api/v1/metrics/alert-rules', undefined, 'POST', ruleBody({ teamId: teamB })))
        .status
    ).toBe(201)
    await pool.query('delete from plane_alert_rules')
  })

  it('accepts an admin console session as the master principal for rules', async () => {
    const password = 'metric-alerts-console-password-0123456789'
    const consoleApp = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: {
        put: async () => ({ key: 'x', sha256: 'f'.repeat(64) }),
        get: async () => null,
      },
      adminToken: TOKEN,
      consolePassword: password,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
    })
    const request = async (path: string, init: RequestInit) => {
      const res = await consoleApp.request(path, init)
      const text = await res.text()
      return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
    }
    const signIn = await request('/api/v1/auth/sign-in', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password }),
    })
    expect(signIn.status, JSON.stringify(signIn.body)).toBe(201)
    const headers = {
      authorization: `Session ${signIn.body.data.token}`,
      'content-type': 'application/json',
      'x-openflare-console-request': '1',
    }
    const created = await request('/api/v1/metrics/alert-rules', {
      method: 'POST',
      headers,
      body: JSON.stringify(ruleBody({ name: 'console rule' })),
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const ruleId = created.body.data.rule.ruleId
    // An admin session sees rules outside any team grant, like the token.
    const listed = await request('/api/v1/metrics/alert-rules', { headers })
    expect(listed.body.data.rules.map((r: any) => r.ruleId)).toContain(ruleId)
    expect(
      (await request(`/api/v1/metrics/alert-rules/${ruleId}`, { method: 'DELETE', headers })).status
    ).toBe(200)
  })

  it('enforces the member/admin split on rules', async () => {
    const deployer = await call('/api/v1/members', undefined, 'POST', {
      login: `dpl${tag}`,
      teamId: teamA,
      role: 'deployer',
    })
    const viewer = await call('/api/v1/members', undefined, 'POST', {
      login: `view${tag}`,
      teamId: teamA,
      role: 'viewer',
    })
    const other = await call('/api/v1/members', undefined, 'POST', {
      login: `oth${tag}`,
      teamId: teamB,
      role: 'deployer',
    })
    const dep = `Bearer ${deployer.body.data.credential}`
    const view = `Bearer ${viewer.body.data.credential}`
    const oth = `Bearer ${other.body.data.credential}`

    const mine = await call('/api/v1/metrics/alert-rules', dep, 'POST', ruleBody())
    expect(mine.status).toBe(201)
    const ruleId = mine.body.data.rule.ruleId
    expect((await call('/api/v1/metrics/alert-rules', view, 'POST', ruleBody())).status).toBe(403)
    expect((await call('/api/v1/metrics/alert-rules', oth, 'POST', ruleBody())).status).toBe(403)
    // Nobody but the admin creates global rules.
    expect(
      (
        await call(
          '/api/v1/metrics/alert-rules',
          dep,
          'POST',
          ruleBody({ teamId: null, bucket: 'host', match: undefined })
        )
      ).status
    ).toBe(403)

    // Viewers cannot write; the other team's deployer gets a 404, not a leak.
    expect(
      (await call(`/api/v1/metrics/alert-rules/${ruleId}`, view, 'PATCH', { threshold: 0.5 }))
        .status
    ).toBe(404)
    expect((await call(`/api/v1/metrics/alert-rules/${ruleId}`, oth, 'DELETE')).status).toBe(404)
    const patched = await call(`/api/v1/metrics/alert-rules/${ruleId}`, dep, 'PATCH', {
      threshold: 0.5,
    })
    expect(patched.status).toBe(200)

    await call(
      '/api/v1/metrics/alert-rules',
      undefined,
      'POST',
      ruleBody({ name: 'b-rule', teamId: teamB })
    )
    await call(
      '/api/v1/metrics/alert-rules',
      undefined,
      'POST',
      ruleBody({ name: 'global', teamId: null, bucket: 'host' })
    )
    const mineList = await call('/api/v1/metrics/alert-rules', view)
    expect(mineList.body.data.rules.map((r: any) => r.name)).toEqual(['high memory'])
    const othList = await call('/api/v1/metrics/alert-rules', oth)
    expect(othList.body.data.rules.map((r: any) => r.name)).toEqual(['b-rule'])
    const adminList = await call('/api/v1/metrics/alert-rules')
    expect(adminList.body.data.rules.length).toBe(3)

    // Cleanup for the next test.
    for (const r of adminList.body.data.rules)
      await call(`/api/v1/metrics/alert-rules/${r.ruleId}`, undefined, 'DELETE')
  })

  it('evaluates enabled rules into alert state and resolves on disable', async () => {
    const rule = (
      await call('/api/v1/metrics/alert-rules', undefined, 'POST', ruleBody({ forMs: 60_000 }))
    ).body.data.rule
    const { evaluateAlerts, pgAlertStateStore } = await import('./metrics/alerts.js')
    const { evaluateUserRules } = await import('./metrics/userRules.js')
    const { testMetricsStore: freshStore } = await import('./metrics/testing.js')
    const metrics = freshStore()
    const minute = 60_000
    const now = minute * Math.floor(Date.now() / minute)
    const labels = { cell: 'c1', team_id: teamA, container_id: 'ctr-1', instance: 'i-0' }
    const points = []
    for (let ts = now - 2 * minute; ts <= now; ts += minute) {
      points.push(
        { metric: 'memory_max_bytes', kind: 'gauge' as const, labels, ts, value: 1000 },
        { metric: 'memory_bytes', kind: 'gauge' as const, labels, ts, value: 990 }
      )
    }
    metrics.write('container', points)
    const notified: unknown[] = []
    await evaluateAlerts(
      metrics,
      pgAlertStateStore(pool),
      async () => [],
      now,
      (e) => {
        notified.push(e)
      },
      undefined,
      () => evaluateUserRules(metrics, pool, now)
    )
    const state = await pgAlertStateStore(pool).load()
    const firing = [...state.values()].find(
      (a) => a.rule === `user:${rule.ruleId}` && a.state === 'firing'
    )
    expect(firing).toBeDefined()
    expect(firing?.teamId).toBe(teamA)
    expect(firing?.detail.ruleName).toBe('high memory')
    const userEvents = notified.filter((e) => (e as { rule: string }).rule.startsWith('user:'))
    expect(userEvents).toHaveLength(1)

    // Disabling the rule resolves the open alert on the next round.
    await call(`/api/v1/metrics/alert-rules/${rule.ruleId}`, undefined, 'PATCH', { enabled: false })
    await evaluateAlerts(
      metrics,
      pgAlertStateStore(pool),
      async () => [],
      now + minute,
      () => {},
      undefined,
      () => evaluateUserRules(metrics, pool, now + minute)
    )
    const after = await pgAlertStateStore(pool).load()
    const resolved = [...after.values()].find((a) => a.rule === `user:${rule.ruleId}`)
    expect(resolved?.state).toBe('resolved')
    await call(`/api/v1/metrics/alert-rules/${rule.ruleId}`, undefined, 'DELETE')
  })

  it('evaluates a team rule only against its own team even if the stored match lost the label', async () => {
    // A rule row can predate the forced team label or be written directly.
    // Evaluation must still be bounded to the rule's team.
    const created = await call(
      '/api/v1/metrics/alert-rules',
      undefined,
      'POST',
      ruleBody({ forMs: 60_000 })
    )
    const ruleId = created.body.data.rule.ruleId
    await pool.query(`update plane_alert_rules set match='{}'::jsonb where rule_id=$1`, [ruleId])
    const { evaluateUserRules } = await import('./metrics/userRules.js')
    const metrics = testMetricsStore()
    const minute = 60_000
    const now = minute * Math.floor(Date.now() / minute)
    const points = []
    for (const [team, container] of [
      [teamA, 'ctr-own'],
      [teamB, 'ctr-other'],
    ] as const) {
      const labels = { cell: 'c1', team_id: team, container_id: container, instance: 'i-0' }
      for (let ts = now - 2 * minute; ts <= now; ts += minute) {
        points.push(
          { metric: 'memory_max_bytes', kind: 'gauge' as const, labels, ts, value: 1000 },
          { metric: 'memory_bytes', kind: 'gauge' as const, labels, ts, value: 990 }
        )
      }
    }
    metrics.write('container', points)
    const globalRule = (
      await call(
        '/api/v1/metrics/alert-rules',
        undefined,
        'POST',
        ruleBody({ name: 'global scan', teamId: null, forMs: 60_000 })
      )
    ).body.data.rule
    const { candidates } = await evaluateUserRules(metrics, pool, now)
    const mine = candidates.filter((c) => c.rule === `user:${ruleId}`)
    expect(mine.map((c) => c.subject)).toContain(`container:${teamA}:ctr-own:i-0`)
    for (const candidate of mine) {
      expect(candidate.detail.team_id).toBe(teamA)
      expect(candidate.subject).not.toContain(teamB)
    }
    // The same stripped match on a global rule does see both teams: the
    // fixture has foreign series, so the bound above is the team force.
    const everywhere = candidates.filter((c) => c.rule === `user:${globalRule.ruleId}`)
    expect([...new Set(everywhere.map((c) => c.detail.team_id))].sort()).toEqual(
      [teamA, teamB].sort()
    )
    expect(everywhere.some((c) => c.detail.container_id === 'ctr-other')).toBe(true)
    await call(`/api/v1/metrics/alert-rules/${ruleId}`, undefined, 'DELETE')
    await call(`/api/v1/metrics/alert-rules/${globalRule.ruleId}`, undefined, 'DELETE')
  })

  it('routes firing events into the notification outbox once per episode', async () => {
    // Deliveries fan out to subscribed channels only: plant one global and
    // one team channel directly (channel management is covered elsewhere).
    await pool.query(
      `insert into plane_notification_channels (channel_id, team_id, kind, name, url_sealed, secret_sealed)
       values ('ch-global', null, 'webhook', 'global', 'sealed-url', 'sealed-secret'),
              ('ch-team', $1, 'webhook', 'team', 'sealed-url', 'sealed-secret')
       on conflict do nothing`,
      [teamA]
    )
    await pool.query(
      `insert into plane_notification_subscriptions (channel_id, event_type)
       values ('ch-global', 'alert.firing'), ('ch-team', 'alert.firing')`
    )
    const { alertNotifier } = await import('./notifications/evaluators.js')
    const notify = alertNotifier(pool)
    const transition = {
      rule: 'user:ar_test',
      subject: `container:${teamA}:ctr:i1`,
      teamId: teamA,
      state: 'firing' as const,
      startedAt: 1_000,
      detail: { ruleName: 'mem', comparison: 'gt', threshold: 0.9, value: 0.95 },
    }
    await notify(transition)
    const { rows } = await pool.query(
      `select channel_id, team_id, event_type from plane_notification_deliveries
        where event_type='alert.firing' order by channel_id`
    )
    // One episode fans out to the global channel and the team channel.
    expect(rows).toEqual([
      { channel_id: 'ch-global', team_id: teamA, event_type: 'alert.firing' },
      { channel_id: 'ch-team', team_id: teamA, event_type: 'alert.firing' },
    ])
    await notify(transition)
    const count = await pool.query(
      `select count(*)::int as n from plane_notification_deliveries where event_type='alert.firing'`
    )
    expect(count.rows[0].n).toBe(2)
    // A global rule (teamId null) reaches only the global channel.
    await notify({ ...transition, teamId: null, startedAt: 2_000 })
    const globalRows = await pool.query(
      `select channel_id from plane_notification_deliveries
        where event_type='alert.firing' and team_id is null`
    )
    expect(globalRows.rows.map((r) => r.channel_id)).toEqual(['ch-global'])
    await pool.query(
      `delete from plane_notification_channels where channel_id in ('ch-global','ch-team')`
    )
  })
})
