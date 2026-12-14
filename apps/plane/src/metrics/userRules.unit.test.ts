import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { Pool } from 'pg'
import { join } from 'node:path'
import {
  createAlertRule,
  effectiveMatch,
  evaluateRule,
  evaluateUserRules,
  patchAlertRule,
  validateRuleSemantics,
  type AlertRule,
} from './userRules.js'
import { bucketDefaults } from './config.js'
import { MetricsStore } from './store.js'
import type { BucketName, Point } from './types.js'

const MIN = 60_000
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0)

let dir: string
let store: MetricsStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'metrics-userrules-'))
  store = new MetricsStore(dir, { now: () => NOW, log: () => {} })
  for (const [name, opts] of Object.entries(bucketDefaults({})))
    store.registerBucket(name as BucketName, opts)
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const point = (
  metric: string,
  kind: 'gauge' | 'counter',
  labels: Record<string, string>,
  ts: number,
  value: number
): Point => ({ metric, kind, labels, ts, value })

function rule(overrides: Partial<AlertRule> = {}): AlertRule {
  return {
    ruleId: 'ar_test',
    teamId: 'team-a',
    name: 'test rule',
    bucket: 'container',
    metric: 'memory_bytes',
    denominatorMetric: 'memory_max_bytes',
    match: { team_id: 'team-a' },
    groupBy: ['team_id', 'container_id', 'instance'],
    comparison: 'gt',
    threshold: 0.9,
    forMs: 5 * MIN,
    rate: false,
    enabled: true,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    ...overrides,
  }
}

const ctrLabels = { cell: 'c1', team_id: 'team-a', container_id: 'ctr-1', instance: 'i-0' }

function writeMemRatio(minutes: number, ratio: number, labels = ctrLabels) {
  const points: Point[] = []
  for (let ts = NOW - minutes * MIN; ts <= NOW; ts += MIN) {
    points.push(point('memory_max_bytes', 'gauge', labels, ts, 1000))
    points.push(point('memory_bytes', 'gauge', labels, ts, 1000 * ratio))
  }
  store.write('container', points)
}

describe('validateRuleSemantics', () => {
  it('forces the team label for team rules and rejects other buckets', () => {
    expect(
      validateRuleSemantics({ bucket: 'container', teamId: 'team-a', metric: 'memory_bytes' }).match
    ).toEqual({ team_id: 'team-a' })
    expect(
      validateRuleSemantics({ bucket: 'tenant', teamId: 'team-a', metric: 'cpu_seconds' }).match
    ).toEqual({ tenant_id: 'team-a' })
    expect(() =>
      validateRuleSemantics({ bucket: 'host', teamId: 'team-a', metric: 'mem_total_bytes' })
    ).toThrow(/container and tenant/)
    expect(() =>
      validateRuleSemantics({ bucket: 'worker', teamId: 'team-a', metric: 'requests' })
    ).toThrow(/container and tenant/)
  })

  it('rejects a foreign team pin and same-name denominator', () => {
    expect(() =>
      validateRuleSemantics({
        bucket: 'container',
        teamId: 'team-a',
        metric: 'memory_bytes',
        match: { team_id: 'team-b' },
      })
    ).toThrow(/fixed to the rule's team/)
    expect(() =>
      validateRuleSemantics({
        bucket: 'container',
        metric: 'memory_bytes',
        denominatorMetric: 'memory_bytes',
      })
    ).toThrow(/must differ/)
  })

  it('lets global rules use any bucket and dedupes groupBy', () => {
    const out = validateRuleSemantics({
      bucket: 'host',
      metric: 'mem_total_bytes',
      groupBy: ['node', 'node'],
    })
    expect(out.match).toEqual({})
    expect(out.groupBy).toEqual(['node'])
  })
})

describe('evaluateRule', () => {
  it('fires a ratio rule only when every slot breaches for the window', () => {
    writeMemRatio(6, 0.95)
    const c = evaluateRule(store, rule(), NOW)[0]!
    expect(c.firing).toBe(true)
    expect(c.rule).toBe('user:ar_test')
    expect(c.subject).toBe('container:team-a:ctr-1:i-0')
    expect(c.detail.value).toBeCloseTo(0.95)
    expect(c.detail.ruleName).toBe('test rule')
    // 4 minutes of breach is not a 5-minute breach.
    store.close()
    rmSync(dir, { recursive: true, force: true })
    dir = mkdtempSync(join(tmpdir(), 'metrics-userrules-'))
    store = new MetricsStore(dir, { now: () => NOW, log: () => {} })
    for (const [name, opts] of Object.entries(bucketDefaults({})))
      store.registerBucket(name as BucketName, opts)
    writeMemRatio(3, 0.95)
    const c2 = evaluateRule(store, rule(), NOW)[0]!
    expect(c2.firing).toBe(false)
  })

  it('does not fire when one slot recovers inside the window', () => {
    const points: Point[] = []
    for (let ts = NOW - 6 * MIN; ts <= NOW; ts += MIN) {
      const ratio = ts === NOW - 3 * MIN ? 0.5 : 0.95
      points.push(point('memory_max_bytes', 'gauge', ctrLabels, ts, 1000))
      points.push(point('memory_bytes', 'gauge', ctrLabels, ts, 1000 * ratio))
    }
    store.write('container', points)
    const c = evaluateRule(store, rule(), NOW)[0]!
    expect(c.firing).toBe(false)
  })

  it('scopes evaluation through match and produces one candidate per group', () => {
    writeMemRatio(6, 0.95)
    writeMemRatio(6, 0.95, { ...ctrLabels, team_id: 'team-b', container_id: 'ctr-2' })
    const candidates = evaluateRule(store, rule(), NOW)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]!.subject).toBe('container:team-a:ctr-1:i-0')
    // A global rule has no forced team label, so it sees both teams.
    const wide = evaluateRule(store, rule({ teamId: null, match: {} }), NOW)
    expect(wide).toHaveLength(2)
  })

  it('keeps a team rule bounded to its team even when the stored match lost the label', () => {
    // Rows written before the patch path normalized the match, or rows
    // tampered with directly, must still not read another team's series.
    writeMemRatio(6, 0.95)
    writeMemRatio(6, 0.95, { ...ctrLabels, team_id: 'team-b', container_id: 'ctr-2' })
    const stripped = rule({ match: {} })
    expect(effectiveMatch(stripped)).toEqual({ team_id: 'team-a' })
    const candidates = evaluateRule(store, stripped, NOW)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]!.subject).toBe('container:team-a:ctr-1:i-0')
    expect(candidates[0]!.detail).not.toHaveProperty('team_id', 'team-b')
    // A foreign pin left in the row is overridden, never allowed to widen.
    const foreign = evaluateRule(store, rule({ match: { team_id: 'team-b' } }), NOW)
    expect(foreign).toHaveLength(1)
    expect(foreign[0]!.subject).toBe('container:team-a:ctr-1:i-0')
  })

  it('evaluates plain lt rules without a denominator', () => {
    const labels = { cell: 'c1', node: 'n1' }
    const points: Point[] = []
    for (let ts = NOW - 6 * MIN; ts <= NOW; ts += MIN)
      points.push(point('mem_available_bytes', 'gauge', labels, ts, 50))
    points.push(point('mem_total_bytes', 'gauge', labels, NOW, 1000))
    store.write('host', points)
    const c = evaluateRule(
      store,
      rule({
        teamId: null,
        bucket: 'host',
        metric: 'mem_available_bytes',
        denominatorMetric: null,
        match: {},
        groupBy: ['node'],
        comparison: 'lt',
        threshold: 100,
      }),
      NOW
    )[0]!
    expect(c.firing).toBe(true)
    expect(c.subject).toBe('host:n1')
  })

  it('derives per-second rates for counter metrics and survives resets', () => {
    const points: Point[] = []
    // 60 cpu-seconds per minute = 1.0 cpu core steady.
    let total = 0
    for (let ts = NOW - 6 * MIN; ts <= NOW; ts += MIN) {
      total += 60
      points.push(point('cpu_seconds', 'counter', ctrLabels, ts, total))
    }
    store.write('container', points)
    const rateRule = rule({
      metric: 'cpu_seconds',
      denominatorMetric: null,
      rate: true,
      threshold: 0.5,
    })
    const c = evaluateRule(store, rateRule, NOW)[0]!
    expect(c.firing).toBe(true)
    expect(c.detail.value).toBeCloseTo(1.0, 1)

    // A reset (container restart) never produces a bogus negative or spiked
    // rate: the reset slot simply carries no rate. A breach that genuinely
    // continues afterwards keeps firing — the cpu really is being consumed.
    store.close()
    rmSync(dir, { recursive: true, force: true })
    dir = mkdtempSync(join(tmpdir(), 'metrics-userrules-'))
    store = new MetricsStore(dir, { now: () => NOW, log: () => {} })
    for (const [name, opts] of Object.entries(bucketDefaults({})))
      store.registerBucket(name as BucketName, opts)
    const reset: Point[] = []
    let acc = 10_000
    for (let ts = NOW - 6 * MIN; ts <= NOW - 3 * MIN; ts += MIN) {
      acc += 60
      reset.push(point('cpu_seconds', 'counter', ctrLabels, ts, acc))
    }
    acc = 0
    for (let ts = NOW - 2 * MIN; ts <= NOW; ts += MIN) {
      acc += 60
      reset.push(point('cpu_seconds', 'counter', ctrLabels, ts, acc))
    }
    store.write('container', reset)
    const c2 = evaluateRule(store, rateRule, NOW)[0]!
    expect(c2.firing).toBe(true)

    // A counter that stops growing is not breaching, even though its last
    // value is large — rate is about change, not level.
    store.close()
    rmSync(dir, { recursive: true, force: true })
    dir = mkdtempSync(join(tmpdir(), 'metrics-userrules-'))
    store = new MetricsStore(dir, { now: () => NOW, log: () => {} })
    for (const [name, opts] of Object.entries(bucketDefaults({})))
      store.registerBucket(name as BucketName, opts)
    const flat: Point[] = []
    for (let ts = NOW - 6 * MIN; ts <= NOW; ts += MIN)
      flat.push(point('cpu_seconds', 'counter', ctrLabels, ts, 5000))
    store.write('container', flat)
    const c3 = evaluateRule(store, rateRule, NOW)[0]!
    expect(c3.firing).toBe(false)
  })
})

/** The plane_alert_rules row a rule maps from, for a fake pool. */
const dbRow = (r: AlertRule) => ({
  rule_id: r.ruleId,
  team_id: r.teamId,
  name: r.name,
  bucket: r.bucket,
  metric: r.metric,
  denominator_metric: r.denominatorMetric,
  match: r.match,
  group_by: r.groupBy,
  comparison: r.comparison,
  threshold: r.threshold,
  for_ms: r.forMs,
  rate: r.rate,
  enabled: r.enabled,
  created_at: new Date(r.createdAt),
  updated_at: new Date(r.updatedAt),
})
const rulesPool = (rules: AlertRule[]) =>
  ({ query: async () => ({ rows: rules.map(dbRow) }) }) as unknown as Pick<Pool, 'query'>
// The same minute for every round below: the rotating start offset is then
// fixed, and `NOW / MIN` is a multiple of every rule count used here.
const ROUND = NOW

describe('evaluateUserRules', () => {
  it('isolates a throwing rule: it is logged and held, the others still evaluate', async () => {
    writeMemRatio(6, 0.95)
    const good = rule({ ruleId: 'ar_good' })
    const bad = rule({ ruleId: 'ar_bad', metric: 'cpu_seconds', denominatorMetric: null })
    const failing = new Proxy(store, {
      get(target, prop) {
        if (prop !== 'queryDetailed') {
          const value = Reflect.get(target, prop) as unknown
          return typeof value === 'function' ? value.bind(target) : value
        }
        return (
          bucket: BucketName,
          q: Parameters<MetricsStore['queryDetailed']>[1],
          execution?: Parameters<MetricsStore['queryDetailed']>[2]
        ) => {
          if (q.metric === 'cpu_seconds') throw new Error('corrupt bucket')
          return target.queryDetailed(bucket, q, execution)
        }
      },
    })
    const logs: Array<[string, Record<string, unknown> | undefined]> = []
    const out = await evaluateUserRules(failing, rulesPool([bad, good]), ROUND, {
      log: (msg, extra) => logs.push([msg, extra]),
    })
    expect(out.candidates.map((c) => [c.rule, c.firing])).toEqual([['user:ar_good', true]])
    expect([...out.held]).toEqual(['user:ar_bad'])
    expect(logs).toEqual([
      ['alert rule evaluation failed', { ruleId: 'ar_bad', error: 'corrupt bucket' }],
    ])
  })

  it('skips disabled rules without holding them, so their alerts resolve', async () => {
    writeMemRatio(6, 0.95)
    const out = await evaluateUserRules(store, rulesPool([rule({ enabled: false })]), ROUND)
    expect(out.candidates).toEqual([])
    expect(out.held.size).toBe(0)
  })

  it('caps the subjects of one rule deterministically and holds the rule', async () => {
    for (const id of ['ctr-3', 'ctr-1', 'ctr-2'])
      writeMemRatio(6, 0.95, { ...ctrLabels, container_id: id })
    const logs: string[] = []
    const out = await evaluateUserRules(store, rulesPool([rule()]), ROUND, {
      limits: { candidatesPerRule: 2 },
      log: (msg) => logs.push(msg),
    })
    expect(out.candidates.map((c) => c.subject)).toEqual([
      'container:team-a:ctr-1:i-0',
      'container:team-a:ctr-2:i-0',
    ])
    expect([...out.held]).toEqual(['user:ar_test'])
    expect(logs).toEqual(['alert rule truncated'])
  })

  it('emits no partial aggregate when input series exceed the per-rule input cap', async () => {
    for (const id of ['ctr-1', 'ctr-2', 'ctr-3', 'ctr-4']) {
      writeMemRatio(6, 0.95, { ...ctrLabels, container_id: id })
    }
    const logs: Array<[string, object | undefined]> = []
    const out = await evaluateUserRules(store, rulesPool([rule()]), ROUND, {
      limits: { inputSeriesPerRule: 3 },
      log: (msg, extra) => logs.push([msg, extra]),
    })
    expect(out.candidates).toEqual([])
    expect([...out.held]).toEqual(['user:ar_test'])
    expect(logs).toEqual([
      ['alert rule truncated', { ruleId: 'ar_test', inputTruncated: true, seriesLimit: 3 }],
    ])
  })

  it('fires an aggregating rule whose input series outnumber its subject room', async () => {
    for (const id of ['ctr-1', 'ctr-2', 'ctr-3', 'ctr-4']) {
      writeMemRatio(6, 0.95, { ...ctrLabels, container_id: id })
    }
    const logs: string[] = []
    const out = await evaluateUserRules(store, rulesPool([rule({ groupBy: ['team_id'] })]), ROUND, {
      limits: { candidatesPerRule: 1 },
      log: (msg) => logs.push(msg),
    })
    expect(out.candidates.map((c) => c.subject)).toEqual(['container:team-a'])
    expect(out.held.size).toBe(0)
    expect(logs).toEqual([])
  })

  it('caps a non-aggregating rule to its subject room when inputs fit the input cap', async () => {
    for (const id of ['ctr-1', 'ctr-2', 'ctr-3', 'ctr-4']) {
      writeMemRatio(6, 0.95, { ...ctrLabels, container_id: id })
    }
    const out = await evaluateUserRules(store, rulesPool([rule()]), ROUND, {
      limits: { candidatesPerRule: 2 },
      log: () => {},
    })
    expect(out.candidates.map((c) => c.subject)).toEqual([
      'container:team-a:ctr-1:i-0',
      'container:team-a:ctr-2:i-0',
    ])
    expect([...out.held]).toEqual(['user:ar_test'])
  })

  it('stops at the per-round subject budget and holds the rules it skipped', async () => {
    writeMemRatio(6, 0.95)
    writeMemRatio(6, 0.95, { ...ctrLabels, container_id: 'ctr-2' })
    const rules = [rule({ ruleId: 'ar_a' }), rule({ ruleId: 'ar_b' })]
    const out = await evaluateUserRules(store, rulesPool(rules), ROUND, {
      limits: { candidatesPerRound: 2 },
      log: () => {},
    })
    expect(out.candidates.map((c) => c.rule)).toEqual(['user:ar_a', 'user:ar_a'])
    expect([...out.held]).toEqual(['user:ar_b'])
  })

  it('stops inside a query at the per-round time budget without logging a rule error', async () => {
    writeMemRatio(6, 0.95)
    const rules = [rule({ ruleId: 'ar_a' }), rule({ ruleId: 'ar_b' })]
    // Every clock read advances 10 ms, including the checks inside the
    // synchronous metrics scan. The first rule is interrupted rather than
    // being allowed to consume the whole round in one store query.
    const ticking = () => {
      let t = 0
      return () => (t += 10)
    }
    const logs: string[] = []
    const out = await evaluateUserRules(store, rulesPool(rules), ROUND, {
      limits: { roundBudgetMs: 15 },
      clock: ticking(),
      log: (msg) => logs.push(msg),
    })
    expect(out.candidates).toEqual([])
    expect([...out.held].sort()).toEqual(['user:ar_a', 'user:ar_b'])
    expect(logs).toEqual(['alert rule round budget exhausted'])
  })

  it('rotates the starting rule so skipped rules are not starved', async () => {
    writeMemRatio(6, 0.95)
    const rules = [rule({ ruleId: 'ar_a' }), rule({ ruleId: 'ar_b' })]
    const first = await evaluateUserRules(store, rulesPool(rules), ROUND, {
      limits: { candidatesPerRound: 1 },
      log: () => {},
    })
    expect(first.candidates.map((c) => c.rule)).toEqual(['user:ar_a'])
    expect([...first.held]).toEqual(['user:ar_b'])
    const next = await evaluateUserRules(store, rulesPool(rules), ROUND + MIN, {
      limits: { candidatesPerRound: 1 },
      log: () => {},
    })
    expect(next.candidates.map((c) => c.rule)).toEqual(['user:ar_b'])
    expect([...next.held]).toEqual(['user:ar_a'])
  })
})

describe('createAlertRule', () => {
  const input = {
    name: 'mem',
    teamId: 'team-a',
    bucket: 'container' as const,
    metric: 'memory_bytes',
    comparison: 'gt' as const,
    threshold: 0.9,
    forMs: 5 * MIN,
  }
  function fakePool(existing: number) {
    const sql: string[] = []
    let released = 0
    const client = {
      query: async (text: string, params: unknown[] = []) => {
        sql.push(text.trim().split(/\s+/).slice(0, 2).join(' '))
        if (text.startsWith('select 1 from plane_teams')) return { rowCount: 1, rows: [{}] }
        if (text.includes('count(*)')) return { rows: [{ n: existing }] }
        if (text.includes('insert into plane_alert_rules'))
          return { rows: [dbRow(rule({ ruleId: String(params[0]) }))] }
        return { rows: [] }
      },
      release: () => {
        released++
      },
    }
    return {
      pool: { connect: async () => client } as never,
      sql,
      released: () => released,
    }
  }

  it('refuses a rule past the per-team cap with 409 and rolls back', async () => {
    const fake = fakePool(3)
    await expect(createAlertRule(fake.pool, input, { rulesPerScope: 3 })).rejects.toMatchObject({
      status: 409,
      errorCode: 'OF_ALERT_RULE_LIMIT',
    })
    expect(fake.sql).toContain('rollback')
    expect(fake.sql.some((q) => q.startsWith('insert'))).toBe(false)
    expect(fake.released()).toBe(1)
  })

  it('creates under the cap inside one locked transaction', async () => {
    const fake = fakePool(2)
    const created = await createAlertRule(fake.pool, input, { rulesPerScope: 3 })
    expect(created.ruleId).toMatch(/^ar_[0-9a-f]{32}$/)
    expect(fake.sql[0]).toBe('begin')
    expect(fake.sql[1]).toBe('select pg_advisory_xact_lock(hashtext($1))')
    expect(fake.sql.at(-1)).toBe('commit')
    expect(fake.released()).toBe(1)
  })
})

describe('patchAlertRule', () => {
  function fakePool(current: AlertRule) {
    const updates: unknown[][] = []
    const pool = {
      query: async (text: string, params: unknown[] = []) => {
        if (text.startsWith('select * from plane_alert_rules'))
          return { rows: [dbRow(current)], rowCount: 1 }
        if (text.includes('update plane_alert_rules')) {
          updates.push(params)
          return {
            rows: [
              dbRow({
                ...current,
                name: params[1] as string,
                match: JSON.parse(params[2] as string),
                groupBy: JSON.parse(params[3] as string),
                comparison: params[4] as 'gt' | 'lt',
                threshold: params[5] as number,
              }),
            ],
            rowCount: 1,
          }
        }
        return { rows: [], rowCount: 0 }
      },
    }
    return { pool: pool as unknown as Pick<Pool, 'query'>, updates }
  }

  it('stores the team label validateRuleSemantics forces, so a patch cannot drop it', async () => {
    const fake = fakePool(rule())
    const patched = await patchAlertRule(fake.pool, 'ar_test', { match: {}, threshold: 0.5 })
    expect(fake.updates).toHaveLength(1)
    expect(JSON.parse(fake.updates[0]![2] as string)).toEqual({ team_id: 'team-a' })
    expect(patched.match).toEqual({ team_id: 'team-a' })
    expect(patched.threshold).toBe(0.5)
  })

  it('forces the tenant label the same way for tenant rules', async () => {
    const fake = fakePool(
      rule({ bucket: 'tenant', metric: 'cpu_seconds', denominatorMetric: null, match: {} })
    )
    const patched = await patchAlertRule(fake.pool, 'ar_test', { match: {} })
    expect(patched.match).toEqual({ tenant_id: 'team-a' })
    expect(JSON.parse(fake.updates[0]![2] as string)).toEqual({ tenant_id: 'team-a' })
  })

  it('refuses a patch that re-points the team label and writes nothing', async () => {
    const fake = fakePool(rule())
    await expect(
      patchAlertRule(fake.pool, 'ar_test', { match: { team_id: 'team-b' } })
    ).rejects.toMatchObject({ status: 400 })
    expect(fake.updates).toHaveLength(0)
  })

  it('uses a complete match from the caller when it carries the rule team', async () => {
    const fake = fakePool(rule())
    const patched = await patchAlertRule(fake.pool, 'ar_test', {
      match: { team_id: 'team-a', cell: 'c9' },
    })
    expect(patched.match).toEqual({ team_id: 'team-a', cell: 'c9' })
  })
})
