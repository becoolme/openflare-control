/**
 * Preview deployment restrictions for artifact capability declarations
 * (workflows, hostnames, Flagship apps and Durable Object targets).
 */
import { OfControlError } from 'openflare-control'

export interface PreviewHostnameDeclarations {
  hostnames?: readonly unknown[]
  routeHostnames?: readonly unknown[]
  customDomains?: readonly unknown[]
}

export interface PreviewDeploymentDeclarations {
  workflows?: readonly unknown[]
  flagshipApps?: readonly unknown[]
  hostnames?: PreviewHostnameDeclarations | null
}

export interface PreviewResolveDeclarations extends PreviewDeploymentDeclarations {
  durableObjectBindings?: readonly unknown[]
  durableObjectMigrations?: readonly unknown[]
}

/**
 * Binding types a preview Worker may always carry: configuration that comes
 * from the preview itself (vars, preview secrets, its own assets and Durable
 * Objects) or that touches no shared state. Everything else (KV, R2, D1,
 * queues, service bindings, email, ...) could reach production data and needs
 * the project's explicit `allowResourceBindings` opt-in.
 */
export const PREVIEW_SAFE_BINDING_TYPES: ReadonlySet<string> = new Set([
  'VAR',
  'SECRET',
  'ASSETS',
  'DO',
  'RATELIMIT',
  'WORKER_LOADER',
  'UNSAFE_EVAL',
])

/** Artifact binding families the resolver may translate for a preview. */
export const PREVIEW_SAFE_RESOLVE_FAMILIES: ReadonlySet<string> = new Set([
  'ratelimit',
  'workerLoaders',
  'unsafeEvals',
  'versionMetadata',
])

export interface PreviewDeployPolicy {
  live: boolean
  allowResourceBindings: boolean
}

function previewDenied(message: string): never {
  throw new OfControlError(409, message, 'OF_PREVIEW_BINDING_DENIED')
}

const nonEmpty = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.length > 0
    : value !== null && typeof value === 'object' && Object.keys(value).length > 0

function hostnamesDeclared(hostnames: PreviewHostnameDeclarations | null | undefined): boolean {
  return Boolean(
    hostnames &&
    (nonEmpty(hostnames.hostnames) ||
      nonEmpty(hostnames.routeHostnames) ||
      nonEmpty(hostnames.customDomains))
  )
}

function previewDeploymentDenial(
  deployment: PreviewDeploymentDeclarations | undefined
): string | null {
  if (nonEmpty(deployment?.workflows)) return 'preview deployments cannot declare workflows'
  if (nonEmpty(deployment?.flagshipApps)) {
    return 'preview deployments cannot define Flagship apps'
  }
  if (hostnamesDeclared(deployment?.hostnames)) {
    return 'preview deployments cannot claim hostnames'
  }
  return null
}

function previewResolveDenial(
  body: PreviewResolveDeclarations,
  workerName?: string
): string | null {
  if (nonEmpty(body.workflows)) return 'preview deployments cannot declare workflows'
  if (nonEmpty(body.flagshipApps)) return 'preview deployments cannot define Flagship apps'
  if (hostnamesDeclared(body.hostnames)) return 'preview deployments cannot claim hostnames'
  for (const entry of body.durableObjectBindings ?? []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const scriptName = (entry as { scriptName?: unknown }).scriptName
    if (typeof scriptName === 'string' && scriptName.length > 0 && scriptName !== workerName) {
      return `preview deployments cannot bind Durable Object classes from worker '${scriptName}'`
    }
  }
  return null
}

/**
 * Deploy-time gate for a preview Worker version. Crons, queue/tail consumers,
 * containers, workflows, hostnames and Flagship app declarations are refused
 * outright; resource bindings need the project opt-in; a Durable Object
 * binding may only point at the preview's own classes.
 */
export function assertPreviewVersionAllowed(
  policy: PreviewDeployPolicy | null,
  workerId: string,
  version: {
    bindings: readonly { type: string; name: string; resourceId?: unknown }[]
    crons?: readonly unknown[]
    queueConsumers?: readonly unknown[]
    tailConsumers?: readonly unknown[]
    streamingTailConsumers?: readonly unknown[]
    containers?: readonly unknown[]
  },
  deployment?: PreviewDeploymentDeclarations
): void {
  if (!policy) return
  if (!policy.live) previewDenied('preview has been closed; refusing to deploy')
  if (nonEmpty(version.crons)) previewDenied('preview deployments cannot declare cron triggers')
  if (nonEmpty(version.queueConsumers) || nonEmpty(version.tailConsumers)) {
    previewDenied('preview deployments cannot consume queues or tail other Workers')
  }
  if (nonEmpty(version.streamingTailConsumers)) {
    previewDenied('preview deployments cannot consume queues or tail other Workers')
  }
  if (nonEmpty(version.containers)) previewDenied('preview deployments cannot run containers')
  const declarationDenial = previewDeploymentDenial(deployment)
  if (declarationDenial) previewDenied(declarationDenial)
  for (const binding of version.bindings) {
    if (binding.type === 'DO') {
      const target = typeof binding.resourceId === 'string' ? binding.resourceId : ''
      const sep = target.lastIndexOf(':')
      if (sep <= 0 || target.slice(0, sep) !== workerId) {
        previewDenied(
          `preview Durable Object binding ${binding.name} must reference the preview's own classes`
        )
      }
      continue
    }
    if (PREVIEW_SAFE_BINDING_TYPES.has(binding.type) || policy.allowResourceBindings) continue
    previewDenied(
      `preview deployments cannot bind ${binding.type} resources (${binding.name}); enable allowResourceBindings in the project's preview settings to opt in`
    )
  }
}

/** Resolve-time gate: refuse before any named resource is looked up or created. */
export function assertPreviewResolveAllowed(
  policy: PreviewDeployPolicy | null,
  body: {
    bindings: Record<string, unknown>
    queueConsumers: readonly unknown[]
    tailConsumers: readonly unknown[]
    streamingTailConsumers: readonly unknown[]
  } & PreviewResolveDeclarations,
  workerName?: string
): void {
  if (!policy) return
  if (!policy.live) previewDenied('preview has been closed; refusing to resolve resources')
  if (
    nonEmpty(body.queueConsumers) ||
    nonEmpty(body.tailConsumers) ||
    nonEmpty(body.streamingTailConsumers)
  ) {
    previewDenied('preview deployments cannot consume queues or tail other Workers')
  }
  const declarationDenial = previewResolveDenial(body, workerName)
  if (declarationDenial) previewDenied(declarationDenial)
  if (policy.allowResourceBindings) return
  for (const [family, value] of Object.entries(body.bindings)) {
    if (PREVIEW_SAFE_RESOLVE_FAMILIES.has(family) || !nonEmpty(value)) continue
    previewDenied(
      `preview deployments cannot bind '${family}' resources; enable allowResourceBindings in the project's preview settings to opt in`
    )
  }
}
