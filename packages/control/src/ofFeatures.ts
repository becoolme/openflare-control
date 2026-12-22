import { OF_CELL_CAPABILITY_KEYS, type OfCellCapabilityKey } from './ofCapabilities.js'

export const OF_FEATURE_DISABLED_ERROR_CODE = 'OF_FEATURE_DISABLED' as const

export const OF_PROVISIONING_KEYS = [
  'container-runtime',
  'build-registry',
  'build-runner',
  'git-runner',
  'preview-domain',
] as const
export type OfProvisioningKey = (typeof OF_PROVISIONING_KEYS)[number]

export const OF_FEATURE_LIFECYCLES = ['stable', 'beta', 'labs'] as const
export type OfFeatureLifecycle = (typeof OF_FEATURE_LIFECYCLES)[number]

export const OF_FEATURE_UNAVAILABLE_REASONS = [
  'not_installed',
  'capability_missing',
  'dependency_off',
  'capability_unknown',
] as const
export type OfFeatureUnavailableReason = (typeof OF_FEATURE_UNAVAILABLE_REASONS)[number]

export type OfFeatureStatus = 'on' | 'off' | 'unavailable'

export interface OfFeatureDefinition {
  readonly id: string
  readonly title: string
  readonly lifecycle: OfFeatureLifecycle
  readonly dependencies: readonly string[]
  readonly provisioning: readonly OfProvisioningKey[]
  readonly capabilities: readonly OfCellCapabilityKey[]
}

export interface OfFeatureRegistry {
  readonly definitions: readonly OfFeatureDefinition[]
  readonly byId: ReadonlyMap<string, OfFeatureDefinition>
}

export interface OfFeatureResolutionInput {
  readonly overrides?: Readonly<Record<string, boolean>>
  readonly provisioning?: Readonly<Partial<Record<OfProvisioningKey, boolean>>>
  readonly capabilities?: Readonly<Partial<Record<OfCellCapabilityKey, boolean>>> | null
}

export interface OfFeatureDependencyBlock {
  readonly id: string
  readonly status: OfFeatureStatus
  readonly reason?: OfFeatureUnavailableReason
}

export interface OfFeatureResolution {
  readonly id: string
  readonly title: string
  readonly lifecycle: OfFeatureLifecycle
  readonly defaultEnabled: boolean
  readonly overridden: boolean
  readonly enabled: boolean
  readonly status: OfFeatureStatus
  readonly reason?: OfFeatureUnavailableReason
  readonly blockingDependencies: readonly OfFeatureDependencyBlock[]
  readonly missingProvisioning: readonly OfProvisioningKey[]
  readonly missingCapabilities: readonly OfCellCapabilityKey[]
}

export interface OfFeatureResolutionReport {
  readonly features: readonly OfFeatureResolution[]
  readonly unknownOverrides: readonly string[]
}

const FEATURE_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const provisioningKeys = new Set<string>(OF_PROVISIONING_KEYS)
const capabilityKeys = new Set<string>(OF_CELL_CAPABILITY_KEYS)
const lifecycles = new Set<string>(OF_FEATURE_LIFECYCLES)

function invalidRegistry(message: string): Error {
  return new Error(`invalid feature registry: ${message}`)
}

function uniqueValues(kind: string, id: string, values: readonly string[]) {
  if (new Set(values).size !== values.length) throw invalidRegistry(`${id} repeats a ${kind}`)
}

function validateFeatureKey(kind: string, value: string) {
  if (!FEATURE_KEY.test(value) || value.length > 64)
    throw invalidRegistry(`${kind} must be lower-case kebab-case and at most 64 characters`)
}

export function defineOfFeatureRegistry(
  definitions: readonly OfFeatureDefinition[]
): OfFeatureRegistry {
  const byId = new Map<string, OfFeatureDefinition>()
  for (const definition of definitions) {
    validateFeatureKey('feature id', definition.id)
    if (byId.has(definition.id)) throw invalidRegistry(`duplicate feature ${definition.id}`)
    if (!definition.title.trim() || definition.title.length > 120)
      throw invalidRegistry(`${definition.id} needs a non-empty title of at most 120 characters`)
    if (!lifecycles.has(definition.lifecycle))
      throw invalidRegistry(`${definition.id} has an unknown lifecycle`)
    uniqueValues('dependency', definition.id, definition.dependencies)
    uniqueValues('provisioning requirement', definition.id, definition.provisioning)
    uniqueValues('capability requirement', definition.id, definition.capabilities)
    for (const key of definition.provisioning) {
      validateFeatureKey('provisioning key', key)
      if (!provisioningKeys.has(key))
        throw invalidRegistry(`${definition.id} requires unknown provisioning key ${key}`)
    }
    for (const key of definition.capabilities) {
      if (!capabilityKeys.has(key))
        throw invalidRegistry(`${definition.id} requires unknown capability ${key}`)
    }
    byId.set(
      definition.id,
      Object.freeze({
        ...definition,
        dependencies: Object.freeze([...definition.dependencies]),
        provisioning: Object.freeze([...definition.provisioning]),
        capabilities: Object.freeze([...definition.capabilities]),
      })
    )
  }
  for (const definition of byId.values()) {
    for (const dependency of definition.dependencies) {
      if (!byId.has(dependency))
        throw invalidRegistry(`${definition.id} depends on unknown feature ${dependency}`)
    }
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (id: string, path: readonly string[]) => {
    if (visited.has(id)) return
    if (visiting.has(id)) throw invalidRegistry(`dependency cycle: ${[...path, id].join(' -> ')}`)
    visiting.add(id)
    for (const dependency of byId.get(id)!.dependencies) visit(dependency, [...path, id])
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of byId.keys()) visit(id, [])
  return Object.freeze({
    definitions: Object.freeze([...byId.values()]),
    byId,
  })
}

export function ofFeatureDefaultEnabled(lifecycle: OfFeatureLifecycle): boolean {
  return lifecycle === 'stable'
}

function overrideValue(input: OfFeatureResolutionInput, id: string): boolean | undefined {
  if (!Object.hasOwn(input.overrides ?? {}, id)) return undefined
  return input.overrides?.[id] === true
}

function dependencyBlock(resolution: OfFeatureResolution): OfFeatureDependencyBlock {
  return Object.freeze({
    id: resolution.id,
    status: resolution.status,
    ...(resolution.reason ? { reason: resolution.reason } : {}),
  })
}

export function resolveOfFeatures(
  registry: OfFeatureRegistry,
  input: OfFeatureResolutionInput = {}
): OfFeatureResolutionReport {
  const memo = new Map<string, OfFeatureResolution>()
  const resolveDefinition = (definition: OfFeatureDefinition): OfFeatureResolution => {
    const known = memo.get(definition.id)
    if (known) return known

    const dependencies = definition.dependencies.map((id) =>
      resolveDefinition(registry.byId.get(id)!)
    )
    const blockingDependencies = dependencies
      .filter((dependency) => dependency.status !== 'on')
      .map(dependencyBlock)
    const missingProvisioning = definition.provisioning.filter(
      (key) => input.provisioning?.[key] !== true
    )
    const capabilitiesUnknown =
      definition.capabilities.length > 0 &&
      (input.capabilities === null || input.capabilities === undefined)
    const missingCapabilities = capabilitiesUnknown
      ? []
      : definition.capabilities.filter((key) => input.capabilities?.[key] !== true)
    const override = overrideValue(input, definition.id)
    const defaultEnabled = ofFeatureDefaultEnabled(definition.lifecycle)
    const enabled = override ?? defaultEnabled

    let status: OfFeatureStatus = 'on'
    let reason: OfFeatureUnavailableReason | undefined
    if (!enabled) status = 'off'
    else if (blockingDependencies.length) {
      status = 'unavailable'
      reason = 'dependency_off'
    } else if (missingProvisioning.length) {
      status = 'unavailable'
      reason = 'not_installed'
    } else if (capabilitiesUnknown) {
      status = 'unavailable'
      reason = 'capability_unknown'
    } else if (missingCapabilities.length) {
      status = 'unavailable'
      reason = 'capability_missing'
    }

    const resolution = Object.freeze({
      id: definition.id,
      title: definition.title,
      lifecycle: definition.lifecycle,
      defaultEnabled,
      overridden: override !== undefined,
      enabled,
      status,
      ...(reason ? { reason } : {}),
      blockingDependencies: Object.freeze(blockingDependencies),
      missingProvisioning: Object.freeze(missingProvisioning),
      missingCapabilities: Object.freeze(missingCapabilities),
    })
    memo.set(definition.id, resolution)
    return resolution
  }

  const features = registry.definitions.map((definition) => resolveDefinition(definition))
  const unknownOverrides = Object.keys(input.overrides ?? {})
    .filter((id) => !registry.byId.has(id))
    .sort()
  return Object.freeze({
    features: Object.freeze(features),
    unknownOverrides: Object.freeze(unknownOverrides),
  })
}

export function resolveOfFeature(
  registry: OfFeatureRegistry,
  id: string,
  input: OfFeatureResolutionInput = {}
): OfFeatureResolution | null {
  if (!registry.byId.has(id)) return null
  const report = resolveOfFeatures(registry, input)
  return report.features.find((feature) => feature.id === id) ?? null
}

export const OF_FEATURE_REGISTRY = defineOfFeatureRegistry([
  {
    id: 'containers',
    title: 'Containers',
    lifecycle: 'stable',
    dependencies: [],
    provisioning: ['container-runtime'],
    capabilities: ['containers'],
  },
  {
    id: 'standalone-containers',
    title: 'Standalone containers',
    lifecycle: 'stable',
    dependencies: ['containers'],
    provisioning: ['container-runtime'],
    capabilities: ['standaloneContainers'],
  },
  {
    id: 'image-builds',
    title: 'Image builds',
    lifecycle: 'stable',
    dependencies: ['containers'],
    provisioning: ['container-runtime', 'build-registry', 'build-runner'],
    capabilities: [],
  },
  {
    id: 'git-deployments',
    title: 'Git deployments',
    lifecycle: 'stable',
    dependencies: [],
    provisioning: ['git-runner'],
    capabilities: [],
  },
  {
    id: 'git-previews',
    title: 'Git previews',
    lifecycle: 'stable',
    dependencies: ['git-deployments'],
    provisioning: ['preview-domain'],
    capabilities: [],
  },
  {
    id: 'browser-run',
    title: 'Browser Run',
    lifecycle: 'stable',
    dependencies: [],
    provisioning: [],
    capabilities: ['browser', 'browserRun'],
  },
  {
    id: 'analytics-engine',
    title: 'Analytics Engine',
    lifecycle: 'stable',
    dependencies: [],
    provisioning: [],
    capabilities: ['analyticsEngine'],
  },
  {
    id: 'mcp',
    title: 'MCP',
    lifecycle: 'stable',
    dependencies: [],
    provisioning: [],
    capabilities: [],
  },
])
