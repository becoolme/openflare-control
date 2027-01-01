import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  aggregateMetrics,
  cellReportSchema,
  MAX_RESOURCE_CLASSES_PER_OWNER,
  MAX_RESOURCE_OWNERS_PER_KIND,
  MAX_RESOURCE_RECORDS_PER_KIND,
  MAX_RESOURCE_RECORDS_TOTAL,
  percentile,
  type CellReport,
} from './cellReport.js'

const report = (over: Partial<CellReport> = {}): CellReport => ({
  schemaVersion: 1,
  cellId: 'cell-1',
  sampledAtMs: 1_000,
  windowMs: 30_000,
  pods: [
    {
      podId: 'pod-0',
      bootId: '1:pod-0',
      windowMs: 30_000,
      firstSample: false,
      reset: false,
      workers: [
        {
          workerId: 'team:w',
          requests: 10,
          errorRequests: 1,
          serverErrors: 1,
          exceptions: 0,
          requestBytes: 100,
          responseBytes: 200,
          inflight: 2,
          requestDuration: {
            count: 10,
            sumSeconds: 0.2,
            buckets: [
              { le: 0.005, count: 5 },
              { le: 0.05, count: 10 },
            ],
          },
        },
      ],
      tenants: [
        {
          tenantId: 'team',
          cpuSeconds: 0.25,
          memoryRssBytes: 1024,
          doStorage: [],
        },
      ],
      launches: { ready: 1, failed: 0 },
      wakes: { ok: 0, failed: 0 },
      wakeSeconds: { count: 0, sumSeconds: 0, buckets: [] },
    },
  ],
  resources: {
    sampledAtMs: 1_000,
    d1: {},
    queues: {},
    workflows: {},
    durableObjects: {},
    errors: [],
  },
  ...over,
})

describe('percentile', () => {
  it('returns the containing bucket upper bound in milliseconds', () => {
    const buckets = new Map([
      [0.005, 5],
      [0.05, 10],
    ])
    expect(percentile(buckets, 10, 0.5)).toBe(5)
    expect(percentile(buckets, 10, 0.99)).toBe(50)
  })

  it('returns null when the quantile is beyond the last finite bucket', () => {
    expect(percentile(new Map([[0.005, 1]]), 10, 0.99)).toBeNull()
    expect(percentile(new Map(), 10, 0.5)).toBeNull()
    expect(percentile(new Map([[0.005, 5]]), 0, 0.5)).toBeNull()
  })
})

describe('aggregateMetrics', () => {
  it('sums deltas across pods and keeps the newest inflight gauge', () => {
    const first = report()
    const second = report({
      sampledAtMs: 2_000,
      pods: [
        {
          ...report().pods[0]!,
          podId: 'pod-1',
          workers: [{ ...report().pods[0]!.workers[0]!, requests: 5, inflight: 0 }],
        },
      ],
    })
    const agg = aggregateMetrics([first, second], 60_000)
    expect(agg.source).toBe('runtime')
    expect(agg.requests).toBe(15)
    expect(agg.cpuMs).toBe(500)
    expect(agg.coldStarts).toBe(0)
    expect(agg.launches).toEqual({ ready: 2, failed: 0 })
    expect(agg.inflight).toBe(2)
    expect(agg.latency).toEqual({ p50: 5, p99: 50 })
    expect(agg.lastEventAt).toBe(new Date(2_000).toISOString())
    expect(agg.sampledAt).toBe(new Date(2_000).toISOString())
    expect(agg.sampleIntervalMs).toBe(30_000)
    expect(agg.nextExpectedSampleAt).toBe(new Date(32_000).toISOString())
    expect(agg.workers).toEqual([
      {
        workerId: 'team:w',
        requests: 15,
        errors: 2,
        serverErrors: 2,
        exceptions: 0,
        requestBytes: 200,
        responseBytes: 400,
        inflight: 2,
        latency: { p50: 5, p99: 50 },
      },
    ])
  })

  it("counts hibernated tenants from each pod's newest report only", () => {
    // Pre-s2z runtime: the field is absent everywhere → null, not 0.
    expect(aggregateMetrics([report()], 60_000).hibernatedTenants).toBeNull()

    const asleep = (tenantId: string, seconds: number) => ({
      tenantId,
      cpuSeconds: 0,
      memoryRssBytes: 0,
      hibernatedSeconds: seconds,
      doStorage: [],
    })
    const pod = (over: object = {}) => ({ ...report().pods[0]!, ...over })
    // Older report had two asleep; the newest kept only one (the other
    // woke — its tenant row is simply absent, it cannot regress the
    // count by lingering).
    const older = report({
      sampledAtMs: 1_000,
      pods: [pod({ tenants: [asleep('team', 30), asleep('team-b', 5)] })],
    })
    const newer = report({
      sampledAtMs: 2_000,
      pods: [pod({ tenants: [asleep('team', 60), asleep('team-b', 0)] })],
    })
    const agg = aggregateMetrics([newer, older], 60_000)
    // `0` counts as reported-but-awake: one asleep, and the pod did
    // report the field → a real number, not null.
    expect(agg.hibernatedTenants).toBe(1)

    // A second pod reporting the field contributes its own count.
    const twoPods = report({
      sampledAtMs: 3_000,
      pods: [
        pod({ tenants: [asleep('team', 60)] }),
        pod({ podId: 'pod-1', tenants: [asleep('team-b', 12), asleep('team-c', 3)] }),
      ],
    })
    expect(aggregateMetrics([twoPods, newer, older], 60_000).hibernatedTenants).toBe(3)
  })

  it('states plainly that per-worker CPU and cold starts are not attributed', () => {
    const agg = aggregateMetrics([report()], 60_000, 'team:w')
    expect(agg.note).toContain('Per-worker CPU and cold starts are not currently attributed')
    expect(agg.note).toContain('so both are null here')
    // A first report has no cadence to state yet.
    const first = aggregateMetrics([report({ windowMs: 0 })], 60_000)
    expect(first.sampledAt).toBe(new Date(1_000).toISOString())
    expect(first.sampleIntervalMs).toBeNull()
    expect(first.nextExpectedSampleAt).toBeNull()
    expect(aggregateMetrics([], 60_000)).toMatchObject({
      sampledAt: null,
      sampleIntervalMs: null,
      nextExpectedSampleAt: null,
    })
  })

  it('filters worker metrics and refuses to attribute tenant/pod numbers', () => {
    const agg = aggregateMetrics([report()], 60_000, 'team:w')
    expect(agg.requests).toBe(10)
    expect(agg.cpuMs).toBeNull()
    expect(agg.coldStarts).toBeNull()
    expect(agg.hibernatedTenants).toBeNull()

    const other = aggregateMetrics([report()], 60_000, 'team:other')
    expect(other.requests).toBe(0)
    expect(other.inflight).toBe(0)
    // A worker-scoped response does not leak the other workers' breakdown.
    expect(other.workers).toEqual([])
  })
})

describe('DO takeover status wire field', () => {
  const withTakeover = (takeover: unknown) => ({
    ...report(),
    resources: {
      ...report().resources!,
      durableObjects: {
        'team:w': {
          Counter: {
            declared: true,
            instances: [],
            instanceCount: 0,
            storageBytes: 0,
            truncated: false,
            sampledAtMs: 1_000,
            takeover,
          },
        },
      },
    },
  })

  it.each(['waiting-for-lease', 'restoring', 'serving', 'failed'] as const)(
    'accepts the runtime failover state %s as an additive optional key',
    (takeover) => {
      const parsed = cellReportSchema.safeParse(withTakeover(takeover))
      if (!parsed.success) console.error(parsed.error.issues)
      expect(parsed.success).toBe(true)
      if (parsed.success) {
        expect(parsed.data.resources?.durableObjects['team:w']?.Counter?.takeover).toBe(takeover)
      }
    }
  )

  it('rejects a takeover value outside the runtime enum', () => {
    expect(cellReportSchema.safeParse(withTakeover('unknown')).success).toBe(false)
  })
})

describe('vendored cell-report wire fixture', () => {
  it('parses under the strict schema the ingest route uses', () => {
    // `packages/control/test/fixtures/cell-report.json` is a copy of the
    // runtime's `fixtures/of-wire/cell-report.json` (refreshed by
    // `pnpm run sync:openflare-contract`). Validating it here keeps the
    // periodic-report contract honest without needing a database.
    const raw = readFileSync(
      new URL('../../../packages/control/test/fixtures/cell-report.json', import.meta.url),
      'utf8'
    )
    const parsed = cellReportSchema.safeParse(JSON.parse(raw))
    if (!parsed.success) console.error(parsed.error.issues)
    expect(parsed.success).toBe(true)
  })
})

describe('DO usage wire field', () => {
  // The per worker x class `usage` block from the runtime's
  // `fixtures/of-wire/cell-report.json` (becoolme/openflare#525). The vendored
  // fixture predates it, so the block is grafted onto that fixture here; once
  // the pin moves, the vendored fixture test above covers it too.
  const usage = () => ({
    rowsRead: 812,
    rowsWritten: 26,
    kvRowsReadEstimated: 120,
    kvRowsWrittenEstimated: 40,
    deleteAllCalls: 1,
    requests: { http: 40, rpc: 12, alarm: 2, wsUpgrade: 1, wsMessagesIn: 3 },
    activeSeconds: 12.5,
    complete: true,
  })
  const withUsage = (value: unknown) => {
    const raw = JSON.parse(
      readFileSync(
        new URL('../../../packages/control/test/fixtures/cell-report.json', import.meta.url),
        'utf8'
      )
    )
    raw.resources.durableObjects['team-001:api'].Counter.usage = value
    return raw
  }

  it('accepts the runtime fixture usage block as an additive optional key', () => {
    const parsed = cellReportSchema.safeParse(withUsage(usage()))
    if (!parsed.success) console.error(parsed.error.issues)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.resources?.durableObjects['team-001:api']?.Counter?.usage).toEqual(usage())
    }
  })

  it('still accepts a DO class entry without usage', () => {
    const raw = withUsage(undefined)
    delete raw.resources.durableObjects['team-001:api'].Counter.usage
    expect(cellReportSchema.safeParse(raw).success).toBe(true)
  })

  it.each([
    ['an unknown usage field', { ...usage(), cpuSeconds: 1 }],
    ['an unknown request kind', { ...usage(), requests: { ...usage().requests, cron: 1 } }],
    ['a negative row count', { ...usage(), rowsRead: -1 }],
    ['a negative request count', { ...usage(), requests: { ...usage().requests, rpc: -1 } }],
    ['negative active seconds', { ...usage(), activeSeconds: -0.5 }],
    ['a fractional counter', { ...usage(), rowsWritten: 1.5 }],
    ['a missing field', (({ complete: _, ...rest }) => rest)(usage())],
  ])('rejects %s', (_name, value) => {
    expect(cellReportSchema.safeParse(withUsage(value)).success).toBe(false)
  })
})

describe('d1 query counters wire field', () => {
  // The vendored fixture carries the section, but the additive contract is
  // pinned explicitly here: a well-formed `queries` block parses and a
  // malformed one is rejected. Reports without it (older runtimes) validate
  // unchanged — every other report in this file parses without the section.
  const withQueries = (queries: unknown) => ({
    ...report(),
    resources: {
      ...report().resources!,
      d1: {
        '01jqqm3b4y6zq8f0v2w5x7k9ae': {
          sizeBytes: 8192,
          pageCount: 2,
          pageSize: 4096,
          tableCount: 1,
          tables: ['t'],
          indexCount: 0,
          userVersion: 0,
          queries,
        },
      },
    },
  })

  it('accepts the runtime query-metrics section as an additive optional key', () => {
    const parsed = cellReportSchema.safeParse(
      withQueries({
        reads: 7,
        writes: 3,
        rowsRead: 20,
        rowsWritten: 4,
        errors: { constraint: 1, syntax: 0, timeout: 0, busy: 0, other: 0 },
        latency: { count: 10, sumSeconds: 0.4, buckets: [{ le: 0.05, count: 10 }] },
      })
    )
    if (!parsed.success) console.error(parsed.error.issues)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.resources?.d1['01jqqm3b4y6zq8f0v2w5x7k9ae']?.queries?.reads).toBe(7)
    }
  })

  it('rejects a queries section missing an error class or histogram field', () => {
    expect(
      cellReportSchema.safeParse(
        withQueries({
          reads: 7,
          writes: 3,
          rowsRead: 20,
          rowsWritten: 4,
          errors: { constraint: 1, syntax: 0, timeout: 0, busy: 0 },
          latency: { count: 10, sumSeconds: 0.4, buckets: [] },
        })
      ).success
    ).toBe(false)
    expect(
      cellReportSchema.safeParse(
        withQueries({
          reads: 7,
          writes: 3,
          rowsRead: 20,
          rowsWritten: 4,
          errors: { constraint: 1, syntax: 0, timeout: 0, busy: 0, other: 0 },
          latency: { count: 10, buckets: [] },
        })
      ).success
    ).toBe(false)
  })
})

describe('D1 query shape report contract', () => {
  it('accepts bounded opt-in minute buckets and rejects literal-sized shape spam', () => {
    const base = report()
    const db = '01jqqm3b4y6zq8f0v2w5x7k9ae'
    const stats = {
      sizeBytes: 4096,
      pageCount: 1,
      pageSize: 4096,
      tableCount: 1,
      tables: ['t'],
      indexCount: 0,
      userVersion: 0,
      queryShapes: {
        captureEnabled: true,
        enabledUntilMs: 180_000,
        intervalMs: 60_000,
        buckets: [
          {
            bucketStartMs: 60_000,
            complete: true,
            droppedShapes: 0,
            shapes: [
              {
                shape: 'SELECT * FROM t WHERE id IN (?)',
                source: 'console',
                count: 2,
                errors: 0,
                rowsRead: 4,
                rowsWritten: 0,
                totalSeconds: 0.004,
                maxSeconds: 0.003,
                lastSeenMs: 61_000,
                latencyBuckets: [
                  { le: 0.005, count: 2 },
                  { le: 0.05, count: 2 },
                ],
              },
            ],
          },
        ],
      },
    }
    const valid = {
      ...base,
      resources: { ...base.resources!, d1: { [db]: stats } },
    }
    expect(cellReportSchema.safeParse(valid).success).toBe(true)
    const invalid = structuredClone(valid) as {
      resources: {
        d1: Record<string, { queryShapes: { buckets: { shapes: { shape: string }[] }[] } }>
      }
    }
    invalid.resources.d1[db]!.queryShapes.buckets[0]!.shapes[0]!.shape = 'x'.repeat(257)
    expect(cellReportSchema.safeParse(invalid).success).toBe(false)
  })
})

describe('alert-facing cell report text validation', () => {
  const alertTextReport = (): CellReport =>
    report({
      host: {
        node: 'node-a',
        sampledAtMs: 1_000,
        disks: [{ mount: '/', totalBytes: 1_000, freeBytes: 100 }],
      },
      containers: [
        {
          containerId: 'ctr-a',
          teamId: 'tenant-a',
          instance: 'i-0',
          sampledAtMs: 1_000,
        },
      ],
    })

  it.each([
    [
      'host.node',
      (raw: CellReport) => {
        raw.host!.node = 'bad\u0000node'
      },
    ],
    [
      'host.disks.0.mount',
      (raw: CellReport) => {
        raw.host!.disks[0]!.mount = '/bad\u0000mount'
      },
    ],
    [
      'containers.0.containerId',
      (raw: CellReport) => {
        raw.containers![0]!.containerId = 'ctr\u0000a'
      },
    ],
    [
      'containers.0.teamId',
      (raw: CellReport) => {
        raw.containers![0]!.teamId = 'tenant\u0000a'
      },
    ],
    [
      'containers.0.instance',
      (raw: CellReport) => {
        raw.containers![0]!.instance = 'i\u00000'
      },
    ],
  ])('rejects NUL in %s before ingest', (path, mutate) => {
    const raw = alertTextReport()
    mutate(raw)
    const parsed = cellReportSchema.safeParse(raw)
    expect(parsed.success).toBe(false)
    if (!parsed.success) expect(parsed.error.issues[0]?.path.join('.')).toBe(path)
  })

  it.each(['containerId', 'teamId', 'instance'] as const)(
    'accepts %s at 256 characters and rejects 257',
    (field) => {
      const atLimit = alertTextReport()
      atLimit.containers![0]![field] = 'x'.repeat(256)
      expect(cellReportSchema.safeParse(atLimit).success).toBe(true)

      const overLimit = alertTextReport()
      overLimit.containers![0]![field] = 'x'.repeat(257)
      const parsed = cellReportSchema.safeParse(overLimit)
      expect(parsed.success).toBe(false)
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path.join('.')).toBe(`containers.0.${field}`)
      }
    }
  )
})

describe('cellReportSchema queue messageRetentionMs', () => {
  type QueueEntryExtra = Partial<NonNullable<CellReport['resources']>['queues'][string]>
  const queueEntry = (extra: QueueEntryExtra = {}) => ({
    backlog: 0,
    backlogBytes: 0,
    oldestMessageTimestampMs: null,
    visible: 0,
    inFlight: 0,
    delayed: 0,
    dead: 0,
    ...extra,
  })
  type QueueStatsEntry = NonNullable<CellReport['resources']>['queues'][string]
  const parse = (entry: QueueStatsEntry) =>
    cellReportSchema.safeParse(
      report({
        resources: {
          sampledAtMs: 1_000,
          d1: {},
          queues: { qqqqqqqqqqqqqqqqqqqqqqqqqq: entry },
          workflows: {},
          durableObjects: {},
          errors: [],
        },
      })
    )

  it('accepts the absent field and whole-second millisecond values in range', () => {
    expect(parse(queueEntry()).success).toBe(true)
    expect(parse(queueEntry({ messageRetentionMs: 60_000 })).success).toBe(true)
    expect(parse(queueEntry({ messageRetentionMs: 1_209_600_000 })).success).toBe(true)
  })

  it.each([
    ['below the one-minute floor', 59_999],
    ['above the fourteen-day ceiling', 1_209_601_000],
    ['not a whole second', 90_500],
    ['fractional', 60_000.5],
  ])('rejects a retention %s', (_label, value) => {
    expect(parse(queueEntry({ messageRetentionMs: value })).success).toBe(false)
  })
})

describe('cellReportSchema resource record caps', () => {
  const d1Stats = {
    sizeBytes: 0,
    pageCount: 0,
    pageSize: 0,
    tableCount: 0,
    tables: [] as string[],
    indexCount: 0,
    userVersion: 0,
  }
  const queueStats = {
    backlog: 0,
    backlogBytes: 0,
    oldestMessageTimestampMs: null,
    visible: 0,
    inFlight: 0,
    delayed: 0,
    dead: 0,
  }
  const instanceSet = {
    declared: false,
    instances: [] as Array<{ id: string; bytes: number }>,
    instanceCount: 0,
    storageBytes: 0,
    truncated: false,
    sampledAtMs: 0,
  }
  const d1Records = (n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [String(i).padStart(26, '0'), d1Stats]))
  const withResources = (resources: Partial<NonNullable<CellReport['resources']>>) =>
    report({
      resources: {
        sampledAtMs: 1_000,
        d1: {},
        queues: {},
        workflows: {},
        durableObjects: {},
        errors: [],
        ...resources,
      },
    })

  const parseResources = (raw: CellReport) => {
    const parsed = cellReportSchema.safeParse(raw)
    expect(parsed.success).toBe(true)
    if (!parsed.success) throw parsed.error
    return parsed.data
  }

  it('keeps records at the per-kind cap untouched', () => {
    const data = parseResources(withResources({ d1: d1Records(MAX_RESOURCE_RECORDS_PER_KIND) }))
    expect(Object.keys(data.resources!.d1)).toHaveLength(MAX_RESOURCE_RECORDS_PER_KIND)
    expect(data.resources!.errors).toEqual([])
  })

  it('trims d1 records past the cap instead of rejecting the whole report', () => {
    const raw = withResources({ d1: d1Records(MAX_RESOURCE_RECORDS_PER_KIND + 5) })
    const data = parseResources(raw)
    // The rest of the report (pods = CPU/billing) survives.
    expect(data.pods).toEqual(raw.pods)
    const kept = Object.keys(data.resources!.d1)
    expect(kept).toHaveLength(MAX_RESOURCE_RECORDS_PER_KIND)
    // Deterministic subset: the lowest sorted keys, so history stays stable.
    expect(kept).toEqual(Object.keys(d1Records(MAX_RESOURCE_RECORDS_PER_KIND)).sort())
    expect(data.resources!.errors).toEqual([
      `plane kept ${MAX_RESOURCE_RECORDS_PER_KIND} d1 records and dropped 5 past the report cap`,
    ])
  })

  it('trims queue records past the per-kind cap', () => {
    const queues = Object.fromEntries(
      Array.from({ length: MAX_RESOURCE_RECORDS_PER_KIND + 1 }, (_, i) => [
        String(i).padStart(26, '0'),
        queueStats,
      ])
    )
    const data = parseResources(withResources({ queues }))
    expect(Object.keys(data.resources!.queues)).toHaveLength(MAX_RESOURCE_RECORDS_PER_KIND)
    expect(data.resources!.errors).toHaveLength(1)
  })

  it('trims classes past the per-owner cap', () => {
    const classes = Object.fromEntries(
      Array.from({ length: MAX_RESOURCE_CLASSES_PER_OWNER + 3 }, (_, i) => [
        `cls-${String(i).padStart(4, '0')}`,
        instanceSet,
      ])
    )
    const data = parseResources(withResources({ durableObjects: { 'team:worker': classes } }))
    expect(Object.keys(data.resources!.durableObjects['team:worker']!)).toHaveLength(
      MAX_RESOURCE_CLASSES_PER_OWNER
    )
    expect(data.resources!.errors).toEqual([
      `plane kept ${MAX_RESOURCE_CLASSES_PER_OWNER} durable object classes per owner and dropped 3 past the report cap`,
    ])
  })

  it('trims owners past the per-kind owner cap', () => {
    const workflows = Object.fromEntries(
      Array.from({ length: MAX_RESOURCE_OWNERS_PER_KIND + 2 }, (_, i) => [
        `owner-${String(i).padStart(5, '0')}`,
        { cls: instanceSet },
      ])
    )
    const data = parseResources(withResources({ workflows }))
    expect(Object.keys(data.resources!.workflows)).toHaveLength(MAX_RESOURCE_OWNERS_PER_KIND)
    expect(data.resources!.errors).toEqual([
      `plane kept ${MAX_RESOURCE_OWNERS_PER_KIND} workflow owners and dropped 2 past the report cap`,
    ])
  })

  it('bounds the total resource records across kinds', () => {
    // Each individual map stays within its own cap; only the total is over.
    const owners = Math.ceil(
      (MAX_RESOURCE_RECORDS_TOTAL -
        MAX_RESOURCE_RECORDS_PER_KIND * 2 -
        MAX_RESOURCE_CLASSES_PER_OWNER +
        1) /
        MAX_RESOURCE_CLASSES_PER_OWNER
    )
    const fullOwner = () =>
      Object.fromEntries(
        Array.from({ length: MAX_RESOURCE_CLASSES_PER_OWNER }, (_, j) => [`cls-${j}`, instanceSet])
      )
    const workflows = Object.fromEntries(
      Array.from({ length: owners }, (_, i) => [`owner-${String(i).padStart(3, '0')}`, fullOwner()])
    )
    const raw = withResources({
      d1: d1Records(MAX_RESOURCE_RECORDS_PER_KIND),
      queues: Object.fromEntries(
        Array.from({ length: MAX_RESOURCE_RECORDS_PER_KIND }, (_, i) => [
          String(i).padStart(26, '0'),
          queueStats,
        ])
      ),
      durableObjects: { 'team:worker': fullOwner() },
      workflows,
    })
    const data = parseResources(raw)
    const r = data.resources!
    const count = (owners: Record<string, Record<string, unknown>>) =>
      Object.values(owners).reduce((n, classes) => n + Object.keys(classes).length, 0)
    const total =
      Object.keys(r.d1).length +
      Object.keys(r.queues).length +
      count(r.workflows) +
      count(r.durableObjects)
    expect(total).toBeLessThanOrEqual(MAX_RESOURCE_RECORDS_TOTAL)
    // d1 and queues fill the budget first; whole owners are dropped after.
    expect(Object.keys(r.d1)).toHaveLength(MAX_RESOURCE_RECORDS_PER_KIND)
    expect(Object.keys(r.queues)).toHaveLength(MAX_RESOURCE_RECORDS_PER_KIND)
    expect(r.errors.some((e) => e.includes('in total'))).toBe(true)
  })
})
