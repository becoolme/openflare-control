import { describe, expect, it } from 'vitest'
import {
  assertContainerSpec,
  createContainerInput,
  patchContainerInput,
  publicSpec,
  specFromCreate,
  specFromPatch,
  type ContainerSpec,
} from './containerSpec.js'

const IMAGE = 'ghcr.io/acme/api@sha256:' + 'a'.repeat(64)
const DIGEST = 'sha256:' + 'b'.repeat(64)

const createBody = (extra: Record<string, unknown> = {}) =>
  createContainerInput.parse({
    name: 'db',
    image: 'mysql:8.4',
    ports: [{ name: 'mysql', containerPort: 3306, protocol: 'tcp' }],
    instance: 'basic',
    volumes: [{ name: 'data', mountPath: '/var/lib/mysql', sizeGb: 10 }],
    ...extra,
  })

describe('image reference intake', () => {
  it('accepts tags and strict digest pins', () => {
    for (const image of [
      'mysql:8.4',
      'nginx',
      'ghcr.io/acme/api:1.2.3',
      `ghcr.io/acme/api@${DIGEST}`,
      `ghcr.io/acme/api:1.2.3@${DIGEST}`,
    ])
      expect(() => createBody({ image }), image).not.toThrow()
  })

  it('rejects references the registry parser would refuse', () => {
    for (const image of [
      'ghcr.io/Acme/api:1',
      'ghcr.io/acme//api:1',
      'ghcr.io/acme/api:',
      'https://ghcr.io/acme/api:1',
      'ghcr.io/acme/api 1',
    ])
      expect(() => createBody({ image }), image).toThrow()
  })

  it('rejects a hand-built spec whose digest name is outside the grammar', () => {
    const base = specFromCreate(createBody(), IMAGE)
    for (const image of [
      `ghcr.io/Acme/api@sha256:${'a'.repeat(64)}`,
      `ghcr.io/acme/api@latest`,
      `@sha256:${'a'.repeat(64)}`,
    ])
      expect(() => assertContainerSpec({ ...base, image }, []), image).toThrow(
        /image must resolve to a digest/
      )
  })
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
