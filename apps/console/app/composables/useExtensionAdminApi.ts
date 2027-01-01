/** Extension lifecycle calls to the plane registry and the internal updater
 *  sidecar. Kept separate from useConsoleApi so extension administration owns
 *  its own wire types without growing the shared API client. */
import { consoleApi, type UpdateJob } from './useConsoleApi'

export interface ExtensionOperationJob extends Omit<UpdateJob, 'kind' | 'log'> {
  kind?: string
  extension?: {
    action?: 'install' | 'upgrade' | 'remove'
    id?: string
    image?: string
    scopes?: string[]
    envKeys?: string[]
    purge?: boolean
  } | null
  log?: string[]
}

/** Plane registry row from `GET /api/v1/system/extensions`. */
export interface RegisteredExtension {
  id: string
  displayName: string
  version: string
  extensionApi: number
  identityKeyId: string | null
  status: 'healthy' | 'degraded' | 'unhealthy' | 'offline'
  statusReason: string | null
  registeredAt: string
  lastSeenAt: string | null
  lastHeartbeatAt: string | null
}

/** Updater install record from `GET /v1/extensions`. */
export interface InstalledExtension {
  id: string
  image: string
  version: string | null
  scopes: string[]
  service: string
  installedAt: string | null
  updatedAt: string | null
  cleanupPending: string | null
}

export interface ExtensionRegistryAuth {
  username: string
  password: string
  server?: string
}

export interface ExtensionInstallInput {
  id: string
  image: string
  scopes: string[]
  env?: Record<string, string>
  registryAuth?: ExtensionRegistryAuth
}

export interface ExtensionUpgradeInput {
  id: string
  image: string
  registryAuth?: ExtensionRegistryAuth
}

export async function apiExtensionRegistry() {
  const extensions: RegisteredExtension[] = []
  let cursor: string | null = null
  for (let page = 0; page < 100; page++) {
    const query = new URLSearchParams({ limit: '500' })
    if (cursor) query.set('cursor', cursor)
    const data = await consoleApi<{
      extensions: RegisteredExtension[]
      hasMore: boolean
      nextCursor: string | null
    }>(`/api/v1/system/extensions?${query}`)
    if (Array.isArray(data.extensions)) extensions.push(...data.extensions)
    cursor = data.hasMore ? data.nextCursor : null
    if (!cursor) break
  }
  return { extensions }
}

export function apiInstalledExtensions() {
  return consoleApi<{
    extensions: InstalledExtension[]
    job: ExtensionOperationJob | null
  }>('/api/update/extensions')
}

export function apiInstallExtension(input: ExtensionInstallInput) {
  return consoleApi<{ job: ExtensionOperationJob }>('/api/update/extensions/install', {
    method: 'POST',
    body: input,
  })
}

export function apiUpgradeExtension(input: ExtensionUpgradeInput) {
  return consoleApi<{ job: ExtensionOperationJob }>('/api/update/extensions/upgrade', {
    method: 'POST',
    body: input,
  })
}

export function apiRemoveExtension(id: string, purge = false) {
  return consoleApi<{ job: ExtensionOperationJob }>('/api/update/extensions/remove', {
    method: 'POST',
    body: { id, ...(purge ? { purge: true } : {}) },
  })
}

export function apiExtensionJob(jobId: string) {
  return consoleApi<{ job: ExtensionOperationJob }>(`/api/update/jobs/${encodeURIComponent(jobId)}`)
}
