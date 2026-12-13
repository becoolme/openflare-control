import { describe, expect, it } from 'vitest'
import {
  buildComputeDesiredPayload,
  MAX_WORKFLOWS_PER_WORKER,
  OF_DO_TOMBSTONE_MAX,
  type OfCellWorkerView,
  type OfWorkflowView,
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

  it('evicts tenants over the cell memory budget (stable one kept)', () => {
    // A tenant's committed memory is capped at 512 MB, so the budget fits the
    // first tenant exactly and must evict the second.
    const built = buildWith(
      [
        view({ workerId: 'a1', teamId: 't1', quotas: { ...view().quotas, memoryMb: 4096 } }),
        view({ workerId: 'b1', teamId: 't2', quotas: { ...view().quotas, memoryMb: 4096 } }),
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
})

describe('workflow fixpoint uniqueness', () => {
  const wf = (name: string, serviceWorkerId?: string): OfWorkflowView => ({
    name,
    binding: `WF_${name.toUpperCase()}`,
    className: `${name}Workflow`,
    uniqueKey: 'd'.repeat(64),
    limitsSteps: null,
    ...(serviceWorkerId !== undefined ? { serviceWorkerId } : {}),
  })

  it("keeps the defining worker's own declaration over cross-worker duplicates", () => {
    const built = build([
      view({ workerId: 't', name: 'target', hostnames: [], workflows: [wf('jobs')] }),
      view({ workerId: 'u', name: 'alias', hostnames: [], workflows: [wf('jobs', 't')] }),
    ])
    expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual(['t'])
    expect(built.excluded).toEqual([{ workerId: 'u', reason: expect.stringContaining('workflow') }])
  })

  it('keeps the lowest workerId when the defining worker does not declare the workflow', () => {
    const built = build([
      view({ workerId: 'a', name: 'a', hostnames: [], workflows: [wf('jobs', 't')] }),
      view({ workerId: 'b', name: 'b', hostnames: [], workflows: [wf('jobs', 't')] }),
      view({ workerId: 't', name: 'target', hostnames: [] }),
    ])
    expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual(['a', 't'])
    expect(built.excluded).toEqual([{ workerId: 'b', reason: expect.stringContaining('workflow') }])
  })

  it('serves distinct workflow names and self-declared names on different workers', () => {
    const built = build([
      view({
        workerId: 'a',
        name: 'a',
        hostnames: [],
        workflows: [wf('alpha', 't'), wf('jobs')],
      }),
      view({ workerId: 'b', name: 'b', hostnames: [], workflows: [wf('beta', 't'), wf('jobs')] }),
      view({ workerId: 't', name: 'target', hostnames: [] }),
    ])
    expect(built.excluded).toEqual([])
    expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual(['a', 'b', 't'])
  })

  it('excludes a cross-worker workflow whose defining worker does not serve', () => {
    const built = build([
      view({ workerId: 'a', name: 'a', hostnames: [], workflows: [wf('jobs', 'ghost')] }),
    ])
    expect(built.payload.tenants[0]!.workers).toEqual([])
    expect(built.excluded).toEqual([{ workerId: 'a', reason: expect.stringContaining('workflow') }])
  })

  it('rebuilds the winner index after a dropped defining worker', () => {
    const built = build([
      view({ workerId: 'a', name: 'a', hostnames: [], workflows: [wf('jobs', 't')] }),
      view({
        workerId: 't',
        name: 'target',
        hostnames: [],
        bindings: [
          {
            name: 'NEXT',
            type: 'SERVICE',
            resourceId: 'ghost',
            permissionRead: true,
            permissionWrite: true,
          },
        ],
      }),
    ])
    expect(built.payload.tenants[0]!.workers).toEqual([])
    expect(built.excluded).toEqual([
      { workerId: 't', reason: expect.stringContaining('service binding') },
      { workerId: 'a', reason: expect.stringContaining('workflow') },
    ])
  })

  it('resolves a max-size tenant of colliding workflows without rescanning every worker', () => {
    const count = 256
    const list: OfCellWorkerView[] = []
    for (let i = 0; i < count; i++) {
      const id = `w${String(i).padStart(3, '0')}`
      const next = i + 1 < count ? `w${String(i + 1).padStart(3, '0')}` : 'ghost'
      list.push(
        view({
          workerId: id,
          name: id,
          hostnames: [],
          bindings: [
            {
              name: 'NEXT',
              type: 'SERVICE',
              resourceId: next,
              permissionRead: true,
              permissionWrite: true,
            },
          ],
          workflows: Array.from({ length: MAX_WORKFLOWS_PER_WORKER }, (_, n) => wf(`wf${n}`)),
        })
      )
    }
    const built = build(list)
    expect(built.payload.tenants[0]!.workers).toEqual([])
    expect(built.excluded).toHaveLength(count)
    expect(built.excluded.every((e) => e.reason.includes('service binding'))).toBe(true)
  })
})
