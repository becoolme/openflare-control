import { describe, expect, it } from 'vitest'
import {
  CONTAINER_NO_HOSTNAME_WARNING,
  CUSTOM_DOMAIN_BIND_MAX_PER_TEAM_PER_WINDOW,
  CUSTOM_DOMAIN_BIND_WINDOW_MS,
  CustomDomainBindRateLimiter,
  MAX_CUSTOM_DOMAINS_PER_CONTAINER,
  MAX_CUSTOM_DOMAINS_PER_TEAM,
  assertContainerSpec,
  assertCustomDomainCapacity,
  createContainerInput,
  createWarnings,
  patchContainerInput,
  publicSpec,
  specFromCreate,
  specFromPatch,
  type ContainerSpec,
} from './containerSpec.js'

const IMAGE = 'ghcr.io/acme/api@sha256:' + 'a'.repeat(64)

const createBody = (extra: Record<string, unknown> = {}) =>
  createContainerInput.parse({
    name: 'db',
    image: 'mysql:8.4',
    ports: [{ name: 'mysql', containerPort: 3306, protocol: 'tcp' }],
    instance: 'basic',
    volumes: [{ name: 'data', mountPath: '/var/lib/mysql', sizeGb: 10 }],
    ...extra,
  })

describe('container stop timeout', () => {
  it('stores an explicit stop timeout from create and exposes it', () => {
    const spec = specFromCreate(createBody({ stopTimeoutSecs: 120 }), IMAGE)
    expect(spec.stopTimeoutSecs).toBe(120)
    expect(publicSpec(spec).stopTimeoutSecs).toBe(120)
    expect(() => assertContainerSpec(spec, [])).not.toThrow()
  })

  it('omits the field when unset or null on create', () => {
    for (const extra of [{}, { stopTimeoutSecs: null }] as const) {
      const spec = specFromCreate(createBody(extra), IMAGE)
      expect(spec).not.toHaveProperty('stopTimeoutSecs')
      expect(publicSpec(spec)).not.toHaveProperty('stopTimeoutSecs')
    }
  })

  it('rejects out-of-range and non-integer values at intake', () => {
    for (const bad of [0, -5, 3601, 1.5, '60'])
      expect(() => createBody({ stopTimeoutSecs: bad })).toThrow()
    expect(() => patchContainerInput.parse({ stopTimeoutSecs: 0 })).toThrow()
    expect(() => patchContainerInput.parse({ stopTimeoutSecs: 3601 })).toThrow()
    expect(patchContainerInput.parse({ stopTimeoutSecs: null }).stopTimeoutSecs).toBeNull()
    expect(patchContainerInput.parse({ stopTimeoutSecs: 3600 }).stopTimeoutSecs).toBe(3600)
  })

  it('sets, keeps and clears the timeout on PATCH', () => {
    const base = specFromCreate(createBody({ stopTimeoutSecs: 120 }), IMAGE)
    expect(specFromPatch(base, patchContainerInput.parse({})).stopTimeoutSecs).toBe(120)
    expect(
      specFromPatch(base, patchContainerInput.parse({ stopTimeoutSecs: 45 })).stopTimeoutSecs
    ).toBe(45)
    const cleared = specFromPatch(base, patchContainerInput.parse({ stopTimeoutSecs: null }))
    expect(cleared).not.toHaveProperty('stopTimeoutSecs')

    const unset = specFromCreate(createBody(), IMAGE)
    expect(
      specFromPatch(unset, patchContainerInput.parse({ stopTimeoutSecs: 90 })).stopTimeoutSecs
    ).toBe(90)
  })

  it('rejects a hand-built spec outside the bounds', () => {
    const base = specFromCreate(createBody(), IMAGE)
    for (const bad of [0, 3601, 2.5]) {
      const spec: ContainerSpec = { ...base, stopTimeoutSecs: bad }
      expect(() => assertContainerSpec(spec, []), String(bad)).toThrow(/stopTimeoutSecs/)
    }
  })
})

describe('custom domain budgets', () => {
  it('keeps the create schema at the per-container cap', () => {
    const domains = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        hostname: `host-${i}.customer.test`,
        portName: 'mysql',
      }))
    expect(createBody({ domains: domains(MAX_CUSTOM_DOMAINS_PER_CONTAINER) }).domains).toHaveLength(
      MAX_CUSTOM_DOMAINS_PER_CONTAINER
    )
    expect(() => createBody({ domains: domains(MAX_CUSTOM_DOMAINS_PER_CONTAINER + 1) })).toThrow()
  })

  it('allows allocations up to both caps and refuses the next one', () => {
    expect(() =>
      assertCustomDomainCapacity(
        { perContainer: MAX_CUSTOM_DOMAINS_PER_CONTAINER - 1, perTeam: 10 },
        1
      )
    ).not.toThrow()
    expect(() =>
      assertCustomDomainCapacity({ perContainer: MAX_CUSTOM_DOMAINS_PER_CONTAINER, perTeam: 10 }, 1)
    ).toThrow(
      expect.objectContaining({
        status: 409,
        errorCode: 'OF_CUSTOM_DOMAIN_LIMIT',
        message: expect.stringContaining(String(MAX_CUSTOM_DOMAINS_PER_CONTAINER)),
      })
    )
    expect(() =>
      assertCustomDomainCapacity({ perContainer: 0, perTeam: MAX_CUSTOM_DOMAINS_PER_TEAM }, 1)
    ).toThrow(
      expect.objectContaining({
        status: 409,
        errorCode: 'OF_CUSTOM_DOMAIN_LIMIT',
        message: expect.stringContaining(String(MAX_CUSTOM_DOMAINS_PER_TEAM)),
      })
    )
  })

  it('counts a multi-domain create batch against the team budget', () => {
    expect(() =>
      assertCustomDomainCapacity({ perContainer: 0, perTeam: MAX_CUSTOM_DOMAINS_PER_TEAM - 2 }, 2)
    ).not.toThrow()
    expect(() =>
      assertCustomDomainCapacity({ perContainer: 0, perTeam: MAX_CUSTOM_DOMAINS_PER_TEAM - 2 }, 3)
    ).toThrow(expect.objectContaining({ errorCode: 'OF_CUSTOM_DOMAIN_LIMIT' }))
  })

  it('rate-limits bind attempts per team within a fixed window', () => {
    const limiter = new CustomDomainBindRateLimiter()
    const now = 1_000_000
    for (let i = 0; i < CUSTOM_DOMAIN_BIND_MAX_PER_TEAM_PER_WINDOW; i++) {
      expect(limiter.take('team-a', now)).toBe(0)
    }
    const retryAfter = limiter.take('team-a', now + 1_000)
    expect(retryAfter).toBeGreaterThan(0)
    expect(retryAfter).toBeLessThanOrEqual(Math.ceil(CUSTOM_DOMAIN_BIND_WINDOW_MS / 1000))
    // Another team has its own window, and the first team recovers once its
    // window expires.
    expect(limiter.take('team-b', now + 1_000)).toBe(0)
    expect(limiter.take('team-a', now + CUSTOM_DOMAIN_BIND_WINDOW_MS)).toBe(0)
  })
})

describe('container health check path', () => {
  const httpBody = (path: unknown) =>
    createBody({
      ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
      volumes: [],
      healthCheck: { kind: 'http', portName: 'http', path },
    })

  // A health path must keep exactly one leading slash: `//host`, `/\host`
  // and their encoded forms are network-path references that would let the
  // cell-side prober be aimed at a different host.
  const invalidPaths = [
    '//evil.example/path',
    '///evil.example/path',
    '/\\evil.example/path',
    '\\evil.example\\path',
    '\\\\evil.example\\path',
    '/%2fevil.example/path',
    '/%2Fevil.example/path',
    '/%5cevil.example/path',
    '/%5Cevil.example/path',
    '/%252fevil.example/path',
    '/%255cevil.example/path',
    '/%09/evil.example/path',
    '/%0a/evil.example/path',
    '/%2509/evil.example/path',
    '/a\\b',
    '/a/%2fb',
    '/a/%5cb',
    'healthz',
    '',
    '/health z',
    '/health\tz',
    '/héllo',
  ]

  it('accepts ordinary health paths on create and patch', () => {
    for (const path of ['/', '/healthz', '/api/ready', '/health?probe=1', '/a%20b'])
      expect(httpBody(path).healthCheck?.path, path).toBe(path)
    const base = specFromCreate(httpBody('/healthz'), IMAGE)
    expect(base.healthCheck?.path).toBe('/healthz')
    expect(() => assertContainerSpec(base, [])).not.toThrow()
    const patched = specFromPatch(
      base,
      patchContainerInput.parse({
        healthCheck: { kind: 'http', portName: 'http', path: '/ready?probe=1' },
      })
    )
    expect(patched.healthCheck?.path).toBe('/ready?probe=1')
  })

  it('defaults an omitted http path to /', () => {
    const spec = specFromCreate(
      createBody({
        ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
        volumes: [],
        healthCheck: { kind: 'http', portName: 'http' },
      }),
      IMAGE
    )
    expect(spec.healthCheck?.path).toBe('/')
  })

  it('rejects network-path references at intake on create and patch', () => {
    for (const path of invalidPaths) {
      expect(() => httpBody(path), path).toThrow()
      expect(
        () =>
          patchContainerInput.parse({
            healthCheck: { kind: 'http', portName: 'http', path },
          }),
        path
      ).toThrow()
    }
  })

  it('rejects a hand-built spec carrying a network-path reference', () => {
    const base = specFromCreate(httpBody('/healthz'), IMAGE)
    for (const path of invalidPaths) {
      const spec: ContainerSpec = {
        ...base,
        healthCheck: {
          kind: 'http',
          portName: 'http',
          path,
          intervalSecs: 10,
          timeoutSecs: 5,
          retries: 3,
          startPeriodSecs: 10,
        },
      }
      expect(() => assertContainerSpec(spec, []), path).toThrow(/healthCheck\.path/)
    }
  })
})

describe('create warnings', () => {
  const spec = (ports: { name: string; containerPort: number; protocol: 'http' | 'tcp' }[]) =>
    specFromCreate(createBody({ ports, volumes: [] }), IMAGE)

  it('flags an http port that claims no hostname', () => {
    const warnings = createWarnings(
      spec([{ name: 'http', containerPort: 8080, protocol: 'http' }]),
      0
    )
    expect(warnings).toEqual([
      { code: CONTAINER_NO_HOSTNAME_WARNING, message: expect.stringContaining('no hostname') },
    ])
    expect(warnings[0]!.message).toContain('autoDomain')
  })

  it('stays silent once a hostname is claimed', () => {
    const http = spec([{ name: 'http', containerPort: 8080, protocol: 'http' }])
    expect(createWarnings(http, 1)).toEqual([])
  })

  it('does not warn about a container without an http port', () => {
    const tcp = spec([{ name: 'pg', containerPort: 5432, protocol: 'tcp' }])
    expect(createWarnings(tcp, 0)).toEqual([])
  })
})
