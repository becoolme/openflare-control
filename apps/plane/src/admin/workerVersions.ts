import type { PoolClient } from 'pg'
import type { OfContainerView } from 'openflare-control'
import { assertContainerCredentialScopes } from './registryCredentials.js'
import {
  assertWorkerCompatibility,
  assertSecretsStoreBindings,
  OF_MAX_WORKER_ENV_ENTRIES,
  OfControlError,
  type OfCellTx,
  type OfQueueConsumerDraft,
  type OfQuotasRecord,
} from 'openflare-control'
import { mutateCellAndPublish } from '../publish.js'
import { type AdminDeps } from './context.js'
import { lockWorkerEnvAndKeysBeforeCell, versionActivationLockKeys } from './workerVersionLocks.js'

export { lockWorkerEnvAndKeysBeforeCell, versionAdmissionLockKeys } from './workerVersionLocks.js'
import {
  createVersion,
  createVersionInTransaction,
  type CreateVersionResult,
} from './workerVersionCreation.js'

export { createVersion, createVersionInTransaction, type CreateVersionResult }

/** Recheck asset manifests inside the activation transaction, after the
 * team asset advisory lock has been acquired. Inactive versions do not pin
 * asset rows forever, so activation is the last fail-closed boundary. */
async function assertAssetBindingsInTransaction(
  deps: AdminDeps,
  client: PoolClient,
  teamIdValue: string,
  bindings: readonly { type?: string; resourceId?: string }[]
): Promise<void> {
  for (const binding of bindings) {
    if (binding.type !== 'ASSETS' || typeof binding.resourceId !== 'string') continue
    if (!deps.assetStore) {
      throw new OfControlError(409, 'Asset store is not configured')
    }
    const claimed = await client.query(
      'select 1 from plane_asset_manifests where team_id=$1 and digest=$2 limit 1',
      [teamIdValue, binding.resourceId]
    )
    if (
      claimed.rows.length === 0 ||
      !(await deps.assetStore.hasManifest(teamIdValue, binding.resourceId))
    ) {
      throw new OfControlError(409, 'Asset manifest is no longer uploaded')
    }
  }
}

async function assertActivationExternalReferences(
  deps: AdminDeps,
  client: PoolClient,
  teamIdValue: string,
  version: ActivatableVersion
): Promise<void> {
  await assertAssetBindingsInTransaction(deps, client, teamIdValue, version.bindings ?? [])
  await assertContainerCredentialScopes(deps, client, teamIdValue, version.containers ?? [])
}

export async function isWorkflowTarget(
  client: PoolClient,
  cell: string,
  targetWorkerId: string
): Promise<boolean> {
  const result = await client.query(
    'select 1 from plane_workflows where cluster_id=$1 and service_worker_id=$2 limit 1',
    [cell, targetWorkerId]
  )
  return result.rows.length > 0
}

export async function isActiveTailTarget(
  client: PoolClient,
  cell: string,
  targetWorkerId: string
): Promise<boolean> {
  const result = await client.query(
    `select 1
       from plane_workers w
       join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where w.cluster_id=$1
        and ((v.row->'tailConsumers') @> to_jsonb($2::text)
          or (v.row->'streamingTailConsumers') @> to_jsonb($2::text))
      limit 1`,
    [cell, targetWorkerId]
  )
  return result.rows.length > 0
}

/** Activate a version and replace its render-input vars atomically. The
 * reference plane's `PlaneCellTx` exposes `applyVersionVars`; keep this cast
 * local so the portable OfCellTx interface stays unchanged. */
export interface ActivatableVersion {
  readonly compatibilityDate: string
  readonly compatibilityFlags: readonly string[]
  readonly quotas?: OfQuotasRecord | null
  readonly versionId: string
  readonly varValues: Readonly<Record<string, string>>
  readonly keepVars?: boolean
  readonly bindings?: readonly {
    readonly name?: string
    readonly type?: string
    readonly resourceId?: string
  }[]
  readonly jsonVars?: Readonly<Record<string, unknown>> | null
  readonly versionMetadata?: string | null
  readonly queueConsumers?: readonly OfQueueConsumerDraft[] | null
  readonly tailConsumers?: readonly string[] | null
  readonly streamingTailConsumers?: readonly string[] | null
  readonly containers?: readonly OfContainerView[] | null
}

type VersionCreationResult = Awaited<ReturnType<typeof createVersion>>
export type DeployMutationResult = VersionCreationResult & { activated: boolean }

type ReferenceActivationTx = {
  assertVersionReferences?: (
    teamId: string,
    workerIdToActivate: string,
    version: ActivatableVersion
  ) => Promise<void>
  applyVersionVars?: (workerId: string, vars: Readonly<Record<string, string>>) => Promise<void>
  workerSecretCount?: (workerId: string) => Promise<number>
  workerEnvState?: (workerId: string) => Promise<{
    vars: Readonly<Record<string, string>>
    secretKeys: readonly string[]
    workflowBindings: readonly string[]
  }>
  bumpVarsRevision?: (workerId: string) => Promise<number>
  assertVersionVarsRevision?: (workerId: string, versionId: string) => Promise<void>
}

async function assertVersionActivationReferences(
  tx: OfCellTx,
  teamIdValue: string,
  workerIdToActivate: string,
  version: ActivatableVersion,
  publish: boolean
): Promise<ReferenceActivationTx> {
  assertWorkerCompatibility(version.compatibilityDate, version.compatibilityFlags)
  assertSecretsStoreBindings(version.bindings ?? [])
  const referenceTx = tx as unknown as ReferenceActivationTx
  if (referenceTx.assertVersionReferences) {
    await referenceTx.assertVersionReferences(teamIdValue, workerIdToActivate, version)
  }
  // An unpublished selection may stage a peer before its first deployment,
  // so cross-worker serving validation remains publish-only. The active
  // version row changes either way, though, and a later publication would
  // serve it; standalone-container targets therefore always serialize with
  // migration creation inside assertServiceTargetsInTx.
  await tx.assertServiceTargetsInTx(workerIdToActivate, version.versionId, {
    validateCrossWorkerTargets: publish,
  })
  return referenceTx
}

async function assertActivationEnvBudget(
  referenceTx: ReferenceActivationTx,
  workerIdToActivate: string,
  varValues: Readonly<Record<string, string>>,
  jsonVars: Readonly<Record<string, unknown>> | null | undefined
): Promise<void> {
  if (typeof referenceTx.workerSecretCount !== 'function') {
    throw new OfControlError(501, 'store does not support worker env budgets')
  }
  const activationEnvEntries =
    Object.keys(varValues).length +
    Object.keys(jsonVars ?? {}).length +
    (await referenceTx.workerSecretCount(workerIdToActivate))
  if (activationEnvEntries > OF_MAX_WORKER_ENV_ENTRIES) {
    throw new OfControlError(
      409,
      `Worker environment exceeds ${OF_MAX_WORKER_ENV_ENTRIES} vars/secrets`,
      'OF_WORKER_ENV_LIMIT'
    )
  }
}

function mergedActivationVarValues(
  liveVars: Readonly<Record<string, string>>,
  version: ActivatableVersion
): Readonly<Record<string, string>> {
  const versionVars = version.varValues ?? {}
  if (version.keepVars !== true) return { ...versionVars }
  const deployNames = new Set([...Object.keys(versionVars), ...Object.keys(version.jsonVars ?? {})])
  return Object.fromEntries([
    ...Object.entries(liveVars).filter(([name]) => !deployNames.has(name)),
    ...Object.entries(versionVars),
  ])
}

function assertActivationEnvNameCollisions(
  version: ActivatableVersion,
  varValues: Readonly<Record<string, string>>,
  secretKeys: readonly string[],
  workflowBindings: readonly string[]
): void {
  const claimed = new Map<string, string>()
  const claim = (name: string, source: string): void => {
    const previous = claimed.get(name)
    if (previous) {
      throw new OfControlError(
        409,
        `${source} name "${name}" collides with ${previous}`,
        'OF_WORKER_ENV_NAME_CONFLICT'
      )
    }
    claimed.set(name, source)
  }
  for (const binding of version.bindings ?? []) {
    if (typeof binding.name === 'string') claim(binding.name, 'binding')
  }
  for (const name of Object.keys(version.jsonVars ?? {})) claim(name, 'JSON variable')
  if (version.versionMetadata) claim(version.versionMetadata, 'versionMetadata')
  for (const name of Object.keys(varValues)) claim(name, 'text variable')
  for (const name of secretKeys) claim(name, 'secret')
  for (const name of workflowBindings) claim(name, 'workflow binding')
}

/**
 * Activate inside a caller-supplied cell transaction. This is the exact
 * operation sequence used by the management API; exporting the primitive lets
 * the git-runner deploy endpoint include activation, publication, and job
 * fencing in one transaction without copying the validation semantics.
 */
export async function activateVersionInTransaction(
  tx: OfCellTx,
  teamIdValue: string,
  workerIdToActivate: string,
  version: ActivatableVersion,
  publish = true
): Promise<void> {
  const referenceTx = await assertVersionActivationReferences(
    tx,
    teamIdValue,
    workerIdToActivate,
    version,
    publish
  )
  if (
    typeof referenceTx.applyVersionVars !== 'function' ||
    typeof referenceTx.workerEnvState !== 'function' ||
    typeof referenceTx.bumpVarsRevision !== 'function' ||
    typeof referenceTx.assertVersionVarsRevision !== 'function'
  ) {
    throw new OfControlError(501, 'store does not support version vars')
  }
  await referenceTx.assertVersionVarsRevision(workerIdToActivate, version.versionId)
  const envState = await referenceTx.workerEnvState(workerIdToActivate)
  const varValues = mergedActivationVarValues(envState.vars, version)
  // Secrets can be created after a candidate version was saved, and legacy
  // versions can predate this budget. Re-validate at activation time because
  // activation atomically replaces the worker's text vars.
  await assertActivationEnvBudget(referenceTx, workerIdToActivate, varValues, version.jsonVars)
  assertActivationEnvNameCollisions(
    version,
    varValues,
    envState.secretKeys,
    envState.workflowBindings
  )
  await tx.activateVersion(workerIdToActivate, version.versionId)
  await referenceTx.applyVersionVars(workerIdToActivate, varValues)
  await referenceTx.bumpVarsRevision(workerIdToActivate)
}

export async function activateVersionPreservingLiveVarsInTransaction(
  deps: AdminDeps,
  client: PoolClient,
  tx: OfCellTx,
  teamIdValue: string,
  workerIdToActivate: string,
  version: ActivatableVersion
): Promise<void> {
  await assertActivationExternalReferences(deps, client, teamIdValue, version)
  const liveVars = await client.query('select key, value from plane_vars where worker_id=$1', [
    workerIdToActivate,
  ])
  const liveVarValues = Object.fromEntries(
    liveVars.rows.map((row) => [String(row.key), String(row.value)])
  )
  const effectiveVersion = { ...version, varValues: liveVarValues }
  const referenceTx = await assertVersionActivationReferences(
    tx,
    teamIdValue,
    workerIdToActivate,
    effectiveVersion,
    true
  )
  await tx.activateVersion(workerIdToActivate, version.versionId)
  await assertActivationEnvBudget(referenceTx, workerIdToActivate, liveVarValues, version.jsonVars)
}

/**
 * Gradual deployment: activate a weighted set of versions inside a caller
 * transaction. Every member must already be admission-validated by the
 * caller (existence, worker membership, identical runtimeConfigDigest).
 * Reference re-validation runs per member — the digest equality makes the
 * outcomes identical in practice, but the loop keeps the semantics honest
 * if the digest coverage ever drifts. Worker-level env state renders once
 * from the primary member: equal digests imply equal varValues, so the
 * choice of member is immaterial.
 */
export async function activateVersionSetInTransaction(
  tx: OfCellTx,
  teamIdValue: string,
  workerIdToActivate: string,
  members: readonly { version: ActivatableVersion; percentage: number }[],
  publish = true
): Promise<void> {
  if (members.length < 2) {
    throw new OfControlError(
      400,
      'A traffic split requires at least two versions',
      'OF_VERSION_TRAFFIC_INVALID'
    )
  }
  let primary = members[0]!
  for (const member of members) if (member.percentage > primary.percentage) primary = member
  let referenceTx: ReferenceActivationTx | null = null
  for (const member of members) {
    referenceTx = await assertVersionActivationReferences(
      tx,
      teamIdValue,
      workerIdToActivate,
      member.version,
      publish
    )
  }
  if (
    !referenceTx ||
    typeof referenceTx.applyVersionVars !== 'function' ||
    typeof referenceTx.workerEnvState !== 'function' ||
    typeof referenceTx.bumpVarsRevision !== 'function' ||
    typeof referenceTx.assertVersionVarsRevision !== 'function'
  ) {
    throw new OfControlError(501, 'store does not support version vars')
  }
  // Equal digests imply equal declared vars, but each member recorded its own
  // creation-time vars revision; none may overwrite variables changed since.
  for (const member of members) {
    await referenceTx.assertVersionVarsRevision(workerIdToActivate, member.version.versionId)
  }
  const envState = await referenceTx.workerEnvState(workerIdToActivate)
  const varValues = mergedActivationVarValues(envState.vars, primary.version)
  await assertActivationEnvBudget(
    referenceTx,
    workerIdToActivate,
    varValues,
    primary.version.jsonVars
  )
  assertActivationEnvNameCollisions(
    primary.version,
    varValues,
    envState.secretKeys,
    envState.workflowBindings
  )
  await tx.activateVersionSet(
    workerIdToActivate,
    members.map((member) => ({
      versionId: member.version.versionId,
      percentage: member.percentage,
    }))
  )
  await referenceTx.applyVersionVars(workerIdToActivate, varValues)
  await referenceTx.bumpVarsRevision(workerIdToActivate)
}

export async function activateVersionWithVarsAndPublish(
  deps: AdminDeps,
  cell: string,
  teamIdValue: string,
  workerIdToActivate: string,
  version: ActivatableVersion
): Promise<number | null> {
  const mutation = await mutateCellAndPublish(
    deps,
    {
      cellId: cell,
      cause: 'ACTIVATE',
      target: {
        workerId: workerIdToActivate,
        versionId: version.versionId,
        requestTeamId: teamIdValue,
      },
      beforeCellLock: lockWorkerEnvAndKeysBeforeCell(
        workerIdToActivate,
        versionActivationLockKeys(teamIdValue, version),
        deps.advisoryLockTimeoutMs
      ),
    },
    async (client, tx) => {
      // Credential scope can narrow after a version was admitted; activating
      // it signs the pull again, so the scope proof is repeated here.
      await assertActivationExternalReferences(deps, client, teamIdValue, version)
      await activateVersionInTransaction(tx, teamIdValue, workerIdToActivate, version)
    }
  )
  return mutation.revision
}

/**
 * Publish-wrapped split activation: the management API's weighted
 * activation path. Lock keys derive from the primary member — equal
 * runtimeConfigDigests imply identical binding lock sets for every member.
 */
export async function activateVersionSetWithVarsAndPublish(
  deps: AdminDeps,
  cell: string,
  teamIdValue: string,
  workerIdToActivate: string,
  members: readonly { version: ActivatableVersion; percentage: number }[]
): Promise<number | null> {
  let primary = members[0]!
  for (const member of members) if (member.percentage > primary.percentage) primary = member
  const mutation = await mutateCellAndPublish(
    deps,
    {
      cellId: cell,
      cause: 'ACTIVATE',
      target: {
        workerId: workerIdToActivate,
        versionId: primary.version.versionId,
        requestTeamId: teamIdValue,
      },
      beforeCellLock: lockWorkerEnvAndKeysBeforeCell(
        workerIdToActivate,
        versionActivationLockKeys(teamIdValue, primary.version),
        deps.advisoryLockTimeoutMs
      ),
    },
    async (client, tx) => {
      for (const member of members) {
        await assertActivationExternalReferences(deps, client, teamIdValue, member.version)
      }
      await activateVersionSetInTransaction(tx, teamIdValue, workerIdToActivate, members)
    }
  )
  return mutation.revision
}

/** System workers (r2 public access and future plane-owned infrastructure)
 * live in the reserved sys- namespace. They are fully managed by the plane:
 * user-driven deploys, activation or deletion would silently break the
 * feature they implement, so the mutation endpoints reject them. */
