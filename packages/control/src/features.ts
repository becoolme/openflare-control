/**
 * Optional feature registry and resolver.
 *
 * The registry is data only: it names the optional product features, the
 * surfaces they own and the prerequisites that decide whether an enabled
 * feature can run on this installation. Nothing here gates a route or job by
 * itself; plane and console adapters resolve these definitions and apply the
 * result in their own layer.
 *
 * Capability requirements are evaluated across the reported cell fleet. A
 * cell satisfies a requirement when every `all` bit is true and, when `any`
 * is non-empty, at least one `any` bit is true. One satisfying cell is enough
 * to make the instance-scoped feature available. If no cell is known to
 * satisfy it and at least one cell's capabilities are unknown, the result is
 * `capability_unknown` rather than a false negative.
 */
import { OF_CELL_CAPABILITY_KEYS, type OfCellCapabilityKey } from './ofCapabilities.js'

export const OF_FEATURE_STAGES = ['stable', 'beta', 'labs', 'deprecated'] as const
export type OfFeatureStage = (typeof OF_FEATURE_STAGES)[number]

/** Installation state is the ceiling; team-scoped features may additionally
 * carry one override per team inside that ceiling. */
export const OF_FEATURE_SCOPES = ['instance', 'team'] as const
export type OfFeatureScope = (typeof OF_FEATURE_SCOPES)[number]

export const OF_FEATURE_WHEN_OFF = ['pause', 'continue'] as const
export type OfFeatureWhenOff = (typeof OF_FEATURE_WHEN_OFF)[number]

export interface OfFeatureCapabilityRequirement {
  /** Every listed capability bit must be present on a cell. */
  readonly all?: readonly OfCellCapabilityKey[]
  /** At least one listed capability bit must be present on a cell. */
  readonly any?: readonly OfCellCapabilityKey[]
}

export interface OfFeatureRequirements {
  readonly capabilities?: OfFeatureCapabilityRequirement
  /** Named provisioning check evaluated by the plane, for example
   *  `imageBuildPipeline`. Missing and false results both mean not installed. */
  readonly provisioned?: string
}

export interface OfFeatureBackgroundJob {
  readonly id: string
  /** `continue` is for cleanup/reconciliation that must finish work already
   *  created while the feature was on; ordinary producers pause. */
  readonly whenOff: OfFeatureWhenOff
}

export interface OfFeatureOwnership {
  /** Keys used by the console side navigation. A key ending in `:*`
   * owns a dynamic navigation namespace whose concrete entries carry that
   * prefix (extension manifests, for example). */
  readonly navItems: readonly string[]
  /** Console page templates such as `/apps/:name/deployments`. */
  readonly consoleRoutes: readonly string[]
  /** Product API templates in step-up catalog form: `METHOD /template`.
   *  Private `/api/internal` runner and cell channels are implementation details,
   *  not feature-owned product surfaces. */
  readonly apiRoutes: readonly string[]
  readonly backgroundJobs: readonly OfFeatureBackgroundJob[]
  readonly mcpTools: readonly string[]
}

export const OF_EXTENSION_FEATURE_STAGES = ['beta', 'labs'] as const
export type OfExtensionFeatureStage = (typeof OF_EXTENSION_FEATURE_STAGES)[number]

export const OF_EXTENSION_STATUSES = ['healthy', 'degraded', 'unhealthy', 'offline'] as const
export type OfExtensionStatus = (typeof OF_EXTENSION_STATUSES)[number]

/** Localized strings keyed by locale tag (`en`, `zh-CN`, `zh-TW`, ...). */
export type OfLocalizedText = Readonly<Record<string, string>>

export interface OfFeatureExtensionDescriptor {
  readonly extensionId: string
  readonly displayName: string
  readonly name: OfLocalizedText
  readonly description: OfLocalizedText
}

export interface OfExtensionAvailability {
  readonly id: string
  readonly status: OfExtensionStatus
  readonly statusReason?: string | null
}

export interface OfFeatureExtensionState {
  readonly id: string
  readonly displayName: string
  readonly status: OfExtensionStatus | 'unregistered'
  readonly statusReason: string | null
  readonly name: OfLocalizedText
  readonly description: OfLocalizedText
}

export interface OfFeatureDefinition {
  /** Stable machine id. Once released, an id is never reused for another feature. */
  readonly id: string
  readonly stage: OfFeatureStage
  /** The neutral installation default. Operator overrides are stored separately. */
  readonly default: boolean
  readonly scopes: readonly OfFeatureScope[]
  readonly dependsOn: readonly string[]
  readonly requires: OfFeatureRequirements
  readonly owns: OfFeatureOwnership
  /** Present only on feature definitions declared by a registered extension. */
  readonly extension?: OfFeatureExtensionDescriptor
}

export class OfFeatureRegistryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OfFeatureRegistryError'
  }
}

function fail(message: string): never {
  throw new OfFeatureRegistryError(message)
}

function validateStringList(
  value: readonly string[] | undefined,
  field: string,
  featureId: string,
  required = false
): void {
  if (value === undefined) {
    if (required) fail(`feature ${featureId}: ${field} must be an array`)
    return
  }
  if (!Array.isArray(value)) fail(`feature ${featureId}: ${field} must be an array`)
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) {
      fail(`feature ${featureId}: ${field} entries must be non-empty strings`)
    }
  }
}

function validateLocalizedText(
  value: OfLocalizedText | undefined,
  field: string,
  featureId: string
): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`feature ${featureId}: ${field} must be a locale map`)
  }
  const entries = Object.entries(value)
  if (entries.length === 0) fail(`feature ${featureId}: ${field} must not be empty`)
  for (const [locale, text] of entries) {
    if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(locale)) {
      fail(`feature ${featureId}: ${field} locale ${locale} is invalid`)
    }
    if (typeof text !== 'string' || text.length === 0) {
      fail(`feature ${featureId}: ${field}.${locale} must be a non-empty string`)
    }
  }
}

function validateExtensionDescriptor(definition: OfFeatureDefinition, featureId: string): void {
  const extension = definition.extension
  if (!extension || typeof extension !== 'object' || Array.isArray(extension)) {
    fail(`feature ${featureId}: extension must be an object`)
  }
  if (typeof extension.extensionId !== 'string' || extension.extensionId.length === 0) {
    fail(`feature ${featureId}: extension.extensionId must be a non-empty string`)
  }
  if (typeof extension.displayName !== 'string' || extension.displayName.length === 0) {
    fail(`feature ${featureId}: extension.displayName must be a non-empty string`)
  }
  const prefix = `ext.${extension.extensionId}.`
  if (!featureId.startsWith(prefix) || featureId.length === prefix.length) {
    fail(`feature ${featureId}: extension feature id must start with ${prefix}`)
  }
  if (!OF_EXTENSION_FEATURE_STAGES.includes(definition.stage as OfExtensionFeatureStage)) {
    fail(`feature ${featureId}: extension features must be beta or labs`)
  }
  if (definition.default !== false) {
    fail(`feature ${featureId}: extension features must default to false`)
  }
  if (definition.scopes.length !== 1 || definition.scopes[0] !== 'instance') {
    fail(`feature ${featureId}: extension features must be instance-scoped`)
  }
  if (definition.dependsOn.length > 0) {
    fail(`feature ${featureId}: extension features cannot depend on other features`)
  }
  validateLocalizedText(extension.name, 'extension.name', featureId)
  validateLocalizedText(extension.description, 'extension.description', featureId)
  const routePrefix = `/ext/${extension.extensionId}/`
  for (const route of definition.owns.consoleRoutes) {
    if (!route.startsWith(routePrefix)) {
      fail(`feature ${featureId}: console route ${route} must live under ${routePrefix}`)
    }
  }
  if (definition.owns.apiRoutes.length > 0) {
    fail(`feature ${featureId}: extension features cannot own API routes`)
  }
  if (definition.owns.backgroundJobs.length > 0) {
    fail(`feature ${featureId}: extension features cannot own background jobs`)
  }
  if (definition.owns.mcpTools.length > 0) {
    fail(`feature ${featureId}: extension features cannot own MCP tools`)
  }
}

/** Validate a registry before resolution. This is deliberately runtime
 * validation too: definitions are a compatibility boundary, not only literals
 * checked by TypeScript. */
export function validateFeatureDefinitions(definitions: readonly OfFeatureDefinition[]): void {
  if (!Array.isArray(definitions)) fail('feature definitions must be an array')
  const knownCapabilities = new Set<string>(OF_CELL_CAPABILITY_KEYS)
  const byId = new Map<string, OfFeatureDefinition>()
  const apiRouteOwners = new Map<string, string>()
  const backgroundJobOwners = new Map<string, string>()
  const mcpToolOwners = new Map<string, string>()

  for (const [index, definition] of definitions.entries()) {
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
      fail(`feature definition at index ${index} must be an object`)
    }
    const id = definition.id
    if (typeof id !== 'string' || id.length === 0) {
      fail(`feature definition at index ${index}: id must be a non-empty string`)
    }
    if (byId.has(id)) fail(`duplicate feature id: ${id}`)
    byId.set(id, definition)

    if (!OF_FEATURE_STAGES.includes(definition.stage)) {
      fail(`feature ${id}: unknown stage ${String(definition.stage)}`)
    }
    if (
      (definition.stage === 'beta' || definition.stage === 'labs') &&
      definition.default === true
    ) {
      fail(`feature ${id}: beta and labs features cannot default to true`)
    }
    if (typeof definition.default !== 'boolean') fail(`feature ${id}: default must be boolean`)
    if (!Array.isArray(definition.scopes) || definition.scopes.length === 0) {
      fail(`feature ${id}: scopes must be a non-empty array`)
    }
    if (new Set(definition.scopes).size !== definition.scopes.length) {
      fail(`feature ${id}: duplicate scope`)
    }
    for (const scope of definition.scopes) {
      if (!OF_FEATURE_SCOPES.includes(scope)) fail(`feature ${id}: unknown scope ${String(scope)}`)
    }
    if (definition.scopes[0] !== 'instance') {
      fail(`feature ${id}: instance must be the first scope because it is the ceiling`)
    }

    validateStringList(definition.dependsOn, 'dependsOn', id, true)
    if (
      !definition.requires ||
      typeof definition.requires !== 'object' ||
      Array.isArray(definition.requires)
    ) {
      fail(`feature ${id}: requires must be an object`)
    }
    if (
      definition.requires.provisioned !== undefined &&
      (typeof definition.requires.provisioned !== 'string' ||
        definition.requires.provisioned.length === 0)
    ) {
      fail(`feature ${id}: requires.provisioned must be a non-empty string`)
    }
    const capabilities = definition.requires.capabilities
    if (
      capabilities !== undefined &&
      (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities))
    ) {
      fail(`feature ${id}: requires.capabilities must be an object`)
    }
    for (const [field, keys] of [
      ['requires.capabilities.all', capabilities?.all],
      ['requires.capabilities.any', capabilities?.any],
    ] as const) {
      validateStringList(keys, field, id)
      for (const key of keys ?? []) {
        if (!knownCapabilities.has(key)) fail(`feature ${id}: unknown capability key ${key}`)
      }
    }

    if (!definition.owns || typeof definition.owns !== 'object' || Array.isArray(definition.owns)) {
      fail(`feature ${id}: owns must be an object`)
    }
    validateStringList(definition.owns.navItems, 'owns.navItems', id, true)
    validateStringList(definition.owns.consoleRoutes, 'owns.consoleRoutes', id, true)
    validateStringList(definition.owns.apiRoutes, 'owns.apiRoutes', id, true)
    validateStringList(definition.owns.mcpTools, 'owns.mcpTools', id, true)
    for (const route of definition.owns.consoleRoutes) {
      if (!route.startsWith('/')) fail(`feature ${id}: console route ${route} must start with /`)
    }
    for (const route of definition.owns.apiRoutes) {
      if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/\S*$/.test(route)) {
        fail(`feature ${id}: API route ${route} must use "METHOD /template" form`)
      }
      const owner = apiRouteOwners.get(route)
      if (owner) fail(`API route ${route} is owned by both ${owner} and ${id}`)
      apiRouteOwners.set(route, id)
    }
    for (const tool of definition.owns.mcpTools) {
      const owner = mcpToolOwners.get(tool)
      if (owner) fail(`MCP tool ${tool} is owned by both ${owner} and ${id}`)
      mcpToolOwners.set(tool, id)
    }
    if (!Array.isArray(definition.owns.backgroundJobs)) {
      fail(`feature ${id}: owns.backgroundJobs must be an array`)
    }
    for (const job of definition.owns.backgroundJobs) {
      if (!job || typeof job.id !== 'string' || job.id.length === 0) {
        fail(`feature ${id}: background job ids must be non-empty strings`)
      }
      if (!OF_FEATURE_WHEN_OFF.includes(job.whenOff)) {
        fail(`feature ${id}: background job ${job.id} has unknown whenOff`)
      }
      const owner = backgroundJobOwners.get(job.id)
      if (owner) fail(`background job ${job.id} is owned by both ${owner} and ${id}`)
      backgroundJobOwners.set(job.id, id)
    }
    if (definition.extension !== undefined) validateExtensionDescriptor(definition, id)
  }

  for (const definition of definitions) {
    for (const dependency of definition.dependsOn) {
      if (!byId.has(dependency)) {
        fail(`feature ${definition.id}: unknown dependsOn feature ${dependency}`)
      }
    }
  }

  const state = new Map<string, 'visiting' | 'done'>()
  const visit = (id: string, stack: readonly string[]): void => {
    if (state.get(id) === 'done') return
    if (state.get(id) === 'visiting') {
      const start = stack.indexOf(id)
      fail(`feature dependency cycle: ${[...stack.slice(start), id].join(' -> ')}`)
    }
    state.set(id, 'visiting')
    const definition = byId.get(id)!
    for (const dependency of definition.dependsOn) visit(dependency, [...stack, id])
    state.set(id, 'done')
  }
  for (const definition of definitions) visit(definition.id, [])
}

function owns(ownership: Partial<OfFeatureOwnership>): OfFeatureOwnership {
  return {
    navItems: ownership.navItems ?? [],
    consoleRoutes: ownership.consoleRoutes ?? [],
    apiRoutes: ownership.apiRoutes ?? [],
    backgroundJobs: ownership.backgroundJobs ?? [],
    mcpTools: ownership.mcpTools ?? [],
  }
}

export interface OfExtensionFeatureDeclaration {
  /** Local feature name inside the extension manifest. */
  readonly id: string
  readonly stage: OfExtensionFeatureStage
  readonly name: OfLocalizedText
  readonly description: OfLocalizedText
  readonly navItems: readonly string[]
  readonly consoleRoutes: readonly string[]
}

export interface OfExtensionDefinitionSource {
  readonly id: string
  readonly displayName: string
  readonly features: readonly OfExtensionFeatureDeclaration[]
}

export function extensionFeatureId(extensionId: string, name: string): string {
  return `ext.${extensionId}.${name}`
}

function extensionFeatureLocalName(extensionId: string, id: string): string {
  const prefix = `ext.${extensionId}.`
  return id.startsWith(prefix) ? id.slice(prefix.length) : id
}

/** Build registry definitions for the manifest-declared features of all
 * registered extensions. Extension features are instance-scoped, default off
 * and limited to beta or labs stage in v1. */
export function extensionFeatureDefinitions(
  extensions: readonly OfExtensionDefinitionSource[]
): OfFeatureDefinition[] {
  const definitions: OfFeatureDefinition[] = []
  for (const extension of extensions) {
    for (const feature of extension.features) {
      definitions.push({
        id: extensionFeatureId(extension.id, extensionFeatureLocalName(extension.id, feature.id)),
        stage: feature.stage,
        default: false,
        scopes: ['instance'],
        dependsOn: [],
        requires: {},
        owns: owns({
          navItems: feature.navItems,
          consoleRoutes: feature.consoleRoutes,
        }),
        extension: {
          extensionId: extension.id,
          displayName: extension.displayName,
          name: feature.name,
          description: feature.description,
        },
      })
    }
  }
  return definitions
}

/**
 * Phase-1 optional features. Every entry is stable and defaults on; effective
 * availability is still constrained by provisioning, cell capabilities and
 * dependencies. The API inventory names surfaces exclusive to each feature;
 * shared worker deployment, publication, audit, operations and mixed
 * worker/app inventory or credential routes stay outside this registry until
 * their consumers adopt it.
 */
export const OF_FEATURE_DEFINITIONS = [
  {
    id: 'apps',
    stage: 'stable',
    default: true,
    scopes: ['instance'],
    dependsOn: [],
    requires: { capabilities: { all: ['standaloneContainers'] } },
    owns: owns({
      navItems: ['Apps', 'Projects'],
      consoleRoutes: [
        '/apps',
        '/apps/new',
        '/apps/registry-credentials',
        '/apps/:name',
        '/apps/:name/services',
        '/apps/:name/deployments',
        '/apps/:name/metrics',
        '/apps/:name/logs',
        '/apps/:name/variables',
        '/apps/:name/domains',
        '/apps/:name/security',
        '/apps/:name/volumes',
        '/apps/:name/migration',
        '/apps/:name/settings',
        '/projects',
        '/projects/:project',
      ],
      apiRoutes: [
        'GET /api/v1/cells/:cellId/teams/:teamId/container-templates',
        'GET /api/v1/cells/:cellId/teams/:teamId/app-catalog',
        'GET /api/v1/cells/:cellId/teams/:teamId/app-catalog/:templateId',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers',
        'POST /api/v1/cells/:cellId/teams/:teamId/compose/import',
        'POST /api/v1/cells/:cellId/teams/:teamId/compose/deploy',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name',
        'PATCH /api/v1/cells/:cellId/teams/:teamId/containers/:name',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/restart',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/stop',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/start',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/logs',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/metrics',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/volumes',
        'POST /api/v1/cells/:cellId/teams/:teamId/container-stacks/:stackId/shared-values/:valueId/rotate',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/deploy-hook',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/deploy-hooks',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/deploy-hooks',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name/deploy-hooks/:hookId',
        'POST /api/v1/deploy-hooks/containers/:hookId/:secret/trigger',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/rollback/:deploymentId/plan',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/rollback',
        'PUT /api/v1/cells/:cellId/teams/:teamId/containers/:name/rollback-settings',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/exec',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/exec',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/exec/:execId',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/vars',
        'PUT /api/v1/cells/:cellId/teams/:teamId/containers/:name/vars',
        'PUT /api/v1/cells/:cellId/teams/:teamId/containers/:name/vars/:key',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name/vars/:key',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/secrets',
        'PUT /api/v1/cells/:cellId/teams/:teamId/containers/:name/secrets',
        'PUT /api/v1/cells/:cellId/teams/:teamId/containers/:name/secrets/:key',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name/secrets/:key',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/secrets/:key/reveal',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/postgres-tls-ca',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/domains',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/domains',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/domains/:hostname/verify',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/domains/:hostname/domain-connect',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/hostnames/:hostname/domain-connect',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/domains/:hostname/tls-check',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name/domains/:hostname',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/public-ports',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/public-ports',
        'PATCH /api/v1/cells/:cellId/teams/:teamId/containers/:name/public-ports/:portName',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name/public-ports/:portName',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/migrations',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/migrations/:migrationId',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/migrations/:migrationId/confirm-cutover',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/migrations/:migrationId/rollback',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/move',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/restore-elsewhere',
        'GET /api/v1/teams/:teamId/projects',
        'POST /api/v1/teams/:teamId/projects',
        'GET /api/v1/teams/:teamId/projects/:project',
        'PATCH /api/v1/teams/:teamId/projects/:project',
        'DELETE /api/v1/teams/:teamId/projects/:project',
        'GET /api/v1/teams/:teamId/projects/:project/environments',
        'POST /api/v1/teams/:teamId/projects/:project/environments',
        'GET /api/v1/teams/:teamId/projects/:project/environments/:env',
        'PATCH /api/v1/teams/:teamId/projects/:project/environments/:env',
        'DELETE /api/v1/teams/:teamId/projects/:project/environments/:env',
        'GET /api/v1/teams/:teamId/projects/:project/environments/:env/graph',
      ],
      backgroundJobs: [
        { id: 'container-migration-reconcile', whenOff: 'continue' },
        { id: 'postgres-tls-rotation', whenOff: 'continue' },
      ],
    }),
  },
  {
    id: 'workerContainers',
    stage: 'stable',
    default: true,
    scopes: ['instance'],
    dependsOn: [],
    requires: { capabilities: { all: ['containers'] } },
    owns: owns({
      consoleRoutes: ['/workers/:name/containers', '/containers/:path*'],
      apiRoutes: ['GET /api/v1/cells/:cellId/containers/:className'],
    }),
  },
  {
    id: 'imageBuilds',
    stage: 'stable',
    default: true,
    scopes: ['instance'],
    dependsOn: ['apps'],
    requires: { provisioned: 'imageBuildPipeline' },
    owns: owns({
      apiRoutes: [
        'GET /api/v1/image-builds/settings',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/uploads',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/uploads/:uploadId/detection-preview',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/cancel',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/dockerfile',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/build-environment',
        'PUT /api/v1/cells/:cellId/teams/:teamId/containers/:name/build-environment',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name/build-environment/:variableName',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/logs',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/logs/:attempt/:stage',
      ],
      backgroundJobs: [{ id: 'image-build-queue-metrics', whenOff: 'pause' }],
    }),
  },
  {
    id: 'gitDeploy',
    stage: 'stable',
    default: true,
    scopes: ['instance'],
    dependsOn: [],
    requires: { provisioned: 'gitDeploymentPipeline' },
    owns: owns({
      apiRoutes: [
        'GET /api/v1/git-deploy/available-installations',
        'GET /api/v1/git-deploy/installations/:installationId/catalog',
        'GET /api/v1/git-deploy/connections',
        'POST /api/v1/git-deploy/connections',
        'GET /api/v1/git-deploy/connections/:connectionId',
        'PATCH /api/v1/git-deploy/connections/:connectionId',
        'DELETE /api/v1/git-deploy/connections/:connectionId',
        'GET /api/v1/git-deploy/installations',
        'PUT /api/v1/git-deploy/installations/:installationId',
        'GET /api/v1/git-deploy/installations/:installationId',
        'DELETE /api/v1/git-deploy/installations/:installationId',
        'GET /api/v1/git-deploy/github-app',
        'POST /api/v1/git-deploy/github-app/manifest',
        'GET /api/v1/git-deploy/github-app/manifest/callback',
        'POST /api/v1/git-deploy/github-app/connect',
        'PUT /api/v1/git-deploy/github-app/:appId/key',
        'POST /api/v1/git-deploy/github-app/installations/start',
        'GET /api/v1/git-deploy/github-app/install/callback',
        'GET /api/v1/cells/:cellId/git-deploy/bindings',
        'GET /api/v1/cells/:cellId/teams/:teamId/git-deploy/detection-preview',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/build-environment',
        'PUT /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/build-environment',
        'PUT /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/binding',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/binding',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/binding',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/jobs',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/jobs/:jobId',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/jobs/:jobId/logs',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/jobs/:jobId/logs/:attempt/:stage',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/redeploy',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/jobs/:jobId/cancel',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/git-deploy/installations',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/git-deploy/installations/:installationId/catalog',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/git-deploy/installations/:installationId/detection-preview',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/binding',
        'PUT /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/binding',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/binding',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/redeploy',
        'POST /api/integrations/github/webhook',
        'POST /api/integrations/gitlab/webhook/:connectionId',
        'POST /api/integrations/gitea/webhook/:connectionId',
      ],
    }),
  },
  {
    id: 'previews',
    stage: 'stable',
    default: true,
    scopes: ['instance'],
    dependsOn: [],
    requires: {},
    owns: owns({
      apiRoutes: [
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews/:previewId',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews/:previewId/link',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews/:previewId',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/versions/:versionId/preview',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/preview-settings',
        'PUT /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/preview-settings',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/previews',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/previews/:previewId',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/previews/:previewId/link',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/previews/:previewId/approve',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/previews/:previewId',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/preview-settings',
        'PUT /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/preview-settings',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/previews',
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/previews/:previewId',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/previews/:previewId/link',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/previews/:previewId/approve',
        'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/previews/:previewId/resume',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/previews/:previewId',
      ],
      backgroundJobs: [{ id: 'preview-sweep', whenOff: 'continue' }],
    }),
  },
  {
    id: 'browserRun',
    stage: 'stable',
    default: true,
    scopes: ['instance'],
    dependsOn: [],
    requires: { capabilities: { all: ['browser'] } },
    owns: owns({
      navItems: ['BrowserRun'],
      consoleRoutes: ['/browser-run'],
      apiRoutes: [
        'GET /api/v1/cells/:cellId/browser-run',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/browser-binding',
        'POST /api/v1/cells/:cellId/teams/:teamId/browser-run/runner',
        'GET /api/v1/cells/:cellId/teams/:teamId/browser-run/runs',
        'GET /api/v1/cells/:cellId/teams/:teamId/browser-run/runs/:opId/artifact',
        'POST /api/v1/cells/:cellId/teams/:teamId/browser-run/quick-actions/:action',
      ],
    }),
  },
  {
    id: 'analytics',
    stage: 'stable',
    default: true,
    scopes: ['instance'],
    dependsOn: [],
    requires: { capabilities: { all: ['analyticsEngine'] } },
    owns: owns({
      navItems: ['Analytics'],
      consoleRoutes: ['/observability/analytics', '/workers/:name/analytics'],
      apiRoutes: [
        'POST /api/v1/cells/:cellId/analytics/query',
        'GET /api/v1/cells/:cellId/analytics/datasets',
        'GET /api/v1/cells/:cellId/analytics/ops/:opId',
        'GET /api/v1/cells/:cellId/analytics/ops',
        'GET /api/v1/teams/:teamId/analytics',
        'GET /api/v1/teams/:teamId/analytics/settings',
        'PUT /api/v1/teams/:teamId/analytics/settings',
      ],
    }),
  },
  {
    id: 'mcp',
    stage: 'stable',
    default: true,
    scopes: ['instance'],
    dependsOn: [],
    requires: {},
    owns: owns({
      apiRoutes: [
        'GET /.well-known/oauth-protected-resource/mcp',
        'GET /.well-known/oauth-protected-resource',
        'GET /.well-known/oauth-authorization-server',
        'GET /.well-known/openid-configuration',
        'POST /oauth/register',
        'GET /oauth/authorize',
        'POST /oauth/authorize',
        'POST /oauth/token',
        'POST /oauth/revoke',
        'OPTIONS /mcp',
        'GET /mcp',
        'DELETE /mcp',
        'POST /mcp',
      ],
      mcpTools: ['search', 'execute', 'access-request'],
    }),
  },
  {
    id: 'extensions',
    stage: 'stable',
    default: true,
    scopes: ['instance'],
    dependsOn: [],
    requires: {},
    owns: owns({
      navItems: ['Extension:*'],
      consoleRoutes: ['/ext/:path*'],
      apiRoutes: ['GET /api/v1/extensions/nav'],
    }),
  },

  {
    id: 'queues',
    stage: 'stable',
    default: true,
    scopes: ['instance', 'team'],
    dependsOn: [],
    requires: {},
    owns: owns({
      navItems: ['Queues'],
      consoleRoutes: ['/queues', '/queues/:name'],
      apiRoutes: [
        'GET /api/v1/cells/:cellId/queues',
        'POST /api/v1/cells/:cellId/queues',
        'PATCH /api/v1/cells/:cellId/queues/:queueId',
        'POST /api/v1/cells/:cellId/queues/:queueId/messages',
        'POST /api/v1/cells/:cellId/queues/:queueId/consumer/http',
        'POST /api/v1/cells/:cellId/queues/:queueId/messages/pull',
        'POST /api/v1/cells/:cellId/queues/:queueId/messages/ack',
        'DELETE /api/v1/cells/:cellId/queues/:queueId',
        'GET /api/v1/cells/:cellId/queues/:queueId/stats',
      ],
    }),
  },
  {
    id: 'hyperdrive',
    stage: 'stable',
    default: true,
    scopes: ['instance', 'team'],
    dependsOn: [],
    requires: {},
    owns: owns({
      navItems: ['Hyperdrive'],
      consoleRoutes: ['/hyperdrive', '/hyperdrive/:name'],
      apiRoutes: [
        'GET /api/v1/cells/:cellId/hyperdrive',
        'POST /api/v1/cells/:cellId/hyperdrive',
        'GET /api/v1/cells/:cellId/hyperdrive/:hyperdriveId',
        'DELETE /api/v1/cells/:cellId/hyperdrive/:hyperdriveId',
        'PUT /api/v1/cells/:cellId/hyperdrive/:hyperdriveId/credential',
        'PUT /api/v1/cells/:cellId/hyperdrive/:hyperdriveId/connection',
        'GET /api/v1/cells/:cellId/hyperdrive/:hyperdriveId/workers',
        'GET /api/v1/cells/:cellId/hyperdrive/:hyperdriveId/binding',
      ],
    }),
  },
  {
    id: 'workflows',
    stage: 'stable',
    default: true,
    scopes: ['instance', 'team'],
    dependsOn: [],
    requires: {},
    owns: owns({
      navItems: ['Workflows'],
      consoleRoutes: ['/workflows', '/workflows/:name'],
      apiRoutes: [
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows/:workflowName',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows/:workflowName/ops',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows/:workflowName/instances',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows/:workflowName/ops',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows/:workflowName/stats',
        'GET /api/v1/cells/:cellId/workflows/:name/instances',
      ],
    }),
  },
  {
    id: 'durableObjects',
    stage: 'stable',
    default: true,
    scopes: ['instance', 'team'],
    dependsOn: [],
    requires: {},
    owns: owns({
      navItems: ['DurableObjects'],
      consoleRoutes: ['/durable-objects', '/durable-objects/:class', '/do-alarms'],
      apiRoutes: [
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-objects',
        'GET /api/v1/cells/:cellId/durable-object-classes',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes/:className',
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes/migrations',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes/migrations/preview',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes/migrations',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes/:className/pre-deploy-snapshots',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes/:className/pre-deploy-restore',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-objects/:className/exports',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-objects/:className/exports/:opId/download-url',
        'GET /api/v1/cells/:cellId/do-alarms',
        'GET /api/v1/cells/:cellId/durable-objects/:className/stats',
        'GET /api/v1/cells/:cellId/durable-objects/:className/instances',
      ],
    }),
  },
  {
    id: 'r2PublicAccess',
    stage: 'stable',
    default: true,
    scopes: ['instance', 'team'],
    dependsOn: [],
    requires: {},
    owns: owns({
      apiRoutes: [
        'PUT /api/v1/cells/:cellId/r2/buckets/:bucketName/public-access',
        'POST /api/v1/cells/:cellId/r2/buckets/:bucketName/domains',
        'POST /api/v1/cells/:cellId/r2/buckets/:bucketName/domains/:hostname/verify',
        'DELETE /api/v1/cells/:cellId/r2/buckets/:bucketName/domains/:hostname',
      ],
      backgroundJobs: [{ id: 'r2-public-domain-verification-sweep', whenOff: 'pause' }],
    }),
  },
  {
    id: 'd1TimeTravel',
    stage: 'stable',
    default: true,
    scopes: ['instance', 'team'],
    dependsOn: [],
    requires: {},
    owns: owns({
      apiRoutes: ['POST /api/v1/cells/:cellId/d1/databases/:databaseId/time-travel'],
    }),
  },
  {
    // Inbound TCP for Workers: a public port on the cell hands accepted
    // connections to the worker's `connect(socket)` handler. Off by default
    // and opened per team; turning it off drops every route from the
    // published snapshot, so the cells close the listeners.
    id: 'tcpIngress',
    stage: 'labs',
    default: false,
    scopes: ['instance', 'team'],
    dependsOn: [],
    requires: { capabilities: { all: ['tcpIngress'] } },
    owns: owns({
      consoleRoutes: ['/workers/:name/tcp'],
      apiRoutes: [
        'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/tcp-routes',
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/tcp-routes',
        'PATCH /api/v1/cells/:cellId/teams/:teamId/workers/:name/tcp-routes/:port',
        'DELETE /api/v1/cells/:cellId/teams/:teamId/workers/:name/tcp-routes/:port',
      ],
    }),
  },
] as const satisfies readonly OfFeatureDefinition[]

validateFeatureDefinitions(OF_FEATURE_DEFINITIONS)

export type OfFeatureId = (typeof OF_FEATURE_DEFINITIONS)[number]['id']

export type OfFeatureUnavailableReason =
  | { readonly code: 'not_installed'; readonly check: string }
  | {
      readonly code: 'capability_missing'
      readonly missingKeys: readonly OfCellCapabilityKey[]
      readonly cells: readonly string[]
    }
  | { readonly code: 'dependency_off'; readonly featureIds: readonly string[] }
  | { readonly code: 'capability_unknown'; readonly cells: readonly string[] }
  | { readonly code: 'extension_missing' }

export interface OfFeatureState {
  readonly status: 'on' | 'off' | 'unavailable'
  readonly reason?: OfFeatureUnavailableReason
  readonly overridden: boolean
  readonly default: boolean
  readonly stage: OfFeatureStage
  /** Extension metadata, present for extension-declared features. */
  readonly extension?: OfFeatureExtensionState
}

export interface OfFeatureCellCapabilityInput {
  readonly id: string
  /** Null/undefined means the plane has no capability answer for this cell yet. */
  readonly capabilities: Partial<Record<OfCellCapabilityKey, boolean>> | null | undefined
}

export interface ResolveOfFeaturesInput {
  readonly definitions: readonly OfFeatureDefinition[]
  /** Stored instance overrides. Rows for unknown feature ids are ignored so an
   *  older control plane tolerates rows written by a newer one. */
  readonly overrides?: Readonly<Record<string, boolean>>
  /** Named provisioning check results; exactly true means installed. */
  readonly provisioning?: Readonly<Record<string, boolean>>
  readonly cells?: readonly OfFeatureCellCapabilityInput[]
  /** Registered extension health. Missing entries resolve as unregistered. */
  readonly extensions?: readonly OfExtensionAvailability[]
}

function ownEntry(record: Readonly<Record<string, boolean>> | undefined, key: string): unknown {
  return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
}

function capabilityRequirementKeys(
  requirement: OfFeatureCapabilityRequirement
): readonly OfCellCapabilityKey[] {
  const out: OfCellCapabilityKey[] = []
  for (const key of [...(requirement.all ?? []), ...(requirement.any ?? [])]) {
    if (!out.includes(key)) out.push(key)
  }
  return out
}

function capabilityFailure(
  requirement: OfFeatureCapabilityRequirement,
  cells: readonly OfFeatureCellCapabilityInput[]
): OfFeatureUnavailableReason | undefined {
  const all = requirement.all ?? []
  const any = requirement.any ?? []
  if (all.length === 0 && any.length === 0) return undefined

  const missingKeys = new Set<OfCellCapabilityKey>()
  const missingCells = new Set<string>()
  const unknownCells: string[] = []
  let satisfied = false

  for (const cell of cells) {
    const capabilities = cell.capabilities
    if (!capabilities) {
      unknownCells.push(cell.id)
      continue
    }
    const allPresent = all.every((key) => capabilities[key] === true)
    const anyPresent = any.length === 0 || any.some((key) => capabilities[key] === true)
    if (allPresent && anyPresent) {
      satisfied = true
      continue
    }
    missingCells.add(cell.id)
    for (const key of all) if (capabilities[key] !== true) missingKeys.add(key)
    if (!anyPresent) for (const key of any) missingKeys.add(key)
  }

  if (satisfied) return undefined
  if (cells.length === 0) return { code: 'capability_unknown', cells: [] }
  if (unknownCells.length > 0) return { code: 'capability_unknown', cells: unknownCells }
  const orderedKeys = capabilityRequirementKeys(requirement).filter((key) => missingKeys.has(key))
  return {
    code: 'capability_missing',
    missingKeys: orderedKeys,
    cells: [...missingCells],
  }
}

/** Resolve every known feature id to its effective state. Unknown override
 * rows never appear in the result and never make resolution fail. */
export function resolveFeatureStates(
  input: ResolveOfFeaturesInput
): Record<string, OfFeatureState> {
  validateFeatureDefinitions(input.definitions)
  const byId = new Map(input.definitions.map((definition) => [definition.id, definition]))
  const states = new Map<string, OfFeatureState>()
  const cells = input.cells ?? []
  const extensionAvailability = new Map(
    (input.extensions ?? []).map((extension) => [extension.id, extension])
  )

  const resolveOne = (definition: OfFeatureDefinition): OfFeatureState => {
    const memo = states.get(definition.id)
    if (memo) return memo

    const override = ownEntry(input.overrides, definition.id)
    const overridden = typeof override === 'boolean'
    const enabled = overridden ? override : definition.default
    const descriptor = definition.extension
    const availability = descriptor ? extensionAvailability.get(descriptor.extensionId) : undefined
    const extension: OfFeatureExtensionState | undefined = descriptor
      ? {
          id: descriptor.extensionId,
          displayName: descriptor.displayName,
          status: availability?.status ?? 'unregistered',
          statusReason: availability?.statusReason ?? null,
          name: descriptor.name,
          description: descriptor.description,
        }
      : undefined
    const base = {
      overridden,
      default: definition.default,
      stage: definition.stage,
      ...(extension ? { extension } : {}),
    }
    const finish = (state: OfFeatureState): OfFeatureState => {
      states.set(definition.id, state)
      return state
    }

    if (!enabled) return finish({ ...base, status: 'off' })

    if (extension) {
      if (extension.status === 'unregistered') {
        return finish({
          ...base,
          status: 'unavailable',
          reason: { code: 'extension_missing' },
        })
      }
      if (extension.status === 'offline' || extension.status === 'unhealthy') {
        return finish({
          ...base,
          status: 'unavailable',
          reason: { code: 'extension_missing' },
        })
      }
      return finish({ ...base, status: 'on' })
    }

    const blockedDependencies = definition.dependsOn.filter((dependency) => {
      const dependencyDefinition = byId.get(dependency)!
      return resolveOne(dependencyDefinition).status !== 'on'
    })
    if (blockedDependencies.length > 0) {
      return finish({
        ...base,
        status: 'unavailable',
        reason: { code: 'dependency_off', featureIds: blockedDependencies },
      })
    }

    const provisioningCheck = definition.requires.provisioned
    if (provisioningCheck && ownEntry(input.provisioning, provisioningCheck) !== true) {
      return finish({
        ...base,
        status: 'unavailable',
        reason: { code: 'not_installed', check: provisioningCheck },
      })
    }

    if (definition.requires.capabilities) {
      const failure = capabilityFailure(definition.requires.capabilities, cells)
      if (failure) return finish({ ...base, status: 'unavailable', reason: failure })
    }

    return finish({ ...base, status: 'on' })
  }

  for (const definition of input.definitions) resolveOne(definition)
  return Object.fromEntries(states)
}

export interface ResolveOfTeamFeaturesInput extends ResolveOfFeaturesInput {
  /** Stored overrides for one team. Rows for unknown feature ids are ignored
   *  exactly like instance rows for unknown ids. */
  readonly teamOverrides?: Readonly<Record<string, boolean>>
}

/** Resolve the effective state inside one team. The instance result is the
 * ceiling: instance `off` and `unavailable` pass through unchanged no matter
 * what the team row says. When the instance is on, a team override wins over
 * the registry default. Dependencies are re-resolved inside that ceiling: a
 * feature whose direct dependency is not on for the team is unavailable with
 * `dependency_off`. Instance-only dependency nodes have no team override, but
 * their own dependencies still propagate a team-effective block. Beta and
 * labs entries cannot default on, so their instance enable is the
 * administrator's opt-in permission and each team still needs its own `true`
 * row before the feature turns on there. */
export function resolveTeamFeatureStates(
  input: ResolveOfTeamFeaturesInput
): Record<string, OfFeatureState> {
  const instanceStates = resolveFeatureStates(input)
  const byId = new Map(input.definitions.map((definition) => [definition.id, definition]))
  const effectiveStates = new Map<string, OfFeatureState>()

  const resolveOne = (definition: OfFeatureDefinition): OfFeatureState => {
    const memo = effectiveStates.get(definition.id)
    if (memo) return memo

    const instance = instanceStates[definition.id]!
    const teamScoped = definition.scopes.includes('team')
    const override = teamScoped ? ownEntry(input.teamOverrides, definition.id) : undefined
    const overridden = teamScoped ? typeof override === 'boolean' : instance.overridden
    const finish = (state: OfFeatureState): OfFeatureState => {
      effectiveStates.set(definition.id, state)
      return state
    }

    if (instance.status !== 'on') {
      return finish(teamScoped ? { ...instance, overridden } : instance)
    }

    const enabled = teamScoped ? (overridden ? override : definition.default) : true
    const base = { overridden, default: definition.default, stage: definition.stage }
    if (!enabled) return finish({ ...base, status: 'off' })

    const blockedDependencies = definition.dependsOn.filter((dependency) => {
      const dependencyDefinition = byId.get(dependency)!
      return resolveOne(dependencyDefinition).status !== 'on'
    })
    if (blockedDependencies.length > 0) {
      return finish({
        ...base,
        status: 'unavailable',
        reason: { code: 'dependency_off', featureIds: blockedDependencies },
      })
    }

    return finish({ ...base, status: 'on' })
  }

  const states: Record<string, OfFeatureState> = {}
  for (const definition of input.definitions) {
    if (definition.scopes.includes('team')) states[definition.id] = resolveOne(definition)
  }
  return states
}
