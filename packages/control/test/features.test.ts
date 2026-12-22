import { describe, expect, it } from 'vitest'
import {
  defineOfFeatureRegistry,
  OF_FEATURE_REGISTRY,
  resolveOfFeature,
  resolveOfFeatures,
  type OfFeatureDefinition,
} from '../src/index.js'

const definition = (over: Partial<OfFeatureDefinition>): OfFeatureDefinition => ({
  id: 'feature',
  title: 'Feature',
  lifecycle: 'stable',
  dependencies: [],
  provisioning: [],
  capabilities: [],
  ...over,
})

describe('feature registry validation', () => {
  it('rejects duplicate ids, unknown dependencies and cycles', () => {
    expect(() =>
      defineOfFeatureRegistry([definition({ id: 'one' }), definition({ id: 'one' })])
    ).toThrow(/duplicate feature/)
    expect(() =>
      defineOfFeatureRegistry([definition({ id: 'one', dependencies: ['missing'] })])
    ).toThrow(/unknown feature/)
    expect(() =>
      defineOfFeatureRegistry([
        definition({ id: 'one', dependencies: ['two'] }),
        definition({ id: 'two', dependencies: ['one'] }),
      ])
    ).toThrow(/dependency cycle/)
  })

  it('rejects malformed ids, repeated requirements and unknown capabilities', () => {
    expect(() => defineOfFeatureRegistry([definition({ id: 'Feature' })])).toThrow(/kebab-case/)
    expect(() =>
      defineOfFeatureRegistry([
        definition({ provisioning: ['container-runtime', 'container-runtime'] }),
      ])
    ).toThrow(/repeats a provisioning/)
    expect(() =>
      defineOfFeatureRegistry([definition({ capabilities: ['notACapability' as never] })])
    ).toThrow(/unknown capability/)
    expect(() =>
      defineOfFeatureRegistry([definition({ provisioning: ['not-provisioned' as never] })])
    ).toThrow(/unknown provisioning key/)
  })

  it('keeps the initial registry stable-only with no Labs entries', () => {
    expect(OF_FEATURE_REGISTRY.definitions.length).toBeGreaterThan(0)
    expect(OF_FEATURE_REGISTRY.definitions.every((feature) => feature.lifecycle === 'stable')).toBe(
      true
    )
    expect(OF_FEATURE_REGISTRY.definitions.some((feature) => feature.lifecycle === 'labs')).toBe(
      false
    )
    expect(OF_FEATURE_REGISTRY.definitions.map((feature) => feature.id)).toEqual([
      'containers',
      'standalone-containers',
      'image-builds',
      'git-deployments',
      'git-previews',
      'browser-run',
      'analytics-engine',
      'mcp',
    ])
  })
})

describe('feature resolution', () => {
  it('turns stable features on by default and beta or labs features off by default', () => {
    const registry = defineOfFeatureRegistry([
      definition({ id: 'stable' }),
      definition({ id: 'beta', lifecycle: 'beta' }),
      definition({ id: 'labs', lifecycle: 'labs' }),
    ])
    const report = resolveOfFeatures(registry)
    expect(report.features.map((feature) => [feature.id, feature.status])).toEqual([
      ['stable', 'on'],
      ['beta', 'off'],
      ['labs', 'off'],
    ])
    expect(report.features.map((feature) => feature.defaultEnabled)).toEqual([true, false, false])
  })

  it('lets explicit overrides win over the lifecycle default', () => {
    const registry = defineOfFeatureRegistry([
      definition({ id: 'stable' }),
      definition({ id: 'labs', lifecycle: 'labs' }),
    ])
    const report = resolveOfFeatures(registry, {
      overrides: { stable: false, labs: true },
    })
    expect(report.features.find((feature) => feature.id === 'stable')).toMatchObject({
      enabled: false,
      overridden: true,
      status: 'off',
    })
    expect(report.features.find((feature) => feature.id === 'labs')).toMatchObject({
      enabled: true,
      overridden: true,
      status: 'on',
    })
  })

  it('fails closed when a provisioning requirement is absent', () => {
    const registry = defineOfFeatureRegistry([
      definition({ id: 'builds', provisioning: ['build-registry'] }),
    ])
    expect(resolveOfFeature(registry, 'builds', { provisioning: {} })).toMatchObject({
      status: 'unavailable',
      reason: 'not_installed',
      missingProvisioning: ['build-registry'],
    })
    expect(
      resolveOfFeature(registry, 'builds', { provisioning: { 'build-registry': true } })
    ).toMatchObject({ status: 'on', missingProvisioning: [] })
  })

  it('distinguishes unknown capabilities from known missing capabilities', () => {
    const registry = defineOfFeatureRegistry([
      definition({ id: 'browser', capabilities: ['browserRun'] }),
    ])
    expect(resolveOfFeature(registry, 'browser', {})).toMatchObject({
      status: 'unavailable',
      reason: 'capability_unknown',
      missingCapabilities: [],
    })
    expect(resolveOfFeature(registry, 'browser', { capabilities: {} })).toMatchObject({
      status: 'unavailable',
      reason: 'capability_missing',
      missingCapabilities: ['browserRun'],
    })
    expect(
      resolveOfFeature(registry, 'browser', { capabilities: { browserRun: true } })
    ).toMatchObject({ status: 'on' })
  })

  it('resolves dependencies recursively and reports the immediate blockers', () => {
    const registry = defineOfFeatureRegistry([
      definition({ id: 'base', capabilities: ['containers'] }),
      definition({ id: 'middle', dependencies: ['base'] }),
      definition({ id: 'top', dependencies: ['middle'] }),
    ])
    const top = resolveOfFeature(registry, 'top', { capabilities: {} })
    expect(top).toMatchObject({
      status: 'unavailable',
      reason: 'dependency_off',
      blockingDependencies: [{ id: 'middle', status: 'unavailable', reason: 'dependency_off' }],
    })
    expect(resolveOfFeature(registry, 'base', { capabilities: {} })).toMatchObject({
      status: 'unavailable',
      reason: 'capability_missing',
    })
    expect(resolveOfFeature(registry, 'top', { capabilities: { containers: true } })).toMatchObject(
      { status: 'on' }
    )
  })

  it('keeps an explicitly disabled feature off even when it is not installed', () => {
    const registry = defineOfFeatureRegistry([
      definition({ id: 'builds', provisioning: ['build-registry'] }),
    ])
    const resolution = resolveOfFeature(registry, 'builds', {
      overrides: { builds: false },
      provisioning: {},
    })
    expect(resolution).toMatchObject({
      status: 'off',
      missingProvisioning: ['build-registry'],
    })
    expect(resolution?.reason).toBeUndefined()
  })

  it('orders dependency, provisioning and capability reasons by the effective-state layers', () => {
    const registry = defineOfFeatureRegistry([
      definition({ id: 'base' }),
      definition({
        id: 'dependent',
        dependencies: ['base'],
        provisioning: ['container-runtime'],
        capabilities: ['containers'],
      }),
    ])
    const input = {
      overrides: { base: false },
      provisioning: {},
      capabilities: {},
    }
    expect(resolveOfFeature(registry, 'dependent', input)).toMatchObject({
      reason: 'dependency_off',
    })
    expect(
      resolveOfFeature(registry, 'dependent', {
        provisioning: {},
        capabilities: {},
      })
    ).toMatchObject({ reason: 'not_installed' })
    expect(
      resolveOfFeature(registry, 'dependent', {
        provisioning: { 'container-runtime': true },
        capabilities: {},
      })
    ).toMatchObject({ reason: 'capability_missing' })
  })

  it('ignores unknown stored overrides while reporting their ids', () => {
    const registry = defineOfFeatureRegistry([definition({ id: 'known' })])
    const report = resolveOfFeatures(registry, {
      overrides: { future: false },
    })
    expect(report.unknownOverrides).toEqual(['future'])
    expect(report.features[0]).toMatchObject({ id: 'known', status: 'on', overridden: false })
  })

  it('fails closed when a known stored override is not a boolean', () => {
    const registry = defineOfFeatureRegistry([definition({ id: 'known' })])
    const report = resolveOfFeatures(registry, {
      overrides: { known: 'false' as never },
    })
    expect(report.features[0]).toMatchObject({
      id: 'known',
      enabled: false,
      overridden: true,
      status: 'off',
    })
  })

  it('keeps every initial feature on in a provisioned and capable install', () => {
    const report = resolveOfFeatures(OF_FEATURE_REGISTRY, {
      provisioning: {
        'container-runtime': true,
        'build-registry': true,
        'build-runner': true,
        'git-runner': true,
        'preview-domain': true,
      },
      capabilities: {
        containers: true,
        standaloneContainers: true,
        browser: true,
        browserRun: true,
        analyticsEngine: true,
      },
    })
    expect(report.features.map((feature) => [feature.id, feature.status])).toEqual(
      OF_FEATURE_REGISTRY.definitions.map((feature) => [feature.id, 'on'])
    )
  })

  it('returns null for a feature outside the registry', () => {
    expect(resolveOfFeature(defineOfFeatureRegistry([]), 'missing')).toBeNull()
  })
})
