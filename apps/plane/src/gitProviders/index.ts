/** Registry and dispatch for plane-side git providers. */
import { VrtControlError } from 'openflare-control'
import { gitHubProvider } from './github.js'
import { giteaProvider } from './gitea.js'
import { gitLabProvider } from './gitlab.js'
import {
  CONNECTION_GIT_PROVIDER_IDS,
  DEFAULT_GIT_PROVIDER,
  GIT_PROVIDER_IDS,
  type ConnectionGitProviderId,
  type GitProvider,
  type GitProviderId,
} from './types.js'

export * from './types.js'
export { validateForgeBaseUrl, isBlockedForgeHost } from './baseUrl.js'

const providers: Readonly<Record<GitProviderId, GitProvider>> = {
  github: gitHubProvider,
  gitlab: gitLabProvider,
  gitea: giteaProvider,
}

export function isGitProviderId(value: unknown): value is GitProviderId {
  return typeof value === 'string' && (GIT_PROVIDER_IDS as readonly string[]).includes(value)
}

/** Every registered provider, in a stable order. */
export function listGitProviders(): GitProvider[] {
  return GIT_PROVIDER_IDS.map((id) => providers[id])
}

/**
 * Resolve a stored or requested provider id. A missing value is the legacy
 * GitHub-only shape; an unknown value is a 400 rather than a silent fallback.
 */
export function getGitProvider(id: string | null | undefined): GitProvider {
  const resolved = id ?? DEFAULT_GIT_PROVIDER
  if (!isGitProviderId(resolved)) {
    throw new VrtControlError(400, 'Unsupported git provider', 'VRT_GIT_PROVIDER_UNSUPPORTED')
  }
  return providers[resolved]
}

export function isConnectionGitProviderId(value: unknown): value is ConnectionGitProviderId {
  return (
    typeof value === 'string' && (CONNECTION_GIT_PROVIDER_IDS as readonly string[]).includes(value)
  )
}
