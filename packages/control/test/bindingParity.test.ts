import { describe, expect, it } from 'vitest'
import {
  buildComputeDesiredPayload,
  flagshipConfigIsValid,
  requiredCapabilities,
  serializeBinding,
  validateFlagshipConfig,
  type OfBindingRecord,
  type OfCellWorkerView,
} from '../src/index.js'

const binding = (over: Partial<OfBindingRecord> & { type: OfBindingRecord['type'] }) =>
  serializeBinding(
    {
      name: 'B',
      resourceId: 'r1',
      permissionRead: true,
      permissionWrite: false,
      ...over,
    } as OfBindingRecord,
    'self',
    null,
    []
  )

const worker = (over: Partial<OfCellWorkerView> = {}): OfCellWorkerView => ({
  workerId: 'w-1',
  teamId: 'team-1',
  name: 'api',
  versionId: 'v-1',
  artifactDigest: 'a'.repeat(64),
  compatibilityDate: '2026-11-01',
  compatibilityFlags: [],
  bindings: [],
  hostnames: [],
  crons: [],
  quotas: { cpuMs: 50, memoryMb: 128, subrequests: 100, outboundConnections: 16 },
  ...over,
})

const build = (w: OfCellWorkerView, extra: Record<string, unknown> = {}) =>
  buildComputeDesiredPayload({ cellId: 'cell-01', revision: 7, workers: [w], ...extra })

describe('new binding kinds (control-plane parity)', () => {
  it('pure-capability kinds carry the name only and validate their sentinel', () => {
    expect(binding({ type: 'WORKER_LOADER', resourceId: 'loader' })).toEqual({
      type: 'workerLoader',
      name: 'B',
    })
    expect(binding({ type: 'UNSAFE_EVAL', resourceId: 'unsafe-eval' })).toEqual({
      type: 'unsafeEval',
      name: 'B',
    })
    expect(binding({ type: 'IMAGES' })).toEqual({ type: 'images', name: 'B' })
    expect(binding({ type: 'BROWSER', resourceId: 'browser' })).toEqual({
      type: 'browser',
      name: 'B',
    })
    expect(binding({ type: 'AI', resourceId: 'ai' })).toEqual({
      type: 'ai',
      name: 'B',
      permissions: { read: true, write: false },
    })
    expect(() => binding({ type: 'AI', resourceId: 'nope' })).toThrow(/ai/)
    expect(() => binding({ type: 'BROWSER', resourceId: 'nope' })).toThrow(/browser/)
    expect(() => binding({ type: 'WORKER_LOADER', resourceId: 'nope' })).toThrow(/workerLoader/)
    expect(() => binding({ type: 'UNSAFE_EVAL', resourceId: 'nope' })).toThrow(/unsafeEval/)
  })

  it('K2 / ANALYTICS_ENGINE / FLAGSHIP carry their server-minted identity', () => {
    expect(binding({ type: 'K2', resourceId: 'f'.repeat(32) })).toEqual({
      type: 'k2',
      name: 'B',
      streamId: 'f'.repeat(32),
      permissions: { read: true, write: false },
    })
    expect(() => binding({ type: 'K2', resourceId: 'F'.repeat(32) })).toThrow(/streamId/)
    expect(binding({ type: 'ANALYTICS_ENGINE', resourceId: 'ds_1' })).toEqual({
      type: 'analyticsEngine',
      name: 'B',
      dataset: 'ds_1',
    })
    expect(() => binding({ type: 'ANALYTICS_ENGINE', resourceId: 'bad/name' })).toThrow(/dataset/)
    expect(binding({ type: 'FLAGSHIP', resourceId: 'app-1' })).toEqual({
      type: 'flagship',
      name: 'B',
      appId: 'app-1',
    })
  })

  it('SEND_EMAIL signs the restriction set and rejects both shapes at once', () => {
    expect(binding({ type: 'SEND_EMAIL' })).toEqual({
      type: 'sendEmail',
      name: 'B',
      permissions: { read: true, write: false },
    })
    expect(
      binding({
        type: 'SEND_EMAIL',
        allowedDestinationAddresses: ['a@example.com'],
        allowedSenderAddresses: ['noreply@example.com'],
      })
    ).toMatchObject({
      allowedDestinationAddresses: ['a@example.com'],
      allowedSenderAddresses: ['noreply@example.com'],
    })
    expect(() =>
      binding({
        type: 'SEND_EMAIL',
        destinationAddress: 'a@example.com',
        allowedDestinationAddresses: ['b@example.com'],
      })
    ).toThrow(/destinationAddress/)
  })
})

describe('flagship model', () => {
  const flagConfig = JSON.stringify({
    appId: 'app-1',
    flags: {
      beta: { enabled: true, type: 'boolean', variants: { on: true }, defaultVariant: 'on' },
    },
  })

  it('accepts the documented model and rejects drift', () => {
    expect(flagshipConfigIsValid(flagConfig)).toBe(true)
    expect(flagshipConfigIsValid('{"appId":"app-1"}')).toBe(false)
    expect(flagshipConfigIsValid('not json')).toBe(false)
    expect(() =>
      validateFlagshipConfig('app-1', {
        flags: {
          x: { enabled: true, type: 'boolean', variants: { on: true }, defaultVariant: 'off' },
        },
      })
    ).toThrow(/defaultVariant/)
  })

  it('rejects inherited variant names that are not own variants', () => {
    const inherited = ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']
    for (const name of inherited) {
      // defaultVariant naming no own variant.
      expect(() =>
        validateFlagshipConfig('app-1', {
          flags: {
            x: { enabled: true, type: 'boolean', variants: { on: true }, defaultVariant: name },
          },
        })
      ).toThrow(/defaultVariant/)
      // serve_variation naming no own variant.
      expect(() =>
        validateFlagshipConfig('app-1', {
          flags: {
            x: {
              enabled: true,
              type: 'boolean',
              variants: { on: true },
              defaultVariant: 'on',
              rules: [{ serve_variation: name }],
            },
          },
        })
      ).toThrow(/serveVariation/)
      // Same proof at the compute.desired trust boundary, via a stored
      // (JSON-parsed) config for a dummy tenant app.
      const storedDefault = JSON.stringify({
        appId: 'app-1',
        flags: {
          x: { enabled: true, type: 'boolean', variants: { on: true }, defaultVariant: name },
        },
      })
      expect(flagshipConfigIsValid(storedDefault)).toBe(false)
      const storedServe = JSON.stringify({
        appId: 'app-1',
        flags: {
          x: {
            enabled: true,
            type: 'boolean',
            variants: { on: true },
            defaultVariant: 'on',
            rules: [{ serve_variation: name }],
          },
        },
      })
      expect(flagshipConfigIsValid(storedServe)).toBe(false)
    }
    // Publication is refused for a stored config whose defaultVariant
    // names no own variant, rather than signing it for the cell.
    const inheritedDefault = JSON.stringify({
      appId: 'app-1',
      flags: {
        x: {
          enabled: true,
          type: 'boolean',
          variants: { on: true },
          defaultVariant: 'toString',
        },
      },
    })
    expect(() =>
      build(worker(), {
        flagshipApps: [{ tenantId: 'team-1', appId: 'app-1', config: inheritedDefault }],
      })
    ).toThrow(/flagshipApps/)
  })

  it('still accepts a variant that is explicitly defined under an inherited name', () => {
    // An own variant called `toString` is a real variant: the own-property
    // check must not blanket-reject names that shadow Object.prototype.
    expect(
      validateFlagshipConfig('app-1', {
        flags: {
          x: {
            enabled: true,
            type: 'boolean',
            variants: { on: true, toString: false },
            defaultVariant: 'toString',
            rules: [{ serve_variation: 'toString' }],
          },
        },
      })
    ).toContain('"toString":false')
    const stored = JSON.stringify({
      appId: 'app-1',
      flags: {
        x: {
          enabled: true,
          type: 'boolean',
          variants: { on: true, constructor: false },
          defaultVariant: 'constructor',
        },
      },
    })
    expect(flagshipConfigIsValid(stored)).toBe(true)
  })

  it('rejects inherited prototype members as variant names', () => {
    // `in` walks the prototype chain: a defaultVariant or serve_variation of
    // `toString`/`constructor`/`__proto__` passed validation even though the
    // author never defined such a variant, breaking the mirror invariant the
    // Rust cell relies on. Membership must be an own-property test.
    for (const inherited of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      expect(() =>
        validateFlagshipConfig('app-1', {
          flags: {
            x: {
              enabled: true,
              type: 'boolean',
              variants: { on: true },
              defaultVariant: inherited,
            },
          },
        })
      ).toThrow(/defaultVariant/)

      expect(() =>
        validateFlagshipConfig('app-1', {
          flags: {
            x: {
              enabled: true,
              type: 'boolean',
              variants: { on: true },
              defaultVariant: 'on',
              rules: [{ serve_variation: inherited }],
            },
          },
        })
      ).toThrow(/serveVariation/)
    }

    // A stored config smuggled past the write path must fail the
    // compute.desired trust boundary too.
    const smuggled = JSON.stringify({
      appId: 'app-1',
      flags: {
        x: {
          enabled: true,
          type: 'boolean',
          variants: { on: true },
          defaultVariant: 'toString',
        },
      },
    })
    expect(flagshipConfigIsValid(smuggled)).toBe(false)
  })

  it('still accepts variant names that shadow prototype members when defined', () => {
    // `toString` is a legal variant name when the author genuinely defines
    // it: the own-property test must not over-reject. (`__proto__` needs
    // JSON.parse to exist as an own key rather than the prototype setter.)
    expect(() =>
      validateFlagshipConfig('app-1', {
        flags: {
          x: {
            enabled: true,
            type: 'boolean',
            variants: { on: true, toString: false },
            defaultVariant: 'toString',
            rules: [{ serve_variation: 'toString' }],
          },
        },
      })
    ).not.toThrow()

    const parsed = JSON.parse(
      '{"x":{"enabled":true,"type":"boolean","variants":{"on":true,"__proto__":false},"defaultVariant":"__proto__"}}'
    )
    expect(() => validateFlagshipConfig('app-1', { flags: { x: parsed.x } })).not.toThrow()
  })

  it('a FLAGSHIP binding must name one of the tenant apps; apps ride the tenant', () => {
    const withBinding = (appId: string) =>
      worker({
        bindings: [
          {
            name: 'FLAGS',
            type: 'FLAGSHIP',
            resourceId: appId,
            permissionRead: true,
            permissionWrite: false,
          },
        ],
      })
    const payload = build(withBinding('app-1'), {
      flagshipApps: [{ tenantId: 'team-1', appId: 'app-1', config: flagConfig }],
    }).payload
    expect(payload.tenants[0]!.flagshipApps).toEqual([{ appId: 'app-1', config: flagConfig }])

    // Unknown appId → the worker is excluded, the publication survives.
    const excluded = build(withBinding('app-2'), {
      flagshipApps: [{ tenantId: 'team-1', appId: 'app-1', config: flagConfig }],
    })
    expect(excluded.payload.tenants[0]!.workers).toHaveLength(0)
    expect(excluded.excluded[0]!.reason).toMatch(/flagshipApp/)
  })

  it('a malformed stored config fails the publication', () => {
    expect(() =>
      build(worker(), { flagshipApps: [{ tenantId: 'team-1', appId: 'app-1', config: '{}' }] })
    ).toThrow(/flagshipApps/)
  })
})

describe('version-scoped worker fields', () => {
  it('typed variables and native version metadata have distinct wire shapes', () => {
    const payload = build(
      worker({
        jsonVars: { LIMIT: 5, FLAGS: { a: true } },
        versionMetadata: 'META',
        tag: 'release',
        changedAt: new Date('2026-01-01T00:00:00Z'),
      })
    ).payload
    const bindings = payload.tenants[0]!.workers[0]!.bindings as Record<string, unknown>[]
    expect(bindings).toContainEqual({ type: 'json', name: 'LIMIT', value: '5' })
    expect(bindings).toContainEqual({ type: 'json', name: 'FLAGS', value: '{"a":true}' })
    expect(bindings).toContainEqual({ type: 'versionMetadata', name: 'META' })
    expect(payload.tenants[0]!.workers[0]!.activeVersion).toMatchObject({
      tag: 'release',
      createdAt: '2026-01-01T00:00:00.000Z',
    })
  })

  it('excludes only the worker whose typed variable the runtime parser would refuse', () => {
    const nest = (levels: number): unknown => {
      let value: unknown = 1
      for (let i = 0; i < levels; i++) value = [value]
      return value
    }
    const run = (jsonVars: Record<string, unknown>) =>
      buildComputeDesiredPayload({
        cellId: 'cell-01',
        revision: 7,
        workers: [worker({ jsonVars }), worker({ workerId: 'w-2', name: 'other' })],
      })
    for (const jsonVars of [
      { BAD: ['\ud800'] },
      { BAD: { '\udc00': 1 } },
      { BAD: nest(128) },
      { BAD: ['x'.repeat(16 * 1024)] },
    ]) {
      const built = run(jsonVars)
      expect(built.excluded).toEqual([{ workerId: 'w-1', reason: expect.stringContaining('vars') }])
      expect(built.payload.tenants[0]!.workers.map((w) => w.workerId)).toEqual(['w-2'])
    }
    // Rows stored before the intake depth bound still publish up to the
    // parser's own limit.
    const deep = run({ DEEP: nest(127) })
    expect(deep.excluded).toEqual([])
    expect(deep.payload.tenants[0]!.workers).toHaveLength(2)
  })

  it('checks the UTF-8 wire bound on version metadata tags', () => {
    const allowed = build(worker({ versionMetadata: 'META', tag: '雪'.repeat(42) }))
    expect(allowed.excluded).toHaveLength(0)
    const rejected = build(worker({ versionMetadata: 'META', tag: '雪'.repeat(43) }))
    expect(rejected.excluded[0]?.reason).toContain('activeVersion.tag')
  })

  it('tail consumers must be same-tenant workers and are deduped', () => {
    const ok = build(worker({ tailConsumers: ['w-1'] })).payload.tenants[0]!.workers[0]!
    expect(ok).toMatchObject({ tailConsumers: [{ workerId: 'w-1' }] })

    const bad = build(worker({ tailConsumers: ['someone-else'] }))
    expect(bad.payload.tenants[0]!.workers).toHaveLength(0)
    expect(bad.excluded[0]!.reason).toMatch(/tailConsumers/)
  })

  it('observability is bounds-checked and omitted when absent', () => {
    const plain = build(worker()).payload.tenants[0]!.workers[0]!
    expect(plain).not.toHaveProperty('observability')

    const on = build(
      worker({
        observability: {
          enabled: true,
          logsEnabled: true,
          invocationLogs: false,
          headSamplingRatePpm: 10_000,
        },
      })
    ).payload.tenants[0]!.workers[0]!
    expect(on).toMatchObject({ observability: { headSamplingRatePpm: 10_000 } })

    const bad = build(
      worker({
        observability: {
          enabled: true,
          logsEnabled: true,
          invocationLogs: false,
          headSamplingRatePpm: 2_000_000,
        },
      })
    )
    expect(bad.payload.tenants[0]!.workers).toHaveLength(0)
    expect(bad.excluded[0]!.reason).toMatch(/headSamplingRatePpm/)
  })

  it('request body capture emits only non-default wire fields and bounds the size', () => {
    const base = {
      enabled: true,
      logsEnabled: true,
      invocationLogs: true,
      headSamplingRatePpm: 1_000_000,
    }
    // Defaults (capture off / absent bound / contact masking on) keep the
    // snapshot byte-identical for older cells.
    const off = build(
      worker({
        observability: {
          ...base,
          requestBodyCapture: false,
          requestBodyMaxBytes: null,
          requestBodyMaskContact: true,
        },
      })
    ).payload.tenants[0]!.workers[0]!
    expect(off.observability).toEqual(base)

    const on = build(
      worker({
        observability: {
          ...base,
          requestBodyCapture: true,
          requestBodyMaxBytes: 4096,
          requestBodyMaskContact: false,
        },
      })
    ).payload.tenants[0]!.workers[0]!
    expect(on).toMatchObject({
      observability: {
        requestBodyCapture: true,
        requestBodyMaxBytes: 4096,
        requestBodyMaskContact: false,
      },
    })

    for (const requestBodyMaxBytes of [0, 16_385, 1.5]) {
      const bad = build(worker({ observability: { ...base, requestBodyMaxBytes } }))
      expect(bad.payload.tenants[0]!.workers).toHaveLength(0)
      expect(bad.excluded[0]!.reason).toMatch(/requestBodyMaxBytes/)
    }
  })

  it('workers cache is omitted when disabled and serialized when enabled', () => {
    const plain = build(worker({ cache: { enabled: false, crossVersionCache: false } })).payload
      .tenants[0]!.workers[0]!
    expect(plain).not.toHaveProperty('cache')

    const on = build(worker({ cache: { enabled: true, crossVersionCache: true } })).payload
      .tenants[0]!.workers[0]!
    expect(on).toMatchObject({ cache: { enabled: true, crossVersionCache: true } })
    expect((on.cache as Record<string, unknown>).key).toBeUndefined()

    // Query shaping is sorted + deduped; empty lists are omitted.
    const keyed = build(
      worker({
        cache: {
          enabled: true,
          crossVersionCache: false,
          key: { includeQuery: ['b', 'a', 'a'], excludeQuery: ['utm_source'] },
        },
      })
    ).payload.tenants[0]!.workers[0]!
    expect(keyed).toMatchObject({
      cache: {
        enabled: true,
        crossVersionCache: false,
        key: { includeQuery: ['a', 'b'], excludeQuery: ['utm_source'] },
      },
    })
  })

  it('a malformed cache key excludes the worker', () => {
    const bad = build(
      worker({
        cache: { enabled: true, crossVersionCache: false, key: { includeQuery: [''] } },
      })
    )
    expect(bad.payload.tenants[0]!.workers).toHaveLength(0)
    expect(bad.excluded[0]!.reason).toMatch(/cache\.key/)
  })
})

describe('capability gating for the new binding kinds', () => {
  it('requires the cell bit that proves the binding can render', () => {
    const types = (t: string) =>
      requiredCapabilities({
        cronCount: 0,
        bindingTypes: [t],
        queueConsumerCount: 0,
        workflowCount: 0,
        crossWorkerWorkflowCount: 0,
        serviceEntrypointCount: 0,
      })
    expect(types('K2')).toEqual(expect.arrayContaining(['d1', 'k2']))
    expect(types('SEND_EMAIL')).toEqual(['email'])
    expect(types('IMAGES')).toEqual(['images'])
    expect(types('VECTORIZE')).toEqual(['vectorize'])
    expect(types('FLAGSHIP')).toEqual(['flagship'])
    expect(types('ANALYTICS_ENGINE')).toEqual(['analyticsEngine'])
    expect(types('UNSAFE_EVAL')).toEqual(['unsafeEval'])
    expect(types('WORKER_LOADER')).toEqual(['workerLoader'])
    expect(types('BROWSER')).toEqual(['browser'])
    expect(types('AI')).toEqual(['ai'])
  })
})
