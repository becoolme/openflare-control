import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ALERT_SUBJECT_MAX_BYTES,
  ALERT_TEAM_ID_MAX_BYTES,
  alertConfigFromEnv,
  evaluateAlerts,
  RESOLVED_RETENTION_MS,
  type AlertEvent,
  type AlertStateStore,
} from './alerts.js'
import { bucketDefaults } from './config.js'
import { MetricsStore } from './store.js'
import type { BucketName, Point } from './types.js'

const MIN = 60_000
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0)

let dir: string
let store: MetricsStore
let notify: ReturnType<typeof vi.fn<(e: AlertEvent) => void>>
let state: MemoryState

class MemoryState implements AlertStateStore {
  readonly rows = new Map<string, AlertEvent>()
  async load() {
    return new Map(this.rows)
  }
  async save(e: AlertEvent) {
    this.rows.set(`${e.rule}\u0000${e.subject}`, structuredClone(e))
  }
  readonly pruned: number[] = []
  async prune(before: number) {
    this.pruned.push(before)
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'metrics-alerts-'))
  store = new MetricsStore(dir, { now: () => NOW, log: () => {} })
  for (const [name, opts] of Object.entries(bucketDefaults({}))) {
    store.registerBucket(name as BucketName, opts)
  }
  notify = vi.fn()
  state = new MemoryState()
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const gauge = (
  metric: string,
  labels: Record<string, string>,
  ts: number,
  value: number
): Point => ({
  metric,
  kind: 'gauge',
  labels,
  ts,
  value,
})

/** One sample per minute for the `minutes` minutes ending at NOW. */
function writeDisk(minutes: number, usedRatio: number, from = NOW - minutes * MIN) {
  const labels = { node: 'n1', mount: '/' }
  const points: Point[] = []
  for (let ts = from; ts <= NOW; ts += MIN) {
    points.push(gauge('disk_total_bytes', labels, ts, 1000))
    points.push(gauge('disk_free_bytes', labels, ts, 1000 * (1 - usedRatio)))
  }
  store.write('host', points)
}

const evaluate = (now = NOW, cells: string[] = []) =>
  evaluateAlerts(store, state, async () => cells, now, notify)

const evaluateExtra = (extra: Parameters<typeof evaluateAlerts>[6]) =>
  evaluateAlerts(store, state, async () => [], NOW, notify, undefined, extra)

describe('disk_full', () => {
  it('fires once after 11 minutes at 86% and does not re-notify', async () => {
    writeDisk(11, 0.86)
    const events = await evaluate()
    expect(events).toHaveLength(1)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0]![0]).toMatchObject({
      rule: 'disk_full',
      subject: 'host:n1:/',
      teamId: null,
      state: 'firing',
      startedAt: NOW,
    })
    expect(await evaluate()).toEqual([])
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('does not fire when only the last 9 minutes are over the threshold', async () => {
    writeDisk(9, 0.86)
    expect(await evaluate()).toEqual([])
    expect(notify).not.toHaveBeenCalled()
  })

  it('does not fire when one sample inside the window is below the threshold', async () => {
    writeDisk(12, 0.86)
    store.write('host', [gauge('disk_free_bytes', { node: 'n1', mount: '/' }, NOW - 5 * MIN, 900)])
    expect(await evaluate()).toEqual([])
  })

  it('resolves once usage drops back to 50% and notifies once', async () => {
    writeDisk(11, 0.86)
    await evaluate()
    notify.mockClear()
    const later = NOW + 20 * MIN
    const labels = { node: 'n1', mount: '/' }
    const points: Point[] = []
    for (let ts = NOW + MIN; ts <= later; ts += MIN) {
      points.push(gauge('disk_total_bytes', labels, ts, 1000))
      points.push(gauge('disk_free_bytes', labels, ts, 500))
    }
    store.write('host', points)
    const events = await evaluate(later)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ state: 'resolved', startedAt: NOW })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(await evaluate(later)).toEqual([])
  })

  it('fires on a dip inside every minute even when each minute ends recovered', async () => {
    const labels = { node: 'n1', mount: '/' }
    const points: Point[] = []
    for (let ts = NOW - 11 * MIN; ts <= NOW; ts += MIN) {
      points.push(gauge('disk_total_bytes', labels, ts, 1000))
      points.push(gauge('disk_free_bytes', labels, ts, 140)) // 86% used
      if (ts < NOW) points.push(gauge('disk_free_bytes', labels, ts + 30_000, 500)) // back to 50%
    }
    store.write('host', points)
    const events = await evaluate()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ rule: 'disk_full', state: 'firing' })
  })

  it('a fresh evaluator restores state from the store and stays quiet', async () => {
    writeDisk(11, 0.86)
    await evaluate()
    notify.mockClear()
    // "Restart": a new evaluation over the same persisted state.
    expect(await evaluateAlerts(store, state, async () => [], NOW, notify)).toEqual([])
    expect(notify).not.toHaveBeenCalled()
  })
})

describe('disk_critical', () => {
  it('fires only above the critical ratio, independently of disk_full', async () => {
    writeDisk(11, 0.86)
    expect(await evaluate()).toMatchObject([{ rule: 'disk_full', state: 'firing' }])
    notify.mockClear()
    // Crossing 95% opens a separate critical episode; the warning stays firing.
    const later = NOW + 12 * MIN
    const labels = { node: 'n1', mount: '/' }
    const points: Point[] = []
    for (let ts = NOW + MIN; ts <= later; ts += MIN) {
      points.push(gauge('disk_total_bytes', labels, ts, 1000))
      points.push(gauge('disk_free_bytes', labels, ts, 40))
    }
    store.write('host', points)
    const events = await evaluate(later)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      rule: 'disk_critical',
      subject: 'host:n1:/',
      state: 'firing',
      detail: { threshold: 0.95, level: 'critical' },
    })
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('does not fire at 95% exactly', async () => {
    writeDisk(11, 0.95)
    const events = await evaluate()
    expect(events.map((e) => e.rule)).toEqual(['disk_full'])
  })
})

describe('mem_low', () => {
  it('fires when available memory stays under 10%', async () => {
    const labels = { node: 'n1' }
    const points: Point[] = []
    for (let ts = NOW - 11 * MIN; ts <= NOW; ts += MIN) {
      points.push(gauge('mem_total_bytes', labels, ts, 1000))
      points.push(gauge('mem_available_bytes', labels, ts, 50))
    }
    store.write('host', points)
    const events = await evaluate()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ rule: 'mem_low', subject: 'host:n1:mem' })
  })
})

describe('host alerts across cells', () => {
  it('evaluates the same node name in two cells separately', async () => {
    const points: Point[] = []
    for (let ts = NOW - 11 * MIN; ts <= NOW; ts += MIN) {
      // Each cell alone is at 50% / 60% available; summed they would differ.
      points.push(gauge('mem_total_bytes', { cell: 'c1', node: 'n1' }, ts, 1000))
      points.push(gauge('mem_available_bytes', { cell: 'c1', node: 'n1' }, ts, 50))
      points.push(gauge('mem_total_bytes', { cell: 'c2', node: 'n1' }, ts, 1000))
      points.push(gauge('mem_available_bytes', { cell: 'c2', node: 'n1' }, ts, 600))
    }
    store.write('host', points)
    const events = await evaluate()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ rule: 'mem_low', subject: 'host:c1/n1:mem' })
    expect(events[0]!.detail).toMatchObject({ cell: 'c1', node: 'n1' })
  })

  it('keeps the plain subject when the node is named after its cell', async () => {
    const points: Point[] = []
    for (let ts = NOW - 11 * MIN; ts <= NOW; ts += MIN) {
      points.push(gauge('mem_total_bytes', { cell: 'plane', node: 'plane' }, ts, 1000))
      points.push(gauge('mem_available_bytes', { cell: 'plane', node: 'plane' }, ts, 50))
    }
    store.write('host', points)
    const [event] = await evaluate()
    expect(event).toMatchObject({ subject: 'host:plane:mem' })
  })
})

describe('cell_silent', () => {
  const report = (cell: string, ts: number): Point => ({
    metric: 'launches_ready',
    kind: 'counter',
    labels: { cell },
    ts,
    value: 1,
  })
  const window = (cell: string, ts: number, windowMs: number): Point => ({
    metric: 'report_window_ms',
    kind: 'gauge',
    labels: { cell },
    ts,
    value: windowMs,
  })
  const writeReport = (cell: string, ts: number, windowMs: number) => {
    store.write('cell', [report(cell, ts), window(cell, ts, windowMs)])
  }

  it('fires after 4 report periods of silence, only for registered cells', async () => {
    store.write('cell', [report('c1', NOW - 14 * MIN), report('c1', NOW - 12 * MIN)])
    store.write('cell', [report('ghost', NOW - 60 * MIN), report('ghost', NOW - 58 * MIN)])
    // period 2m, silent 12m (> 3 x 2m)
    const events = await evaluate(NOW, ['c1'])
    expect(events.map((e) => e.subject)).toEqual(['cell:c1'])
    expect(events[0]).toMatchObject({ rule: 'cell_silent', state: 'firing', teamId: null })
  })

  it('stays quiet within 3 periods and for a cell that never reported', async () => {
    store.write('cell', [report('c1', NOW - 5 * MIN), report('c1', NOW - 3 * MIN)])
    expect(await evaluate(NOW, ['c1', 'new-cell'])).toEqual([])
  })

  it('uses 60s as the period when there is only one sample', async () => {
    store.write('cell', [report('c1', NOW - 4 * MIN)])
    expect(await evaluate(NOW, ['c1'])).toHaveLength(1)
  })

  it('uses the report window as the period when ingest recorded one', async () => {
    writeReport('c1', NOW - 100_000, 30_000)
    writeReport('c2', NOW - 80_000, 30_000)
    const events = await evaluate(NOW, ['c1', 'c2'])
    expect(events.map((e) => e.subject)).toEqual(['cell:c1'])
    expect(events[0]?.detail).toMatchObject({ periodMs: 30_000 })
  })
})

describe('container_mem', () => {
  const labels = (instance: string) => ({ container_id: 'ctr1', team_id: 'acme', instance })

  it('fires per instance at 96% for 6 minutes; instances without max are skipped', async () => {
    const points: Point[] = []
    for (let ts = NOW - 6 * MIN; ts <= NOW; ts += MIN) {
      points.push(gauge('memory_bytes', labels('i-hot'), ts, 960))
      points.push(gauge('memory_max_bytes', labels('i-hot'), ts, 1000))
      points.push(gauge('memory_bytes', labels('i-cool'), ts, 500))
      points.push(gauge('memory_max_bytes', labels('i-cool'), ts, 1000))
      points.push(gauge('memory_bytes', labels('i-nomax'), ts, 999))
    }
    store.write('container', points)
    const events = await evaluate()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      rule: 'container_mem',
      subject: 'container:acme:ctr1:i-hot',
      teamId: 'acme',
      state: 'firing',
    })
    expect(events[0]!.detail.instance).toBe('i-hot')
  })

  it('judges a container mid-move by the cell that reported last, not the sum', async () => {
    const at = (cell: string) => ({ ...labels('i-1'), cell })
    const points: Point[] = []
    for (let ts = NOW - 6 * MIN; ts <= NOW; ts += MIN) {
      // The new cell runs it hot; the old cell still reports a stale idle copy.
      points.push(gauge('memory_bytes', at('new'), ts, 990))
      points.push(gauge('memory_max_bytes', at('new'), ts, 1000))
      if (ts < NOW - MIN) {
        points.push(gauge('memory_bytes', at('old'), ts, 100))
        points.push(gauge('memory_max_bytes', at('old'), ts, 1000))
      }
    }
    store.write('container', points)
    const events = await evaluate()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ subject: 'container:acme:ctr1:i-1', state: 'firing' })
    expect(events[0]!.detail).toMatchObject({ memoryBytes: 990, memoryMaxBytes: 1000 })
  })

  it('fires on a spike inside every minute even when each minute ends low', async () => {
    const points: Point[] = []
    for (let ts = NOW - 6 * MIN; ts <= NOW; ts += MIN) {
      points.push(gauge('memory_max_bytes', labels('i-1'), ts, 1000))
      points.push(gauge('memory_bytes', labels('i-1'), ts, 990))
      if (ts < NOW) points.push(gauge('memory_bytes', labels('i-1'), ts + 30_000, 200))
    }
    store.write('container', points)
    const events = await evaluate()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ subject: 'container:acme:ctr1:i-1', state: 'firing' })
  })
})

describe('persistent alert identity', () => {
  it('strips unsafe text and byte-bounds identity before save and notify', async () => {
    const longSubject = `container:bad\u0000${'界'.repeat(800)}`
    const longTeam = `team\u0000-${'x'.repeat(300)}`
    const extra = async () => ({
      candidates: [
        {
          rule: 'user:ar_unsafe' as const,
          subject: longSubject,
          teamId: longTeam,
          firing: true,
          detail: { label: 'bad\u0000label', 'nested\u0000key': true },
        },
      ],
    })

    const events = await evaluateExtra(extra)
    expect(events).toHaveLength(1)
    const event = events[0]!
    expect(event.subject).not.toContain('\u0000')
    expect(event.subject).toMatch(/~[0-9a-f]{16}$/)
    expect(Buffer.byteLength(event.subject, 'utf8')).toBeLessThanOrEqual(ALERT_SUBJECT_MAX_BYTES)
    expect(event.teamId).not.toContain('\u0000')
    expect(Buffer.byteLength(event.teamId ?? '', 'utf8')).toBeLessThanOrEqual(
      ALERT_TEAM_ID_MAX_BYTES
    )
    expect(event.detail).toMatchObject({ label: 'badlabel', nestedkey: true })
    expect(notify).toHaveBeenCalledWith(event)

    notify.mockClear()
    expect(await evaluateExtra(extra)).toEqual([])
    expect(notify).not.toHaveBeenCalled()
  })

  it('keeps NUL variants distinct from the identity they sanitize to', async () => {
    const clean = 'container:acme:ctr1:i-1'
    const dirty = 'container:acme:ctr1:\u0000i-1'
    const extra = async () => ({
      candidates: [clean, dirty].map((subject) => ({
        rule: 'user:ar_collision' as const,
        subject,
        teamId: 'team-a',
        firing: true,
        detail: {},
      })),
    })

    const events = await evaluateExtra(extra)
    expect(events).toHaveLength(2)
    expect(events[0]!.subject).toBe(clean)
    expect(events[1]!.subject).not.toBe(clean)
    expect(events[1]!.subject).toMatch(/~[0-9a-f]{16}$/)
    expect(new Set(events.map((event) => event.subject)).size).toBe(2)
  })
})

describe('per-event failure isolation', () => {
  const extraSubjects = (subjects: string[]) => async () => ({
    candidates: subjects.map((subject) => ({
      rule: 'user:ar_fault' as const,
      subject,
      teamId: 'team-a',
      firing: true,
      detail: {},
    })),
  })

  it('continues the round when one alert cannot be persisted', async () => {
    const save = state.save.bind(state)
    const saveSpy = vi.spyOn(state, 'save').mockImplementation(async (event) => {
      if (event.subject === 'bad') throw new Error('database rejected subject')
      await save(event)
    })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const events = await evaluateExtra(extraSubjects(['bad', 'good']))
      expect(events.map((e) => e.subject)).toEqual(['good'])
      expect(state.rows.has('user:ar_fault\u0000bad')).toBe(false)
      expect(state.rows.has('user:ar_fault\u0000good')).toBe(true)
      expect(notify.mock.calls.map(([e]) => e.subject)).toEqual(['good'])
      expect(error).toHaveBeenCalledTimes(1)
    } finally {
      error.mockRestore()
      saveSpy.mockRestore()
    }
  })

  it('continues the round when one alert notification fails, then retries it next round', async () => {
    let failBad = true
    notify.mockImplementation((event) => {
      if (event.subject === 'bad' && failBad) throw new Error('notification channel failed')
    })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const events = await evaluateExtra(extraSubjects(['bad', 'good']))
      // The undelivered transition is not reported changed yet; its state is
      // persisted as pending so the next round retries it (same startedAt)
      // instead of losing the notification forever.
      expect(events.map((e) => e.subject)).toEqual(['good'])
      expect(state.rows.get('user:ar_fault\u0000bad')).toMatchObject({
        state: 'firing',
        notified: false,
        startedAt: NOW,
      })
      expect(state.rows.get('user:ar_fault\u0000good')).toMatchObject({ notified: true })
      expect(notify).toHaveBeenCalledTimes(2)
      expect(error).toHaveBeenCalledTimes(1)

      failBad = false
      const retried = await evaluateExtra(extraSubjects(['bad', 'good']))
      expect(retried.map((e) => [e.subject, e.startedAt, e.notified])).toEqual([['bad', NOW, true]])
      expect(state.rows.get('user:ar_fault\u0000bad')).toMatchObject({ notified: true })
      expect(await evaluateExtra(extraSubjects(['bad', 'good']))).toEqual([])
      expect(error).toHaveBeenCalledTimes(1)
    } finally {
      error.mockRestore()
    }
  })

  it('retries a lost resolved notification until it is delivered', async () => {
    const firing = extraSubjects(['gone'])
    const notFiring = async () => ({
      candidates: [
        {
          rule: 'user:ar_fault' as const,
          subject: 'gone',
          teamId: 'team-a',
          firing: false,
          detail: {},
        },
      ],
    })
    await evaluateExtra(firing)
    expect(state.rows.get('user:ar_fault\u0000gone')).toMatchObject({ notified: true })

    let failResolved = true
    notify.mockImplementation((event) => {
      if (event.state === 'resolved' && failResolved) throw new Error('notification channel failed')
    })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await evaluateExtra(notFiring)).toEqual([])
      expect(state.rows.get('user:ar_fault\u0000gone')).toMatchObject({
        state: 'resolved',
        notified: false,
      })
      failResolved = false
      const retried = await evaluateExtra(notFiring)
      expect(retried.map((e) => [e.state, e.startedAt, e.notified])).toEqual([
        ['resolved', NOW, true],
      ])
      expect(await evaluateExtra(notFiring)).toEqual([])
    } finally {
      error.mockRestore()
    }
  })
})

describe('user rule candidates', () => {
  const userFiring = (ruleId: string, subject: string): AlertEvent => ({
    rule: `user:${ruleId}`,
    subject,
    teamId: 'team-a',
    state: 'firing',
    startedAt: NOW - 10 * MIN,
    detail: { ruleId },
  })
  const withExtra = (extra: Parameters<typeof evaluateAlerts>[6], now = NOW) =>
    evaluateAlerts(store, state, async () => [], now, notify, undefined, extra)

  it('still evaluates built-ins and holds user alerts when user rules throw', async () => {
    writeDisk(11, 0.86)
    await state.save(userFiring('ar_1', 'container:team-a:ctr-1'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const events = await withExtra(async () => {
        throw new Error('database unavailable')
      })
      expect(events.map((e) => [e.rule, e.state])).toEqual([['disk_full', 'firing']])
      expect(error).toHaveBeenCalledTimes(1)
    } finally {
      error.mockRestore()
    }
    expect(state.rows.get('user:ar_1\u0000container:team-a:ctr-1')?.state).toBe('firing')
  })

  it('keeps held rules firing and resolves missing subjects of other rules', async () => {
    await state.save(userFiring('ar_held', 'container:team-a:ctr-1'))
    await state.save(userFiring('ar_gone', 'container:team-a:ctr-2'))
    const events = await withExtra(async () => ({
      candidates: [],
      held: new Set(['user:ar_held']),
    }))
    expect(events.map((e) => [e.rule, e.state])).toEqual([['user:ar_gone', 'resolved']])
    expect(state.rows.get('user:ar_held\u0000container:team-a:ctr-1')?.state).toBe('firing')
  })

  it('resolves a held rule subject that is present and no longer breaching', async () => {
    await state.save(userFiring('ar_held', 'container:team-a:ctr-1'))
    const events = await withExtra(async () => ({
      candidates: [
        {
          rule: 'user:ar_held',
          subject: 'container:team-a:ctr-1',
          teamId: 'team-a',
          firing: false,
          detail: {},
        },
      ],
      held: new Set(['user:ar_held']),
    }))
    expect(events.map((e) => [e.rule, e.state])).toEqual([['user:ar_held', 'resolved']])
  })
})

describe('resolved alert retention', () => {
  it('asks the state store to prune resolved alerts past the retention window', async () => {
    await evaluate()
    expect(state.pruned).toEqual([NOW - RESOLVED_RETENTION_MS])
  })
})

describe('alertConfigFromEnv', () => {
  it('reads overrides and ignores invalid values', () => {
    const cfg = alertConfigFromEnv({
      PLANE_ALERT_DISK_RATIO: '0.8',
      PLANE_ALERT_DISK_CRITICAL_RATIO: '0.97',
      PLANE_ALERT_DISK_FOR_MS: '120000',
      PLANE_ALERT_MEM_RATIO: 'abc',
      PLANE_ALERT_CELL_SILENT_PERIODS: '5',
    })
    expect(cfg.diskRatio).toBe(0.8)
    expect(cfg.diskCriticalRatio).toBe(0.97)
    expect(cfg.diskForMs).toBe(120_000)
    expect(cfg.memRatio).toBe(0.1)
    expect(cfg.cellSilentPeriods).toBe(5)
    expect(cfg.containerMemForMs).toBe(5 * MIN)
    expect(alertConfigFromEnv({}).diskRatio).toBe(0.85)
    expect(alertConfigFromEnv({}).diskCriticalRatio).toBe(0.95)
  })
})
