import { describe, expect, it, vi } from 'vitest'
import {
  buildComputeDesiredPayload,
  OF_DO_TOMBSTONE_MAX,
  type OfCellWorkerView,
} from '../src/index.js'

const view = (over: Partial<OfCellWorkerView> = {}): OfCellWorkerView => ({
  workerId: 'w1',
  teamId: 't1',
  name: 'hello',
  versionId: 'v1',
  artifactDigest: 'a'.repeat(64),
  compatibilityDate: '2024-01-01',
  compatibilityFlags: [],
  bindings: [],
  hostnames: ['hello.example.com'],
  crons: [],
  quotas: { cpuMs: 10_000, memoryMb: 128, subrequests: 50, outboundConnections: 6 },
  ...over,
})

const build = (workers: OfCellWorkerView[], deletions: unknown[] = []) =>
  buildComputeDesiredPayload({ cellId: 'c1', revision: 3, workers, deletions: deletions as never })

describe('compute.desired builder', () => {
  it('groups workers by tenant and keeps routes and bindings', () => {
    const built = build([
      view(),
      view({
        workerId: 'w2',
        name: 'other',
        versionId: 'v2',
        bindings: [
          {
            name: 'KV',
            type: 'KV',
            resourceId: 'kv1',
            permissionRead: true,
            permissionWrite: false,
          },
        ],
        hostnames: [],
      }),
      view({ workerId: 'w3', teamId: 't2', name: 'third', hostnames: ['third.example.com'] }),
    ])
    expect(built.excluded).toEqual([])
    const tenants = built.payload.tenants
    expect(tenants.map((t) => t.tenantId)).toEqual(['t1', 't2'])
    expect(tenants[0]!.workers.map((w) => w.workerId)).toEqual(['w1', 'w2'])
    expect(tenants[0]!.workers[0]!.routes).toEqual([{ hostname: 'hello.example.com' }])
    expect(tenants[0]!.workers[1]!.bindings).toHaveLength(1)
  })

  it('publishes SERVICE props as an object through the final wire-shape backstop', () => {
    const built = build([
      view({
        bindings: [
          {
            name: 'TARGET',
            type: 'SERVICE',
            resourceId: 'w2',
            entrypoint: 'Named',
            props: '{"region":"test","nested":{"flag":true}}',
            permissionRead: true,
            permissionWrite: true,
          },
        ],
      }),
      view({ workerId: 'w2', name: 'callee', hostnames: [] }),
    ])
    expect(built.excluded).toEqual([])
    const wire = JSON.parse(JSON.stringify(built.payload))
    expect(wire.tenants[0].workers[0].bindings[0]).toEqual({
      type: 'service',
      name: 'TARGET',
      workerId: 'w2',
      entrypoint: 'Named',
      props: { region: 'test', nested: { flag: true } },
    })
  })

  it('emits D1 queryInsights only when the control-plane row opted in', () => {
    const databaseId = 'a'.repeat(26)
    const base = {
      name: 'DB',
      type: 'D1' as const,
      resourceId: databaseId,
      permissionRead: true,
      permissionWrite: true,
    }
    const opted = build([view({ bindings: [{ ...base, queryInsights: true }] })])
    const binding = opted.payload.tenants[0]!.workers[0]!.bindings[0] as Record<string, unknown>
    expect(binding).toMatchObject({ type: 'd1', databaseId, queryInsights: true })
    const plain = build([view({ bindings: [base] })])
    const plainBinding = plain.payload.tenants[0]!.workers[0]!.bindings[0] as Record<
      string,
      unknown
    >
    expect('queryInsights' in plainBinding).toBe(false)
  })

  it('is byte-stable for the same input (the signer canonicalizes it once)', () => {
    const a = build([view()])
    const b = build([view()])
    expect(JSON.stringify(a.payload)).toBe(JSON.stringify(b.payload))
  })

  it('omits placementGeneration at zero and emits a positive safe generation', () => {
    const built = build([
      view(),
      view({ workerId: 'w-zero', name: 'zero', hostnames: [], placementGeneration: 0 }),
      view({
        workerId: 'w-moved',
        name: 'moved',
        hostnames: [],
        placementGeneration: Number.MAX_SAFE_INTEGER,
      }),
    ])
    expect(built.excluded).toEqual([])
    const workers = new Map(built.payload.tenants[0]!.workers.map((w) => [w.workerId, w]))
    expect('placementGeneration' in workers.get('w1')!).toBe(false)
    expect('placementGeneration' in workers.get('w-zero')!).toBe(false)
    expect(workers.get('w-moved')!.placementGeneration).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('excludes a worker whose placementGeneration is outside the wire range', () => {
    for (const placementGeneration of [
      -1,
      1.5,
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1,
      Number.POSITIVE_INFINITY,
    ]) {
      const built = build([
        view({ placementGeneration }),
        view({ workerId: 'w-ok', name: 'ok', hostnames: [] }),
      ])
      expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual(['w-ok'])
      expect(built.excluded).toEqual([
        expect.objectContaining({
          workerId: 'w1',
          reason: expect.stringContaining('placementGeneration'),
        }),
      ])
    }
  })

  it('excludes a poisoned row instead of failing the whole cell', () => {
    const built = build([
      view(),
      view({
        workerId: 'bad',
        quotas: { cpuMs: 0, memoryMb: 128, subrequests: 1, outboundConnections: 1 },
      }),
    ])
    expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual(['w1'])
    expect(built.excluded).toEqual([
      { workerId: 'bad', reason: expect.stringContaining('quotas.cpuMs') },
    ])
  })

  it('rejects a deletion set above the protocol bound', () => {
    const deletions = Array.from({ length: OF_DO_TOMBSTONE_MAX + 1 }, (_, i) => ({
      tenantId: 't1',
      workerId: `w${i}`,
      classKey: null,
      revision: i + 1,
    }))
    expect(() => build([view()], deletions)).toThrow(/deletions/)
  })

  it('emits tombstones only for workers present in the deletion set', () => {
    const built = build(
      [view()],
      [{ tenantId: 't1', workerId: 'w1', classKey: 'c'.repeat(64), revision: 9 }]
    )
    expect(built.payload.deletions).toEqual([
      { tenantId: 't1', workerId: 'w1', classKey: 'c'.repeat(64), revision: 9 },
    ])
  })
  it('emits trafficSplit only for split workers and validates the weight set', () => {
    const digestA = 'a'.repeat(64)
    const digestB = 'b'.repeat(64)
    const splitWorker = view({
      trafficSplit: [
        { versionId: 'v1', artifactDigest: digestA, percentage: 95 },
        { versionId: 'v-canary', artifactDigest: digestB, percentage: 5 },
      ],
    })
    const built = build([splitWorker, view({ workerId: 'w2', name: 'unsplit', hostnames: [] })])
    expect(built.excluded).toEqual([])
    const workers = built.payload.tenants[0]!.workers
    expect(workers[0]!.trafficSplit).toEqual([
      { versionId: 'v1', artifactDigest: digestA, percentage: 95 },
      { versionId: 'v-canary', artifactDigest: digestB, percentage: 5 },
    ])
    // Unsplit workers carry no key at all — old cells deny unknown fields,
    // so even an empty array would make every snapshot unverifiable.
    expect('trafficSplit' in workers[1]!).toBe(false)

    // Weight corruption excludes exactly the poisoned worker; siblings keep
    // serving (T9/M5 isolation).
    for (const poison of [
      // sum != 100
      [
        { versionId: 'v1', artifactDigest: digestA, percentage: 90 },
        { versionId: 'v-canary', artifactDigest: digestB, percentage: 5 },
      ],
      // the primary pointer is not a member
      [
        { versionId: 'v-other', artifactDigest: digestA, percentage: 100 - 1 },
        { versionId: 'v-x', artifactDigest: digestB, percentage: 1 },
      ].map((entry) => ({ ...entry })),
      // duplicate version
      [
        { versionId: 'v1', artifactDigest: digestA, percentage: 50 },
        { versionId: 'v1', artifactDigest: digestA, percentage: 50 },
      ],
      // digest of the primary member does not match activeVersion
      [
        { versionId: 'v1', artifactDigest: digestB, percentage: 50 },
        { versionId: 'v-canary', artifactDigest: digestB, percentage: 50 },
      ],
      // a single member is not a split
      [{ versionId: 'v1', artifactDigest: digestA, percentage: 100 }],
      // non-integer weight
      [
        { versionId: 'v1', artifactDigest: digestA, percentage: 99.5 },
        { versionId: 'v-canary', artifactDigest: digestB, percentage: 0.5 },
      ],
    ]) {
      const rejected = build([
        view({ trafficSplit: poison }),
        view({ workerId: 'w2', name: 'ok', hostnames: [] }),
      ])
      expect(rejected.excluded.map((e) => e.workerId)).toEqual(['w1'])
      expect(
        rejected.payload.tenants[0]!.workers.map((w) => w.workerId),
        `split ${JSON.stringify(poison)} must exclude the worker`
      ).toEqual(['w2'])
    }
  })
})

describe('compute.desired validation and eviction', () => {
  const buildWith = (
    workers: OfCellWorkerView[],
    opts: { deletions?: unknown[]; capacity?: { memoryBudgetMb?: number } } = {}
  ) =>
    buildComputeDesiredPayload({
      cellId: 'c1',
      revision: 1,
      workers,
      deletions: (opts.deletions ?? []) as never,
      ...(opts.capacity ? { capacity: opts.capacity } : {}),
    })

  it('excludes a worker with an invalid name instead of failing the cell', () => {
    const built = buildWith([view(), view({ workerId: 'w2', name: 'Bad Name' })])
    expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual(['w1'])
    expect(built.excluded).toEqual([
      expect.objectContaining({ workerId: 'w2', reason: expect.stringContaining('name') }),
    ])
  })

  it('bounds bindings per worker', () => {
    const bindings = Array.from({ length: 65 }, (_, i) => ({
      name: `B${i}`,
      type: 'VAR' as const,
      resourceId: 'v',
      permissionRead: true,
      permissionWrite: false,
    }))
    const built = buildWith([view({ bindings: bindings as never })])
    expect(built.excluded[0]?.reason).toContain('bindings')
  })

  it('bounds the final wire binding count including versionMetadata and JSON vars', () => {
    const stored = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        name: `B${i}`,
        type: 'VAR' as const,
        resourceId: 'v',
        permissionRead: true,
        permissionWrite: false,
      }))
    // Stored bindings at the cap plus any synthesized binding push the
    // wire list over OF_MAX_BINDINGS_PER_WORKER (64): the offending
    // worker is excluded, a healthy worker on the same tenant still
    // serves, and no over-limit list is signed.
    for (const overLimit of [
      view({ bindings: stored(64) as never, versionMetadata: 'META' }),
      view({ bindings: stored(64) as never, jsonVars: { EXTRA: 1 } }),
      view({ bindings: stored(64) as never, versionMetadata: 'META', jsonVars: { EXTRA: 1 } }),
      view({ bindings: stored(63) as never, versionMetadata: 'META', jsonVars: { EXTRA: 1 } }),
    ]) {
      const built = buildWith([overLimit, view({ workerId: 'w2', name: 'other', hostnames: [] })])
      expect(built.excluded).toEqual([
        expect.objectContaining({
          workerId: 'w1',
          reason: expect.stringContaining('bindings capacity'),
        }),
      ])
      expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual(['w2'])
    }
    // Exactly 64 wire bindings still publish.
    for (const atLimit of [
      view({ bindings: stored(64) as never }),
      view({ bindings: stored(63) as never, versionMetadata: 'META' }),
      view({ bindings: stored(63) as never, jsonVars: { EXTRA: 1 } }),
      view({ bindings: stored(62) as never, versionMetadata: 'META', jsonVars: { EXTRA: 1 } }),
    ]) {
      const built = buildWith([atLimit])
      expect(built.excluded).toEqual([])
      expect(built.payload.tenants[0]!.workers[0]!.bindings).toHaveLength(64)
    }
  })

  it('evicts tenants over the cell memory budget (stable one kept)', () => {
    // A tenant's committed memory is capped at 512 MB, so the budget fits the
    // first tenant exactly and must evict the second.
    const built = buildWith(
      [
        view({ workerId: 'a1', teamId: 't1', quotas: { ...view().quotas, memoryMb: 3584 } }),
        view({ workerId: 'b1', teamId: 't2', quotas: { ...view().quotas, memoryMb: 3584 } }),
      ],
      { capacity: { memoryBudgetMb: 512 } }
    )
    expect(built.payload.tenants.map((t) => t.tenantId)).toEqual(['t1'])
    expect(built.excluded).toEqual([
      expect.objectContaining({ workerId: 'b1', reason: expect.stringContaining('memory budget') }),
    ])
  })

  it('deduplicates identical tombstones', () => {
    const deletion = { tenantId: 't1', workerId: 'w1', classKey: null, revision: 2 }
    const built = buildWith([view()], { deletions: [deletion, deletion] })
    expect(built.payload.deletions).toHaveLength(1)
  })
})

describe('tail consumer fixpoint exclusion', () => {
  const tailWorker = (workerId: string, over: Partial<OfCellWorkerView> = {}) =>
    view({ workerId, name: workerId, hostnames: [], ...over })

  it('excludes a worker whose tail consumer never materialized', () => {
    const built = build([
      tailWorker('producer', { tailConsumers: ['consumer'] as never }),
      tailWorker('consumer', {
        quotas: { cpuMs: 0, memoryMb: 128, subrequests: 1, outboundConnections: 1 },
      }),
    ])
    expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual([])
    const reasons = built.excluded.map((e) => `${e.workerId}: ${e.reason}`)
    expect(reasons.some((r) => r.startsWith('consumer:'))).toBe(true)
    expect(built.excluded).toContainEqual({
      workerId: 'producer',
      reason: expect.stringContaining('tail consumer target is not serving'),
    })
  })

  it('excludes a worker whose streaming tail consumer is dropped in the fixpoint', () => {
    const built = build([
      tailWorker('producer', { streamingTailConsumers: ['consumer'] as never }),
      tailWorker('consumer', {
        bindings: [
          {
            name: 'SVC',
            type: 'SERVICE',
            resourceId: 'gone',
            permissionRead: true,
            permissionWrite: false,
          },
        ] as never,
      }),
    ])
    expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual([])
    expect(built.excluded).toContainEqual({
      workerId: 'consumer',
      reason: expect.stringContaining('service binding target is not serving'),
    })
    expect(built.excluded).toContainEqual({
      workerId: 'producer',
      reason: expect.stringContaining('tail consumer target is not serving'),
    })
  })

  it('keeps a legal self-tail and a serving consumer pair', () => {
    const built = build([
      tailWorker('producer', {
        tailConsumers: ['producer', 'consumer'] as never,
        streamingTailConsumers: ['consumer'] as never,
      }),
      tailWorker('consumer'),
    ])
    expect(built.excluded).toEqual([])
    expect(built.payload.tenants[0]!.workers.map((w) => w.workerId).sort()).toEqual([
      'consumer',
      'producer',
    ])
  })

  it('cascades through a tail chain one deterministic drop per pass', () => {
    const built = build([
      tailWorker('w-producer', { tailConsumers: ['w-mid'] as never }),
      tailWorker('w-mid', { tailConsumers: ['w-leaf'] as never }),
      tailWorker('w-leaf', {
        bindings: [
          {
            name: 'SVC',
            type: 'SERVICE',
            resourceId: 'gone',
            permissionRead: true,
            permissionWrite: false,
          },
        ] as never,
      }),
    ])
    expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual([])
    expect(built.excluded).toHaveLength(3)
    expect(built.excluded.map((e) => e.workerId)).toEqual(['w-leaf', 'w-mid', 'w-producer'])
  })
})

describe('service cycle fixpoint exclusion', () => {
  const serviceBinding = (resourceId: string) => ({
    name: 'SVC',
    type: 'SERVICE' as const,
    resourceId,
    permissionRead: true,
    permissionWrite: false,
  })

  it('drops cycle members in reverse list order, then orphaned referrers', () => {
    const built = build([
      view({
        workerId: 'aaa',
        name: 'aaa',
        hostnames: [],
        bindings: [serviceBinding('bbb')] as never,
      }),
      view({
        workerId: 'bbb',
        name: 'bbb',
        hostnames: [],
        bindings: [serviceBinding('aaa')] as never,
      }),
      view({
        workerId: 'ccc',
        name: 'ccc',
        hostnames: [],
        bindings: [serviceBinding('aaa')] as never,
      }),
      view({ workerId: 'ddd', name: 'ddd', hostnames: [] }),
    ])

    expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual(['ddd'])
    expect(built.excluded).toEqual([
      { workerId: 'bbb', reason: 'service bindings form a cycle' },
      { workerId: 'aaa', reason: 'service bindings form a cycle' },
      {
        workerId: 'ccc',
        reason: expect.stringContaining('service binding target is not serving'),
      },
    ])
  })
})

describe('durable-object fixpoint resolution', () => {
  const className = 'Counter'
  const declarerClasses = [{ className, uniqueKey: 'a'.repeat(64), enableSql: true }]
  const doBinding = (target: string, name = 'DO') => ({
    name,
    type: 'DO' as const,
    resourceId: `${target}:${className}`,
    permissionRead: true,
    permissionWrite: false,
  })

  it('resolves declaring workers without rescanning the worker list', () => {
    const target = 'zz-declarer'
    const referrers = Array.from({ length: 32 }, (_, i) =>
      view({
        workerId: `ref-${String(i).padStart(2, '0')}`,
        name: `ref-${String(i).padStart(2, '0')}`,
        hostnames: [],
        bindings: [doBinding(target)],
      })
    )
    const workers = [
      ...referrers,
      view({
        workerId: target,
        name: target,
        hostnames: [],
        durableObjectClasses: declarerClasses,
      }),
    ]

    const findSpy = vi.spyOn(Array.prototype, 'find')
    let built!: ReturnType<typeof build>
    let findCalls: number
    try {
      built = build(workers)
    } finally {
      findCalls = findSpy.mock.calls.length
      findSpy.mockRestore()
    }

    expect(built.excluded).toEqual([])
    expect(built.payload.tenants[0]!.workers).toHaveLength(workers.length)
    expect(findCalls).toBe(0)
  })

  it('keeps self-bindings serving and rejects missing classes or targets', () => {
    const built = build([
      view({
        workerId: 'aa-self',
        name: 'aa-self',
        hostnames: [],
        bindings: [doBinding('aa-self')],
        durableObjectClasses: declarerClasses,
      }),
      view({
        workerId: 'missing-class-ref',
        name: 'missing-class-ref',
        hostnames: [],
        bindings: [doBinding('zz-empty-declarer')],
      }),
      view({
        workerId: 'missing-target-ref',
        name: 'missing-target-ref',
        hostnames: [],
        bindings: [doBinding('zz-absent')],
      }),
      view({ workerId: 'zz-empty-declarer', name: 'zz-empty-declarer', hostnames: [] }),
    ])

    expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual([
      'aa-self',
      'zz-empty-declarer',
    ])
    expect(built.excluded).toEqual([
      {
        workerId: 'missing-class-ref',
        reason: expect.stringContaining('service binding target is not serving'),
      },
      {
        workerId: 'missing-target-ref',
        reason: expect.stringContaining('service binding target is not serving'),
      },
    ])
  })

  it('cascades durable-object exclusions through dependents in worker order', () => {
    const built = build([
      view({
        workerId: 'a-declarer',
        name: 'a-declarer',
        hostnames: [],
        durableObjectClasses: declarerClasses,
        bindings: [
          {
            name: 'SVC',
            type: 'SERVICE',
            resourceId: 'gone',
            permissionRead: true,
            permissionWrite: false,
          },
        ] as never,
      }),
      view({
        workerId: 'b-ref',
        name: 'b-ref',
        hostnames: [],
        durableObjectClasses: declarerClasses,
        bindings: [doBinding('a-declarer')],
      }),
      view({
        workerId: 'c-ref',
        name: 'c-ref',
        hostnames: [],
        bindings: [doBinding('b-ref')],
      }),
    ])

    expect(built.payload.tenants[0]!.workers).toEqual([])
    expect(built.excluded.map((e) => e.workerId)).toEqual(['a-declarer', 'b-ref', 'c-ref'])
    for (const entry of built.excluded) {
      expect(entry.reason).toContain('service binding target is not serving')
    }
  })

  it('does not rescan the worker list per drop for many durable-object referrers (#1367)', () => {
    // #1367: with the per-drop fixpoint scans every remaining worker on
    // every pass, so 255 referrers with several DO bindings each multiply
    // the scan cost by the drop count. The indexed worklist resolution
    // never rescans the worker list to find the next drop.
    const target = 'zz-empty-declarer'
    const referrers = Array.from({ length: 255 }, (_, i) =>
      view({
        workerId: `ref-${String(i).padStart(3, '0')}`,
        name: `ref-${String(i).padStart(3, '0')}`,
        hostnames: [],
        bindings: Array.from({ length: 8 }, (_, j) => doBinding(target, `DO${j}`)),
      })
    )
    const workers = [...referrers, view({ workerId: target, name: target, hostnames: [] })]

    const findIndexSpy = vi.spyOn(Array.prototype, 'findIndex')
    let built!: ReturnType<typeof build>
    let findIndexCalls: number
    try {
      built = build(workers)
    } finally {
      findIndexCalls = findIndexSpy.mock.calls.length
      findIndexSpy.mockRestore()
    }

    expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual([target])
    expect(built.excluded).toHaveLength(255)
    for (const entry of built.excluded) {
      expect(entry.reason).toContain('service binding target is not serving')
    }
    expect(findIndexCalls).toBe(0)
  })
})

describe('cross-worker workflow uniqueness fixpoint', () => {
  const wf = (name: string, target: string | undefined, binding: string) => ({
    name,
    binding,
    className: 'WfClass',
    uniqueKey: 'a'.repeat(64),
    ...(target ? { serviceWorkerId: target } : {}),
  })
  const worker = (workerId: string, teamId: string, workflows: unknown[]) =>
    view({ workerId, teamId, name: workerId, hostnames: [], workflows: workflows as never })

  it('the defining worker’s own declaration wins over same-name referrers', () => {
    const built = build([
      worker('def', 't1', [wf('shared', undefined, 'WF0')]),
      worker('ref', 't1', [wf('shared', 'def', 'WF0')]),
    ])
    const ids = built.payload.tenants[0]!.workers.map((w) => w.workerId)
    expect(ids).toEqual(['def'])
    expect(built.excluded).toEqual([
      { workerId: 'ref', reason: expect.stringContaining('collides') },
    ])
  })

  it('the lowest workerId wins among non-defining declarants', () => {
    const built = build([
      worker('def', 't1', []),
      worker('bbb', 't1', [wf('shared', 'def', 'WF0')]),
      worker('aaa', 't1', [wf('shared', 'def', 'WF0')]),
    ])
    const ids = built.payload.tenants[0]!.workers.map((w) => w.workerId).sort()
    expect(ids).toEqual(['aaa', 'def'])
    expect(built.excluded).toEqual([
      { workerId: 'bbb', reason: expect.stringContaining('collides') },
    ])
  })

  it('distinct workflow names and distinct targets never collide', () => {
    const built = build([
      worker('def', 't1', []),
      worker('w-a', 't1', [wf('shared', 'def', 'WF0')]),
      worker('w-b', 't1', [wf('other', 'def', 'WF0')]),
      worker('w-c', 't1', [wf('shared', 'w-a', 'WF0')]),
    ])
    expect(built.excluded).toEqual([])
    expect(built.payload.tenants[0]!.workers).toHaveLength(4)
  })

  it('promotes the next declarant when the winner is excluded for another reason', () => {
    // 'aaa' wins the (defining worker, name) uniqueness tie-break, but it
    // is excluded for an unrelated bad service binding. The sequential
    // fixpoint drops 'aaa' first, so 'bbb' becomes the winner and keeps
    // serving instead of being dropped as a collision loser in the same
    // pass.
    const built = build([
      view({
        workerId: 'aaa',
        name: 'aaa',
        hostnames: [],
        workflows: [wf('shared', 'mmm-def', 'WF0')] as never,
        bindings: [
          {
            name: 'SVC',
            type: 'SERVICE',
            resourceId: 'gone',
            permissionRead: true,
            permissionWrite: false,
          },
        ] as never,
      }),
      worker('bbb', 't1', [wf('shared', 'mmm-def', 'WF0')]),
      worker('mmm-def', 't1', []),
    ])
    const ids = built.payload.tenants[0]!.workers.map((w) => w.workerId).sort()
    expect(ids).toEqual(['bbb', 'mmm-def'])
    expect(built.excluded).toEqual([
      {
        workerId: 'aaa',
        reason: expect.stringContaining('service binding target is not serving'),
      },
    ])
  })

  it('a non-serving defining worker poisons the referrer, not itself', () => {
    const built = build([
      worker('def', 't1', []),
      worker('ref', 't1', [wf('shared', 'gone', 'WF0')]),
    ])
    expect(built.excluded).toEqual([
      { workerId: 'ref', reason: expect.stringContaining('not serving') },
    ])
  })

  it('bounded: 256 workers x 32 workflows cascading collisions stay linear per pass', () => {
    // #997: before the indexed winner map every fixpoint pass rescanned the
    // whole tenant for every workflow (about 67M inner iterations for this
    // input even when nothing was dropped), and each of the 255 losing
    // workers drops in its own pass — the scan cost multiplied by the pass
    // count. Completing this test at all is the bound: the winner map makes
    // every pass linear in the tenant's workflow count.
    const workers = [
      worker('def', 't1', []),
      ...Array.from({ length: 255 }, (_, i) => {
        const id = `w${String(i).padStart(3, '0')}`
        return worker(id, 't1', [
          wf('shared', 'def', 'WF0'),
          ...Array.from({ length: 31 }, (_, j) => wf(`uniq${i}x${j}`, 'def', `WF${j + 1}`)),
        ])
      }),
    ]
    const built = build(workers)
    const survivors = built.payload.tenants[0]!.workers.map((w) => w.workerId).sort()
    expect(survivors).toEqual(['def', 'w000'])
    expect(built.excluded).toHaveLength(254)
    expect(built.excluded[0]!.reason).toContain('collides')
  })
})

describe('workflow queue admission wire emission', () => {
  const workflow = (over: Record<string, unknown> = {}) => ({
    name: 'order-flow',
    binding: 'ORDER_FLOW',
    className: 'OrderFlow',
    uniqueKey: 'b'.repeat(64),
    ...over,
  })

  it('omits admission fields when absent so legacy declarations stay byte-identical', () => {
    const built = build([view({ workflows: [workflow()] as never })])
    const emitted = built.payload.tenants[0]!.workers[0]!.workflows![0]!
    expect(emitted).toEqual({
      name: 'order-flow',
      binding: 'ORDER_FLOW',
      className: 'OrderFlow',
      uniqueKey: 'b'.repeat(64),
    })
    expect(emitted).not.toHaveProperty('admissionMode')
    expect(emitted).not.toHaveProperty('queueDepthLimit')
  })

  it('emits admissionMode and queueDepthLimit with runtime bounds', () => {
    const built = build([
      view({
        workflows: [
          workflow({ admissionMode: 'queue', queueDepthLimit: 100_000, limitsSteps: 50 }),
        ] as never,
      }),
    ])
    expect(built.excluded).toEqual([])
    expect(built.payload.tenants[0]!.workers[0]!.workflows![0]).toEqual({
      name: 'order-flow',
      binding: 'ORDER_FLOW',
      className: 'OrderFlow',
      uniqueKey: 'b'.repeat(64),
      limitsSteps: 50,
      admissionMode: 'queue',
      queueDepthLimit: 100_000,
    })
  })

  it('rejects invalid admission values by excluding the poisoned worker', () => {
    for (const bad of [
      { admissionMode: 'sometimes' },
      { admissionMode: 1 },
      { queueDepthLimit: 0 },
      { queueDepthLimit: 100_001 },
      { queueDepthLimit: 1.5 },
    ]) {
      const built = build([view({ workflows: [workflow(bad)] as never })])
      expect(built.excluded, JSON.stringify(bad)).toEqual([
        expect.objectContaining({ workerId: 'w1' }),
      ])
    }
  })
})

describe('containers wire emission', () => {
  const key = 'a'.repeat(64)
  const image = `registry.example.com/of/app@sha256:${'c'.repeat(64)}`
  const containerView = (over: Partial<OfCellWorkerView> = {}) =>
    view({
      durableObjectClasses: [{ className: 'Counter', uniqueKey: key, enableSql: true }],
      containers: [{ className: 'Counter', schedulingPolicy: 'default', imageName: image }],
      ...over,
    })

  it('emits typed digest-pinned containers only for SQLite DO classes', () => {
    const built = build([containerView()])
    expect(built.excluded).toEqual([])
    expect(built.payload.tenants[0]!.workers[0]!.containers).toEqual([
      { className: 'Counter', schedulingPolicy: 'default', imageName: image },
    ])
  })

  it('emits bounded default-policy maxInstances and rejects invalid or durable-object values', () => {
    const built = build([
      containerView({
        containers: [
          { className: 'Counter', schedulingPolicy: 'default', imageName: image, maxInstances: 7 },
        ],
      }),
    ])
    expect(built.excluded).toEqual([])
    expect(built.payload.tenants[0]!.workers[0]!.containers).toEqual([
      { className: 'Counter', schedulingPolicy: 'default', imageName: image, maxInstances: 7 },
    ])

    for (const containers of [
      [{ className: 'Counter', schedulingPolicy: 'default', imageName: image, maxInstances: -1 }],
      [{ className: 'Counter', schedulingPolicy: 'default', imageName: image, maxInstances: 1025 }],
      [{ className: 'Counter', schedulingPolicy: 'default', imageName: image, maxInstances: 1.5 }],
      [{ className: 'Counter', schedulingPolicy: 'durable_object', maxInstances: 1 }],
    ] as const) {
      const rejected = build([containerView({ containers: containers as never })])
      expect(rejected.payload.tenants[0]!.workers).toEqual([])
      expect(rejected.excluded).toHaveLength(1)
    }
  })

  it('omits the field when empty and rejects mutable or undeclared linkage', () => {
    expect(JSON.stringify(build([view()]).payload)).not.toContain('containers')
    for (const containers of [
      [{ className: 'Ghost', schedulingPolicy: 'default', imageName: image }],
      [
        {
          className: 'Counter',
          schedulingPolicy: 'default',
          imageName: 'registry.example.com/of/app:latest',
        },
      ],
      [
        {
          className: 'Counter',
          schedulingPolicy: 'default',
          // Rust validates the 512-byte cap in bytes; UTF-16 length alone
          // must not let an oversized non-ASCII reference through.
          imageName: `${'镜'.repeat(170)}@sha256:${'c'.repeat(64)}`,
        },
      ],
    ] as const) {
      const built = build([containerView({ containers: containers as never })])
      expect(built.payload.tenants[0]!.workers).toEqual([])
      expect(built.excluded).toHaveLength(1)
    }
  })

  it('canonicalizes named images and rejects duplicate names', () => {
    const namedImages = [
      { name: 'z', image },
      { name: 'a', image },
    ]
    const built = build([
      containerView({
        containers: [{ className: 'Counter', schedulingPolicy: 'durable_object', namedImages }],
      }),
    ])
    expect(built.excluded).toEqual([])
    expect(
      (
        built.payload.tenants[0]!.workers[0]!.containers as readonly {
          namedImages: readonly { name: string }[]
        }[]
      )[0]!.namedImages.map((x) => x.name)
    ).toEqual(['a', 'z'])

    const dup = build([
      containerView({
        containers: [
          {
            className: 'Counter',
            schedulingPolicy: 'durable_object',
            namedImages: [
              { name: 'a', image },
              { name: 'a', image },
            ],
          },
        ],
      }),
    ])
    expect(dup.excluded).toHaveLength(1)

    const oversizedUtf8Name = build([
      containerView({
        containers: [
          {
            className: 'Counter',
            schedulingPolicy: 'durable_object',
            namedImages: [{ name: '镜'.repeat(43), image }],
          },
        ],
      }),
    ])
    expect(oversizedUtf8Name.excluded).toHaveLength(1)
  })
  it('emits and validates signed registry credential provenance narrowly', () => {
    const built = build([
      containerView({
        containers: [
          {
            className: 'Counter',
            schedulingPolicy: 'default',
            imageName: image,
            imageCredentialRef: 'platform-runtime-images',
          },
        ],
      }),
    ])
    expect(built.excluded).toEqual([])
    expect(built.payload.tenants[0]!.workers[0]!.containers).toEqual([
      {
        className: 'Counter',
        schedulingPolicy: 'default',
        imageName: image,
        imageCredentialRef: 'platform-runtime-images',
      },
    ])

    const named = build([
      containerView({
        containers: [
          {
            className: 'Counter',
            schedulingPolicy: 'durable_object',
            namedImages: [{ name: 'img', image, credentialRef: 'platform-runtime-images' }],
          },
        ],
      }),
    ])
    expect(named.excluded).toEqual([])
    expect(named.payload.tenants[0]!.workers[0]!.containers).toEqual([
      {
        className: 'Counter',
        schedulingPolicy: 'durable_object',
        namedImages: [{ name: 'img', image, credentialRef: 'platform-runtime-images' }],
      },
    ])

    for (const containers of [
      [
        {
          className: 'Counter',
          schedulingPolicy: 'default',
          imageName: image,
          imageCredentialRef: 'bad ref',
        },
      ],
      [
        {
          className: 'Counter',
          schedulingPolicy: 'durable_object',
          imageCredentialRef: 'platform-runtime-images',
        },
      ],
      [
        {
          className: 'Counter',
          schedulingPolicy: 'durable_object',
          namedImages: [{ name: 'img', image, credentialRef: 'bad ref' }],
        },
      ],
    ] as const) {
      const rejected = build([containerView({ containers: containers as never })])
      expect(rejected.payload.tenants[0]!.workers).toEqual([])
      expect(rejected.excluded).toHaveLength(1)
    }
  })

  it('releases the queue-consumer claim when a later validation step excludes the worker', () => {
    const queueId = 'q'.repeat(26).replace(/q/g, 'a')
    const consumer = {
      queueId,
      queueName: 'jobs',
      deadLetterQueueId: null,
      maxBatchSize: null,
      maxBatchTimeoutMs: null,
      maxRetries: null,
      retryDelaySeconds: null,
      maxConcurrency: null,
    }
    // The earlier-sorting worker claims the queue mid-validation but then
    // throws on an invalid tail consumer; the legitimate consumer of the
    // same queue must still serve — the claim must die with the exclusion.
    const poisoned = view({
      workerId: 'aa-poisoned',
      name: 'aa-poisoned',
      queueConsumers: [consumer],
      tailConsumers: ['no-such-worker'],
      hostnames: [],
    })
    const legitimate = view({
      workerId: 'zz-legit',
      name: 'zz-legit',
      queueConsumers: [consumer],
      hostnames: [],
    })
    const built = build([poisoned, legitimate])
    expect(built.excluded.map((e) => e.workerId)).toEqual(['aa-poisoned'])
    const tenant = built.payload.tenants.find((t) => t.tenantId === 't1')
    const serving = tenant?.workers.map((w) => w.workerId) ?? []
    expect(serving).toEqual(['zz-legit'])
    expect(tenant?.workers[0]?.queueConsumers).toHaveLength(1)
  })
})
