/**
 * App source settings wire types and payload builders. The app-target binding
 * is narrower than a Worker binding: GitHub only, no install/build commands,
 * and Dockerfile strategy fields instead of artifact build commands.
 */
import { parseGitWatchPaths } from './gitDeploy'

export interface AppGitSourceInstallation {
  installationId: string
  appId: string
  accountLogin: string
  accountType: string
  status: string
}

export interface AppGitBindingInfo {
  bindingId: string
  provider: 'github'
  installationId: string | null
  connectionId: string | null
  teamId: string
  cellId: string
  targetType: 'app'
  target: { type: 'app'; id: string; name: string }
  containerId: string
  containerName: string
  repositoryOwner: string
  repositoryName: string
  repository: string
  branch: string
  rootDirectory: string
  watchPaths: string[]
  strategy: 'auto' | 'dockerfile' | 'generated' | null
  dockerfilePath: string | null
  buildTarget: string | null
  buildArgs: Record<string, string>
  overrides: Record<string, unknown>
  status: 'ACTIVE' | 'DISABLED'
  createdAt: string | null
  updatedAt: string | null
  latestDeploymentId?: string | null
  latestCommitSha?: string | null
}

export interface AppGitSourceJobInfo {
  deploymentId: string
  bindingId: string | null
  provider: 'github'
  repository: string
  branch: string
  commitSha: string
  commitMessage: string | null
  status: string
  createdAt: string | null
}

export interface AppGitBindingDraft {
  installationId: string
  repository: string
  branch: string
  rootDirectory: string
  watchPaths: string
  strategy: 'auto' | 'dockerfile' | 'generated'
  dockerfilePath: string
  buildTarget: string
  /** `overrides.runtimeVersion` for a generated build; empty means detected. */
  nodeVersion: string
}

export interface AppGitBindingPayload {
  installationId: string
  repository: string
  branch: string
  rootDirectory: string
  watchPaths: string[]
  strategy: 'auto' | 'dockerfile' | 'generated'
  dockerfilePath?: string
  buildTarget?: string
  buildArgs: Record<string, string>
  overrides?: Record<string, unknown>
}

export function appGitDraftFrom(
  binding: AppGitBindingInfo | null,
  fallbackInstallationId = ''
): AppGitBindingDraft {
  return {
    installationId: binding?.installationId ?? fallbackInstallationId,
    repository: binding?.repository ?? '',
    branch: binding?.branch ?? 'main',
    rootDirectory: binding?.rootDirectory ?? '.',
    watchPaths: (binding?.watchPaths ?? []).join(' '),
    strategy: binding?.strategy ?? 'auto',
    dockerfilePath: binding?.dockerfilePath ?? '',
    buildTarget: binding?.buildTarget ?? '',
    nodeVersion:
      typeof binding?.overrides?.runtimeVersion === 'string'
        ? binding.overrides.runtimeVersion
        : '',
  }
}

/**
 * A binding edit replaces the whole source configuration, so fields the form
 * does not expose keep their previous values instead of silently reverting to
 * plane defaults.
 */
export function appGitBindingPayload(
  draft: AppGitBindingDraft,
  existing: AppGitBindingInfo | null = null
): AppGitBindingPayload {
  const dockerfilePath = draft.dockerfilePath.trim()
  const buildTarget = draft.buildTarget.trim()
  // The form owns only `runtimeVersion`; any other override set through the
  // API is carried over unchanged.
  const overrides: Record<string, unknown> = { ...(existing?.overrides ?? {}) }
  const nodeVersion = draft.nodeVersion.trim()
  if (nodeVersion) overrides.runtimeVersion = nodeVersion
  else delete overrides.runtimeVersion
  return {
    installationId: draft.installationId.trim(),
    repository: draft.repository.trim(),
    branch: draft.branch.trim(),
    rootDirectory: draft.rootDirectory.trim() || '.',
    watchPaths: parseGitWatchPaths(draft.watchPaths),
    strategy: draft.strategy,
    ...(dockerfilePath ? { dockerfilePath } : {}),
    ...(buildTarget ? { buildTarget } : {}),
    buildArgs: existing?.buildArgs ?? {},
    ...(Object.keys(overrides).length ? { overrides } : {}),
  }
}

/** Where an app's continuous source comes from. A connected repository owns
 *  future image production even before the first git build activates. */
export type AppSource = 'image' | 'git'

export function appSource(row: { image?: string | null; git?: unknown }): AppSource {
  return row.git ? 'git' : 'image'
}
