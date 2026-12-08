import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evaluateRule, validateRuleSemantics, type AlertRule } from './userRules.js'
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
    const wide = evaluateRule(store, rule({ match: {} }), NOW)
    expect(wide).toHaveLength(2)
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
