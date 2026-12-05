import { describe, expect, it } from 'vitest'
import {
  createErrors,
  createPayload,
  emptyCreateDraft,
  isInternal,
  mountPathError,
  presetFor,
  specDraftFrom,
  specErrors,
  specPayload,
  standaloneApiPath,
  standalonePath,
  type StandaloneContainer,
} from '~/utils/standaloneContainers'
import { readSecretList } from '~/composables/useStandaloneContainer'

describe('standalone container validation', () => {
  it('flags an empty draft', () => {
    const errs = createErrors(emptyCreateDraft())
    expect(errs.some((e) => e.startsWith('Name must be'))).toBe(true)
    expect(errs).toContain('Image is required.')
  })

  it('accepts a minimal draft', () => {
    const d = emptyCreateDraft()
    d.name = 'api'
    d.image = 'ghcr.io/acme/api:1'
    expect(createErrors(d)).toEqual([])
  })

  it('forces one replica when volumes are attached', () => {
    const d = emptyCreateDraft()
    d.image = 'x'
    d.replicas = 2
    expect(specErrors(d, 1)).toContain('A container with volumes runs exactly one replica.')
    expect(specErrors(d, 0)).toEqual([])
  })

  it('rejects duplicate port names and out-of-range ports', () => {
    const d = emptyCreateDraft()
    d.image = 'x'
    d.ports = [
      { name: 'http', containerPort: 8080 },
      { name: 'http', containerPort: 70000 },
    ]
    const errs = specErrors(d, 0)
    expect(errs).toContain('Port name "http" is used twice.')
    expect(errs).toContain('Port "http" needs a container port between 1 and 65535.')
  })

  it('validates custom domains, env and secrets', () => {
    const d = emptyCreateDraft()
    d.name = 'api'
    d.image = 'x'
    d.domainMode = 'custom'
    d.domains = [{ hostname: 'not a host', portName: 'nope' }]
    d.env = [
      { name: '1BAD', value: 'v', secret: false, asFile: false },
      { name: 'TOKEN', value: '', secret: true, asFile: false },
    ]
    const errs = createErrors(d)
    expect(errs).toContain('"not a host" is not a valid hostname.')
    expect(errs.some((e) => e.includes('must route to an exposed port'))).toBe(true)
    expect(errs.some((e) => e.startsWith('Variable "1BAD"'))).toBe(true)
    expect(errs).toContain('Secret TOKEN has no value.')
  })

  it('checks mount paths', () => {
    expect(mountPathError('/data')).toBeNull()
    expect(mountPathError('data')).toBe('Mount path must be absolute.')
    expect(mountPathError('/')).toBe('Mount path cannot be the root directory.')
    expect(mountPathError('/data/')).toMatch(/normalized/)
    expect(mountPathError('/a/../b')).toMatch(/normalized/)
    expect(mountPathError('/proc/x')).toBe('Mount path cannot be under /proc.')
    expect(mountPathError('/run/secrets')).toBe('Mount path cannot be under /run/secrets.')
    expect(mountPathError('/run/data')).toBeNull()
  })
})

describe('standalone container payloads', () => {
  it('builds the create body', () => {
    const d = emptyCreateDraft()
    d.name = 'api'
    d.image = ' ghcr.io/acme/api:1 '
    d.command = 'node  server.js'
    d.env = [
      { name: 'MODE', value: 'prod', secret: false, asFile: false },
      { name: 'KEY', value: 's3cret', secret: true, asFile: true },
    ]
    d.volumes = [{ name: 'data', mountPath: '/data', sizeGb: 2, readOnly: false }]
    expect(createPayload(d)).toEqual({
      name: 'api',
      image: 'ghcr.io/acme/api:1',
      command: ['node', 'server.js'],
      ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
      instance: { vcpuMicros: 1_000_000, memoryMib: 1024, diskMb: 4000 },
      replicas: 1,
      restartPolicy: 'always',
      readonlyRootfs: true,
      env: [{ name: 'MODE', value: 'prod' }],
      secrets: [{ name: 'KEY', value: 's3cret', asFile: true }],
      autoDomain: true,
      volumes: [{ name: 'data', mountPath: '/data', sizeGb: 2 }],
    })
  })

  it('sends custom domains lowercased and omits autoDomain', () => {
    const d = emptyCreateDraft()
    d.name = 'api'
    d.image = 'x'
    d.project = 'shop'
    d.environment = 'staging'
    d.domainMode = 'custom'
    d.domains = [{ hostname: ' API.Example.com ', portName: 'http' }]
    const body = createPayload(d)
    expect(body).toMatchObject({
      project: 'shop',
      environment: 'staging',
      domains: [{ hostname: 'api.example.com', portName: 'http' }],
    })
    expect(body).not.toHaveProperty('autoDomain')
  })

  it('round-trips an existing container through the settings draft', () => {
    const c = {
      name: 'api',
      teamId: 't',
      image: 'img@sha256:abc',
      ports: [{ name: 'http', containerPort: 3000 }],
      instance: { vcpuMicros: 300_000, memoryMib: 300, diskMb: 1000 },
      replicas: 2,
      restartPolicy: 'onFailure',
      readonlyRootfs: false,
      healthCheck: {
        kind: 'tcp',
        portName: 'http',
        intervalSecs: 5,
        timeoutSecs: 2,
        retries: 2,
        startPeriodSecs: 0,
      },
    } as unknown as StandaloneContainer
    const draft = specDraftFrom(c)
    expect(draft.instancePreset).toBe('custom')
    const body = specPayload(draft, c.instance)
    expect(body.instance).toEqual(c.instance)
    expect(body.healthCheck).toEqual({
      kind: 'tcp',
      portName: 'http',
      intervalSecs: 5,
      timeoutSecs: 2,
      retries: 2,
      startPeriodSecs: 0,
    })
    expect(body.restartPolicy).toBe('onFailure')
    expect(body.readonlyRootfs).toBe(false)
  })

  it('maps instances to presets', () => {
    expect(presetFor({ vcpuMicros: 250_000, memoryMib: 256, diskMb: 2000 })).toBe('xs')
    expect(presetFor({ vcpuMicros: 1, memoryMib: 1, diskMb: 1 })).toBeNull()
    expect(presetFor(null)).toBeNull()
  })
})

describe('standalone container helpers', () => {
  it('labels containers without routes as internal', () => {
    expect(isInternal([])).toBe(true)
    expect(isInternal(null)).toBe(true)
    expect(isInternal(['a.example.com'])).toBe(false)
  })

  it('builds console and API paths', () => {
    expect(standalonePath({ name: 'api', teamId: 't 1' }, '/settings')).toBe(
      '/containers/s/api/settings?team=t%201'
    )
    expect(standaloneApiPath('c', 't', 'api')).toBe('/api/v1/cells/c/teams/t/containers/api')
    expect(standaloneApiPath('c', 't')).toBe('/api/v1/cells/c/teams/t/containers')
  })

  it('reads both secret list shapes', () => {
    expect(readSecretList({ keys: ['A'] })).toEqual({ keys: ['A'], fileKeys: [] })
    expect(readSecretList({ secrets: [{ key: 'A' }, { key: 'B', asFile: true }] })).toEqual({
      keys: ['A', 'B'],
      fileKeys: ['B'],
    })
  })
})
