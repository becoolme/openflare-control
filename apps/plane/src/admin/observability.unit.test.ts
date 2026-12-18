/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this unit test */
/**
 * Regression coverage for the member API key team subset on observability
 * reads: `scopeFor` must intersect the member's teams with the key's
 * `teams` subset, so a key restricted to one team cannot read another
 * team's logs, invocations, fields or stats — explicitly or by omitting
 * the `team` filter.
 */
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { registerObservability } from './observability.js'
import type { AdminDeps } from './context.js'
import {
  MAX_STATS_GROUPS,
  TailHub,
  testLogStore,
  type LogStore,
  type LogWriteRecord,
} from '../logstore/index.js'

const TEAM_A = 'team-a'
const TEAM_B = 'team-b'

const record = (teamId: string, suffix: string): LogWriteRecord => ({
  workerId: `${teamId}:${suffix}`,
  teamId,
  bootId: 'boot-1',
  seq: 1,
  tsMs: Date.now(),
  level: 'info',
  kind: 'outcome',
  message: `${suffix}-only-message`,
  outcome: 'ok',
  status: 200,
  code: null,
  truncated: false,
  invocationId: `inv-${suffix}`,
  meta: null,
  fields: { [`field${suffix.toUpperCase()}`]: 'x' },
})

describe('observability member API key team scope', () => {
  let app: Hono
  let logstore: LogStore

  beforeAll(() => {
    logstore = testLogStore()
    logstore.writeBatchInline('cell-1', 'boot-1', [record(TEAM_A, 'a'), record(TEAM_B, 'b')])

    const pool = {
      query: async (sql: string) => {
        if (sql.includes('plane_team_members'))
          return { rows: [{ team_id: TEAM_A }, { team_id: TEAM_B }] }
        return { rows: [] }
      },
    }
    const deps = { pool, logstore, tailHub: new TailHub() } as unknown as AdminDeps

    app = new Hono()
    app.onError((error, c) => {
      if (!(error instanceof OfControlError)) throw error
      return c.json(
        { data: null, error: { code: error.errorCode, message: error.message } },
        error.status as 400
      )
    })
    // Simulate the member-key authorizer: it sets `member` and, for `ofp_`
    // credentials, `memberApiKey` with the key's team subset. The header
    // encodes that subset: absent = member session (no key), `null` = key
    // with no team restriction, empty = key restricted to no teams,
    // otherwise a comma-separated team list.
    app.use('*', async (c, next) => {
      c.set('member', { login: 'alice', credentialHash: 'hash' })
      const header = c.req.header('x-member-key-teams')
      if (header !== undefined) {
        c.set('memberApiKey', {
          id: 'key-1',
          login: 'alice',
          label: 'automation',
          prefix: 'ofp_dummy',
          scopes: ['observability:read'],
          teams: header === 'null' ? null : header === '' ? [] : header.split(',').filter(Boolean),
          createdAt: null,
          expiresAt: null,
          lastUsedAt: null,
        })
      }
      await next()
    })
    registerObservability(app, deps)
  })

  afterAll(() => {
    logstore.close()
  })

  async function call(path: string, keyTeams?: string) {
    const res = await app.request(path, {
      headers: keyTeams === undefined ? {} : { 'x-member-key-teams': keyTeams },
    })
    const text = await res.text()
    let body: any = null
    try {
      body = JSON.parse(text)
    } catch {
      // ignore: non-JSON error bodies are asserted through `text`
      body = null
    }
    return { status: res.status, body, text }
  }

  it('keeps member-session reads across all member teams', async () => {
    const logs = await call('/api/v1/observability/logs')
    expect(logs.status).toBe(200)
    expect(logs.body.data.logs.map((row: any) => row.teamId).sort()).toEqual([TEAM_A, TEAM_B])

    const teamB = await call(`/api/v1/observability/logs?team=${TEAM_B}`)
    expect(teamB.status).toBe(200)
    expect(teamB.body.data.logs.map((row: any) => row.message)).toEqual(['b-only-message'])
  })

  it('refuses a team-scoped key reading a team outside its subset', async () => {
    for (const path of [
      `/api/v1/observability/logs?team=${TEAM_B}`,
      `/api/v1/observability/logs?team=${TEAM_A},${TEAM_B}`,
      `/api/v1/observability/invocations?team=${TEAM_B}`,
      `/api/v1/observability/invocations/inv-b?team=${TEAM_B}`,
      `/api/v1/observability/logs/stats?team=${TEAM_B}&groupBy=level`,
      `/api/v1/observability/fields?team=${TEAM_B}`,
      `/api/v1/observability/tail?team=${TEAM_B}`,
    ]) {
      const res = await call(path, TEAM_A)
      expect(res.status, path).toBe(403)
      expect(res.body.error.code, path).toBe('OF_MEMBER_API_KEY_SCOPE')
      expect(res.text, path).not.toContain('b-only-message')
    }
  })

  it('bounds unfiltered reads to the key subset instead of every member team', async () => {
    const logs = await call('/api/v1/observability/logs', TEAM_A)
    expect(logs.status).toBe(200)
    expect(logs.body.data.logs.map((row: any) => row.teamId)).toEqual([TEAM_A])
    expect(logs.text).not.toContain('b-only-message')

    const invocations = await call('/api/v1/observability/invocations', TEAM_A)
    expect(invocations.status).toBe(200)
    expect(invocations.body.data.invocations.map((row: any) => row.invocationId)).toEqual(['inv-a'])

    const detail = await call('/api/v1/observability/invocations/inv-b', TEAM_A)
    expect(detail.status).toBe(404)

    const fields = await call('/api/v1/observability/fields', TEAM_A)
    expect(fields.status).toBe(200)
    expect(fields.body.data.fields).toEqual(['fieldA'])

    // A worker filter naming the other team is bounded by the team scope.
    const byWorker = await call('/api/v1/observability/logs?workers=team-b:b', TEAM_A)
    expect(byWorker.status).toBe(200)
    expect(byWorker.body.data.logs).toEqual([])
  })

  it('still serves the allowed team to a team-scoped key', async () => {
    const logs = await call(`/api/v1/observability/logs?team=${TEAM_A}`, TEAM_A)
    expect(logs.status).toBe(200)
    expect(logs.body.data.logs.map((row: any) => row.message)).toEqual(['a-only-message'])
  })

  it('treats a key with no team restriction as all member teams', async () => {
    const logs = await call('/api/v1/observability/logs', 'null')
    expect(logs.status).toBe(200)
    expect(logs.body.data.logs.map((row: any) => row.teamId).sort()).toEqual([TEAM_A, TEAM_B])
    const teamB = await call(`/api/v1/observability/logs?team=${TEAM_B}`, 'null')
    expect(teamB.status).toBe(200)
  })

  it('rejects aggregation windows older than the maximum', async () => {
    for (const path of [
      `/api/v1/observability/invocations?team=${TEAM_A}&since=0`,
      `/api/v1/observability/logs/stats?team=${TEAM_A}&since=0&until=${Date.now()}&groupBy=level`,
      `/api/v1/observability/logs/stats?team=${TEAM_A}&since=${Date.now() - 1000}&until=${Date.now() + 8 * 24 * 60 * 60 * 1000}&groupBy=level&interval=86400000`,
    ]) {
      const res = await call(path)
      expect(res.status, path).toBe(400)
      expect(res.body.error.message, path).toMatch(/maximum of 7 days/)
    }
  })

  it('rejects stats aggregation with too many distinct groups', async () => {
    logstore.writeBatchInline(
      'cell-1',
      'boot-1',
      Array.from({ length: MAX_STATS_GROUPS + 5 }, (_, i) => ({
        ...record(TEAM_A, 'a'),
        workerId: `${TEAM_A}:flood`,
        seq: 10_000 + i,
        message: `flood-${i}`,
        invocationId: `inv-flood-${i}`,
      }))
    )
    const res = await call(`/api/v1/observability/logs/stats?team=${TEAM_A}&groupBy=message`)
    expect(res.status).toBe(400)
    expect(res.body.error.message).toMatch(/groups/)
    // The bounded invocation listing still serves a page afterwards.
    const invocations = await call(`/api/v1/observability/invocations?team=${TEAM_A}&limit=5`)
    expect(invocations.status).toBe(200)
    expect(invocations.body.data.invocations).toHaveLength(5)
  })

  it('denies when the key subset grants no member team', async () => {
    for (const keyTeams of ['', 'team-c']) {
      const logs = await call('/api/v1/observability/logs', keyTeams)
      expect(logs.status, JSON.stringify(keyTeams)).toBe(403)
      expect(logs.body.error.code).toBe('OF_MEMBER_API_KEY_SCOPE')
      const named = await call(`/api/v1/observability/logs?team=${TEAM_A}`, keyTeams)
      expect(named.status).toBe(403)
    }
  })
})

describe('observability apps filter team scope', () => {
  const containers = [
    { container_id: 'ctr-a', team_id: TEAM_A, name: 'shared', deleted_at: null },
    { container_id: 'ctr-b', team_id: TEAM_B, name: 'shared', deleted_at: null },
    { container_id: 'ctr-only-b', team_id: TEAM_B, name: 'only-b', deleted_at: null },
    { container_id: 'ctr-deleted', team_id: TEAM_A, name: 'shared', deleted_at: new Date() },
  ]
  let app: Hono
  let logstore: LogStore
  let querySpy: ReturnType<typeof vi.spyOn>
  let containerQueries: Array<{ sql: string; params: unknown[] }>

  beforeAll(() => {
    logstore = testLogStore()
    const base = Date.now()
    const appRecord = (teamId: string, containerId: string): LogWriteRecord => ({
      workerId: `ctr:${containerId}`,
      teamId,
      bootId: 'boot-1',
      seq: 1,
      tsMs: base,
      level: 'info',
      kind: 'outcome',
      message: `log-${containerId}`,
      outcome: 'ok',
      status: 200,
      code: null,
      truncated: false,
      invocationId: `inv-${containerId}`,
      meta: null,
      fields: null,
    })
    logstore.writeBatchInline('cell-1', 'boot-1', [
      appRecord(TEAM_A, 'ctr-a'),
      appRecord(TEAM_B, 'ctr-b'),
      appRecord(TEAM_A, 'ctr-deleted'),
    ])
    containerQueries = []
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('plane_team_members')) {
          // `single` belongs to team A only; `alice` belongs to both teams.
          return {
            rows:
              params[0] === 'single'
                ? [{ team_id: TEAM_A }]
                : [{ team_id: TEAM_A }, { team_id: TEAM_B }],
          }
        }
        if (sql.includes('plane_containers')) {
          containerQueries.push({ sql, params })
          const requested = params[0] as string[]
          const teamIds = params[1] as string[] | null
          const scoped = sql.includes('team_id = any(')
          const liveOnly = sql.includes('deleted_at is null')
          return {
            rows: containers
              .filter(
                (container) =>
                  (!liveOnly || container.deleted_at === null) &&
                  (requested.includes(container.container_id) ||
                    requested.includes(container.name)) &&
                  (teamIds == null || !scoped || teamIds.includes(container.team_id))
              )
              .map((container) => ({ container_id: container.container_id })),
          }
        }
        return { rows: [] }
      },
    }
    const deps = { pool, logstore, tailHub: new TailHub() } as unknown as AdminDeps
    app = new Hono()
    app.onError((error, c) => {
      if (!(error instanceof OfControlError)) throw error
      return c.json(
        { data: null, error: { code: error.errorCode, message: error.message } },
        error.status as 400
      )
    })
    app.use('*', async (c, next) => {
      if (c.req.header('x-master') !== '1') {
        const login = c.req.header('x-member-login') ?? 'alice'
        c.set('member', { login, credentialHash: 'hash' })
        const keyTeams = c.req.header('x-member-key-teams')
        if (keyTeams !== undefined) {
          c.set('memberApiKey', {
            id: 'key-1',
            login,
            label: 'automation',
            prefix: 'ofp_dummy',
            scopes: ['observability:read'],
            teams: keyTeams.split(',').filter(Boolean),
            createdAt: null,
            expiresAt: null,
            lastUsedAt: null,
          })
        }
      }
      await next()
    })
    registerObservability(app, deps)
    querySpy = vi.spyOn(logstore, 'query')
  })

  afterAll(() => {
    querySpy.mockRestore()
    logstore.close()
  })

  const listLogs = async (query: string, headers: Record<string, string> = {}) => {
    containerQueries = []
    querySpy.mockClear()
    const res = await app.request(`/api/v1/observability/logs${query}`, { headers })
    const text = await res.text()
    expect(res.status, text).toBe(200)
    const body = JSON.parse(text) as {
      data: { logs: Array<{ message: string; teamId: string }> }
    }
    const lastQuery = querySpy.mock.calls.at(-1)?.[0] as
      { workerIds?: readonly string[] } | undefined
    return {
      body,
      workerIds: lastQuery?.workerIds,
      containerQuery: containerQueries.at(-1),
    }
  }

  it('resolves a member-scoped apps name only to that team live container', async () => {
    // A key team subset narrows the member to team A.
    const keyed = await listLogs('?apps=shared', { 'x-member-key-teams': TEAM_A })
    expect(keyed.containerQuery?.params).toEqual([['shared'], [TEAM_A]])
    expect(keyed.containerQuery?.sql).toContain('deleted_at is null')
    expect(keyed.containerQuery?.sql).toContain('team_id = any(')
    expect(keyed.workerIds).toEqual(['ctr:ctr-a'])
    expect(keyed.body.data.logs.map((row) => row.message)).toEqual(['log-ctr-a'])

    // A member whose membership is only team A is scoped the same way.
    const member = await listLogs('?apps=shared', { 'x-member-login': 'single' })
    expect(member.containerQuery?.params).toEqual([['shared'], [TEAM_A]])
    expect(member.workerIds).toEqual(['ctr:ctr-a'])
    expect(member.body.data.logs.map((row) => row.message)).toEqual(['log-ctr-a'])
  })

  it('returns no rows when the apps filter resolves to no container in scope', async () => {
    const memberOnlyB = await listLogs('?apps=only-b', { 'x-member-login': 'single' })
    expect(memberOnlyB.containerQuery?.params).toEqual([['only-b'], [TEAM_A]])
    expect(memberOnlyB.body.data.logs).toEqual([])

    const masterMissing = await listLogs('?apps=missing', { 'x-master': '1' })
    expect(masterMissing.body.data.logs).toEqual([])
  })

  it('keeps unscoped master apps resolution across teams but excludes deleted containers', async () => {
    const master = await listLogs('?apps=shared', { 'x-master': '1' })
    expect(master.containerQuery?.params).toEqual([['shared'], null])
    expect(master.workerIds?.slice().sort()).toEqual(['ctr:ctr-a', 'ctr:ctr-b'])
    expect(master.body.data.logs.map((row) => row.message).sort()).toEqual([
      'log-ctr-a',
      'log-ctr-b',
    ])
  })
})

describe('observability internal poll rows', () => {
  it('excludes runtime polls by default and returns them only on explicit request', async () => {
    const logstore = testLogStore()
    try {
      const now = Date.now()
      const at = (seq: number, overrides: Partial<LogWriteRecord>): LogWriteRecord => ({
        workerId: `${TEAM_A}:api`,
        teamId: TEAM_A,
        bootId: 'boot-1',
        seq,
        tsMs: now,
        level: 'info',
        kind: 'outcome',
        message: 'GET https://example.com/',
        outcome: 'ok',
        status: 200,
        code: null,
        truncated: false,
        invocationId: `inv-${seq}`,
        meta: { method: 'GET', url: 'https://example.com/' },
        fields: null,
        ...overrides,
      })
      logstore.writeBatchInline('cell-1', 'boot-1', [
        at(1, {}),
        at(2, {
          tsMs: now + 1,
          message: 'GET http://of-wu/of/waituntil',
          invocationId: 'inv-poll',
          meta: { method: 'GET', url: 'http://of-wu/of/waituntil' },
        }),
        at(3, {
          tsMs: now + 2,
          message: '',
          invocationId: 'inv-poll-blank',
          meta: { entrypoint: 'OfWaituntilProbe' },
        }),
      ])
      const pool = {
        query: async (sql: string) => {
          if (sql.includes('plane_team_members')) return { rows: [{ team_id: TEAM_A }] }
          return { rows: [] }
        },
      }
      const app = new Hono()
      app.onError((error, c) => {
        if (!(error instanceof OfControlError)) throw error
        return c.json(
          { data: null, error: { code: error.errorCode, message: error.message } },
          error.status as 400
        )
      })
      registerObservability(app, {
        pool,
        logstore,
        tailHub: new TailHub(),
      } as unknown as AdminDeps)

      const get = async (path: string) => {
        const res = await app.request(path)
        const body = JSON.parse(await res.text())
        return { status: res.status, body }
      }

      const listed = await get(`/api/v1/observability/logs?team=${TEAM_A}`)
      expect(listed.status).toBe(200)
      expect(listed.body.data.logs.map((row: any) => row.seq)).toEqual([1])

      const internal = await get(`/api/v1/observability/logs?team=${TEAM_A}&kind=internal`)
      expect(internal.status).toBe(200)
      expect(internal.body.data.logs.map((row: any) => row.seq)).toEqual([3, 2])
      expect(internal.body.data.logs.every((row: any) => row.kind === 'internal')).toBe(true)
      // The blank-message poll row is recognizable without its URL text.
      expect(internal.body.data.logs.find((row: any) => row.seq === 3).message).toBe('')

      const mixed = await get(`/api/v1/observability/logs?team=${TEAM_A}&includeInternal=true`)
      expect(mixed.status).toBe(200)
      expect(mixed.body.data.logs.map((row: any) => row.seq)).toEqual([3, 2, 1])

      const invalid = await get(`/api/v1/observability/logs?team=${TEAM_A}&includeInternal=yes`)
      expect(invalid.status).toBe(400)

      const invocations = await get(`/api/v1/observability/invocations?team=${TEAM_A}`)
      expect(invocations.status).toBe(200)
      expect(invocations.body.data.invocations.map((row: any) => row.invocationId)).toEqual([
        'inv-1',
      ])
      const pollInvocations = await get(
        `/api/v1/observability/invocations?team=${TEAM_A}&kind=internal`
      )
      expect(pollInvocations.status).toBe(200)
      expect(
        pollInvocations.body.data.invocations.map((row: any) => row.invocationId).sort()
      ).toEqual(['inv-poll', 'inv-poll-blank'])
      const detail = await get(`/api/v1/observability/invocations/inv-poll?team=${TEAM_A}`)
      expect(detail.status).toBe(404)
    } finally {
      logstore.close()
    }
  })
})

describe('observability client IP privacy', () => {
  it('does not return the raw client IP from stored log meta', async () => {
    const logstore = testLogStore({ clientIpMode: 'truncate' })
    try {
      logstore.writeBatchInline('cell-1', 'boot-1', [
        {
          ...record(TEAM_A, 'a'),
          meta: {
            clientIp: '203.0.113.99',
            headers: {
              'cf-connecting-ip': '203.0.113.99',
              'x-forwarded-for': '203.0.113.99, 198.51.100.7',
              'user-agent': 'vitest',
            },
          },
        },
      ])
      const pool = {
        query: async (sql: string) => {
          if (sql.includes('plane_team_members')) return { rows: [{ team_id: TEAM_A }] }
          return { rows: [] }
        },
      }
      const app = new Hono()
      app.onError((error, c) => {
        if (!(error instanceof OfControlError)) throw error
        return c.json(
          { data: null, error: { code: error.errorCode, message: error.message } },
          error.status as 400
        )
      })
      app.use('*', async (c, next) => {
        c.set('member', { login: 'alice', credentialHash: 'hash' })
        await next()
      })
      registerObservability(app, {
        pool,
        logstore,
        tailHub: new TailHub(),
      } as unknown as AdminDeps)

      const res = await app.request(`/api/v1/observability/logs?team=${TEAM_A}`)
      const text = await res.text()
      expect(res.status).toBe(200)
      expect(text).not.toContain('203.0.113.99')
      expect(text).not.toContain('198.51.100.7')
      const body = JSON.parse(text) as {
        data: { logs: Array<{ clientIp: string; meta: Record<string, unknown> }> }
      }
      expect(body.data.logs[0]!.clientIp).toBe('203.0.113.0')
      expect(body.data.logs[0]!.meta.clientIp).toBe('203.0.113.0')
      expect(body.data.logs[0]!.meta.headers).toEqual({
        'cf-connecting-ip': '203.0.113.0',
        'x-forwarded-for': '203.0.113.0, 198.51.100.0',
        'user-agent': 'vitest',
      })
    } finally {
      logstore.close()
    }
  })
})
