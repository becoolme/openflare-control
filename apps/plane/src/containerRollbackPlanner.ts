/**
 * Pure rollback-mode planner for standalone containers.
 *
 * The database/API layer supplies facts it can observe (an instance of the
 * target deployment, runner-reported image cache state, registry reachability,
 * and a frozen source commit). Keeping the selection pure makes every mode —
 * including the modes that need runtime telemetry or git-built images — directly
 * testable without a Docker daemon.
 */
import { z } from 'zod'
import { OF_MAX_CONTAINER_ENV } from 'openflare-control'
import { envName } from './containerSpec.js'

export const CONTAINER_ROLLBACK_MODES = [
  'in-place',
  'redeploy-pinned',
  're-pull-digest',
  'rebuild-from-commit',
] as const

export type ContainerRollbackMode = (typeof CONTAINER_ROLLBACK_MODES)[number]

export interface ContainerRollbackTarget {
  /** Deployment lifecycle state. Only an ACTIVE row is a valid rollback target. */
  status: 'BUILDING' | 'ACTIVE' | 'FAILED' | 'CANCELED' | 'SUPERSEDED'
  /** False when a pending/corrupt row has no deployable spec. */
  hasSpec: boolean
  /** False for rows written before deployments froze their full resolved input. */
  frozen: boolean
  /** The deployment claims frozen state but its sealed environment snapshot
   * cannot be decrypted (key rotation or corrupted ciphertext). Distinct from
   * "not frozen": the state exists but is unreadable. */
  snapshotCorrupt?: boolean
  /** Bare `sha256:<64 hex>` digest recorded when the deployment was created. */
  imageDigest?: string | null
  /** Git source commit for build-produced images; absent for registry images. */
  sourceCommit?: string | null
}

export interface ContainerRollbackFacts {
  /** The runner still has a container created for this exact deployment. */
  containerPresent: boolean
  /** The target image digest is still present in the cell-local image cache. */
  imageCached: boolean
  /** The registry still serves the target digest. */
  registryDigestAvailable: boolean
  /** Build-image GC already deleted this digest's registry tag (§12.2). */
  imageCollected?: boolean
}

export type ContainerRollbackUnavailableReason =
  | 'deployment-not-active'
  | 'missing-deployment-spec'
  | 'legacy-deployment'
  | 'snapshot-corrupt'
  | 'missing-image-digest'
  | 'image-unavailable'
  | 'image-gone'
  | 'no-rollback-source'

export interface ContainerRollbackPlan {
  rollbackable: boolean
  mode: ContainerRollbackMode | null
  reason: ContainerRollbackUnavailableReason | null
  explanation: string
}

const digest = (value: string | null | undefined) =>
  typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value) ? value : null
const commit = (value: string | null | undefined) =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null

/**
 * Pick the cheapest currently-valid rollback mode. The order is deliberate:
 * restarting existing local state beats recreating it, a cache hit beats a
 * registry pull, and rebuilding is the most expensive fallback.
 */
export function planContainerRollback(
  target: ContainerRollbackTarget,
  facts: ContainerRollbackFacts
): ContainerRollbackPlan {
  if (target.status !== 'ACTIVE')
    return {
      rollbackable: false,
      mode: null,
      reason: 'deployment-not-active',
      explanation: `Deployment status is ${target.status}; only an ACTIVE deployment can be a rollback target.`,
    }
  if (!target.hasSpec)
    return {
      rollbackable: false,
      mode: null,
      reason: 'missing-deployment-spec',
      explanation: 'This deployment does not contain a deployable spec.',
    }
  // A frozen deployment whose sealed snapshot cannot be read is not the same
  // as a legacy row: the operator needs to know the state exists but is
  // unreadable (for example after a secrets-key rotation), not that it never
  // existed. Checked before the frozen flag, which is false for this state.
  if (target.snapshotCorrupt)
    return {
      rollbackable: false,
      mode: null,
      reason: 'snapshot-corrupt',
      explanation:
        'This deployment froze an environment snapshot that cannot be decrypted with the current secrets key; the rollback state is corrupt and must be restored from another deployment.',
    }
  if (!target.frozen)
    return {
      rollbackable: false,
      mode: null,
      reason: 'legacy-deployment',
      explanation:
        'This deployment predates frozen rollback state; its resolved configuration and image digest are not guaranteed.',
    }
  if (facts.containerPresent)
    return {
      rollbackable: true,
      mode: 'in-place',
      reason: null,
      explanation:
        'A container created for this deployment is still present locally; restart it in place.',
    }
  const imageDigest = digest(target.imageDigest)
  if (imageDigest && facts.imageCached)
    return {
      rollbackable: true,
      mode: 'redeploy-pinned',
      reason: null,
      explanation: `The image digest ${imageDigest.slice(0, 19)}… is still in the local cache; redeploy the pinned digest without pulling.`,
    }
  // A GC-collected digest (§12.2) is no longer served by the registry, so
  // it must not take the re-pull branch even when availability was assumed.
  if (imageDigest && facts.registryDigestAvailable && !facts.imageCollected)
    return {
      rollbackable: true,
      mode: 're-pull-digest',
      reason: null,
      explanation: `Pull the frozen image digest ${imageDigest.slice(0, 19)}… from the registry, then redeploy it.`,
    }
  const sourceCommit = commit(target.sourceCommit)
  if (sourceCommit)
    return {
      rollbackable: true,
      mode: 'rebuild-from-commit',
      reason: null,
      explanation: `The image is no longer available locally or in the registry; rebuild it from source commit ${sourceCommit.slice(0, 12)}.`,
    }
  if (!imageDigest)
    return {
      rollbackable: false,
      mode: null,
      reason: 'missing-image-digest',
      explanation: 'The frozen deployment does not record the image digest that ran.',
    }
  // Reaching here means no local container, no cached image and no source
  // commit to rebuild from. A digest the build-image GC collected (§12.2)
  // gets its own reason so the API can answer OF_DEPLOYMENT_IMAGE_GONE
  // instead of the generic unavailable error.
  if (facts.imageCollected)
    return {
      rollbackable: false,
      mode: null,
      reason: 'image-gone',
      explanation: `The image digest ${imageDigest.slice(0, 19)}… was collected by build-image garbage collection and is no longer in the registry; rebuild or redeploy a newer image instead.`,
    }
  return {
    rollbackable: false,
    mode: null,
    reason: 'image-unavailable',
    explanation:
      'The frozen image digest is not present locally, the registry no longer serves it, and no source commit is recorded for a rebuild.',
  }
}

const diffKeys = z
  .array(envName)
  .max(OF_MAX_CONTAINER_ENV)
  .refine((keys) => new Set(keys).size === keys.length, 'duplicate env key')

/** Key-only environment diff shown to the operator. Values never leave the plane. */
export const containerRollbackEnvDiffSchema = z
  .object({
    /** Present before and now, but with a changed value/kind; rollback restores the frozen value. */
    frozenWins: diffKeys,
    /** Present before but deleted since; rollback brings the key back. */
    removedSince: diffKeys,
    /** Added since the frozen deployment; rollback drops the key. */
    addedSince: diffKeys,
  })
  .strict()

export type ContainerRollbackEnvDiff = z.infer<typeof containerRollbackEnvDiffSchema>

export const containerRollbackConfirmationSchema = z
  .object({
    /** Active deployment the operator saw when reviewing the diff. */
    activeDeploymentId: z.string().min(1).max(64),
    mode: z.enum(CONTAINER_ROLLBACK_MODES),
    envDiff: containerRollbackEnvDiffSchema,
  })
  .strict()

export const rollbackContainerInput = z
  .object({
    deploymentId: z.string().min(1).max(64),
    confirmation: containerRollbackConfirmationSchema,
  })
  .strict()

export const DEFAULT_ROLLBACK_RETENTION = 10
export const MIN_ROLLBACK_RETENTION = 1
export const MAX_ROLLBACK_RETENTION = 100

export const rollbackRetentionInput = z
  .object({
    /** Number of previous deployments kept as rollback targets. The active
     * deployment is always kept in addition. Zero, blank and null are rejected:
     * they must never silently mean “keep nothing”. */
    retention: z.number().int().min(MIN_ROLLBACK_RETENTION).max(MAX_ROLLBACK_RETENTION),
  })
  .strict()

export function sameEnvDiff(a: ContainerRollbackEnvDiff, b: ContainerRollbackEnvDiff): boolean {
  return (
    a.frozenWins.length === b.frozenWins.length &&
    a.removedSince.length === b.removedSince.length &&
    a.addedSince.length === b.addedSince.length &&
    a.frozenWins.every((key, i) => key === b.frozenWins[i]) &&
    a.removedSince.every((key, i) => key === b.removedSince[i]) &&
    a.addedSince.every((key, i) => key === b.addedSince[i])
  )
}
