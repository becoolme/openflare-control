/** Operator-triggered rollback admission and schema evidence.
 *
 *  A rollback is deliberately narrow: the only admitted target is the release
 *  recorded by the latest succeeded update job, and only while the deployment
 *  is still on that job's target release. It is never an arbitrary downgrade
 *  channel. The schema check keeps the endpoint from silently running an older
 *  plane binary against a database the newer release already migrated.
 */

import { lstat } from 'node:fs/promises'
import { join } from 'node:path'

/** The plane applies apps/plane/src/schema.sql idempotently at every boot.
 *  Comparing that file between two release tags therefore tells whether the
 *  newer release could have applied DDL that the older release does not know
 *  about. */
export const PLANE_SCHEMA_FILE = 'apps/plane/src/schema.sql'

export class ReleaseSchemaError extends Error {
  constructor(message, cause = undefined) {
    super(message)
    this.name = 'ReleaseSchemaError'
    this.cause = cause
  }
}

export function isSucceededUpdateJob(job) {
  return Boolean(job) && job.status === 'SUCCEEDED' && (job.kind ?? 'update') === 'update'
}

/** The release the succeeded update job upgraded from. Newer jobs record it in
 *  result.previousVersion; jobs written by updater versions before that field
 *  existed still carry the same truth in their pre-upgrade digest evidence. */
export function recordedPreviousVersion(job) {
  if (!isSucceededUpdateJob(job)) return null
  for (const candidate of [job.result?.previousVersion, job.imageDigests?.previous?.version]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return null
}

/** Jobs are stored newest-first, but admission must not depend on that
 *  presentation detail. */
export function latestSucceededUpdateJob(jobs) {
  const succeeded = (jobs ?? []).filter(isSucceededUpdateJob)
  succeeded.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
  return succeeded[0] ?? null
}

export function previousDigestEvidence(job) {
  const evidence = job?.imageDigests?.previous
  if (!evidence || !Array.isArray(evidence.entries) || evidence.entries.length === 0) return null
  return evidence
}

function refuse(code, message) {
  return { allowed: false, code, message }
}

/** Pure admission contract. The server calls this before creating a job; the
 *  execution path re-validates the durable evidence it receives so a state
 *  change between admission and execution still fails closed. */
export function evaluateRollbackAdmission({ requestedTarget, latestSucceededJob, currentVersion }) {
  if (!latestSucceededJob) {
    return refuse(
      'ROLLBACK_UNAVAILABLE',
      'no succeeded update job is recorded; an operator-triggered rollback can only restore the previous release of a completed update'
    )
  }
  const sourceTarget = latestSucceededJob.targetVersion
  const targetVersion = recordedPreviousVersion(latestSucceededJob)
  if (!targetVersion) {
    return refuse(
      'ROLLBACK_UNAVAILABLE',
      `update job ${latestSucceededJob.id} did not record the release it upgraded from; roll back manually from the pre-upgrade backup`
    )
  }
  if (targetVersion === sourceTarget) {
    return refuse(
      'ROLLBACK_UNAVAILABLE',
      `update job ${latestSucceededJob.id} records no distinct previous release (it finished on ${sourceTarget}); there is nothing to roll back`
    )
  }
  if (!previousDigestEvidence(latestSucceededJob)) {
    return refuse(
      'ROLLBACK_UNAVAILABLE',
      `update job ${latestSucceededJob.id} did not record the pre-upgrade image digest evidence a verified rollback restores; roll back manually from the pre-upgrade backup`
    )
  }
  if (!currentVersion) {
    return refuse(
      'ROLLBACK_CURRENT_UNKNOWN',
      'the deployment is not pinned to a readable release tag, so the recorded rollback point cannot be verified against the running version; reconcile the deployment manually first'
    )
  }
  if (currentVersion === targetVersion && currentVersion !== sourceTarget) {
    return refuse(
      'ROLLBACK_ALREADY_APPLIED',
      `the deployment already runs ${targetVersion}, which is the recorded previous release of update job ${latestSucceededJob.id}; there is nothing to roll back`
    )
  }
  if (currentVersion !== sourceTarget) {
    return refuse(
      'ROLLBACK_SOURCE_MISMATCH',
      `the deployment is on ${currentVersion}, but update job ${latestSucceededJob.id} left it on ${sourceTarget}; an operator-triggered rollback only restores the release that job moved away from`
    )
  }
  if (typeof requestedTarget !== 'string' || requestedTarget !== targetVersion) {
    return refuse(
      'ROLLBACK_TARGET_INVALID',
      `the only admitted rollback target is ${targetVersion}, the release update job ${latestSucceededJob.id} upgraded from; arbitrary downgrades are refused`
    )
  }
  return {
    allowed: true,
    targetVersion,
    fromVersion: sourceTarget,
    sourceJobId: latestSucceededJob.id,
  }
}

/** True when the plane schema differs between the two release tags. A
 *  comparison failure is not "unchanged": callers must fail closed rather than
 *  guess whether the database was migrated. */
export async function planeSchemaChangedBetweenReleases({ git, fromVersion, toVersion }) {
  let result
  try {
    result = await git([
      'diff',
      '--name-only',
      `refs/tags/${fromVersion}`,
      `refs/tags/${toVersion}`,
      '--',
      PLANE_SCHEMA_FILE,
    ])
  } catch (error) {
    throw new ReleaseSchemaError(
      `cannot compare the plane schema between ${fromVersion} and ${toVersion}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      error
    )
  }
  const files = String(result.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  return {
    changed: files.includes(PLANE_SCHEMA_FILE),
    files,
    fromVersion,
    toVersion,
  }
}

export function schemaMigrationRefusalMessage({
  fromVersion,
  toVersion,
  sourceJobId,
  backupFile = null,
}) {
  const backup = backupFile
    ? `the pre-upgrade backup recorded by update job ${sourceJobId} at ${backupFile}`
    : `the pre-upgrade backup recorded by update job ${sourceJobId} in the updater-state volume`
  return (
    `refusing to roll back from ${fromVersion} to ${toVersion}: ${PLANE_SCHEMA_FILE} changed in that release, ` +
    `so the plane applied database migrations after ${toVersion} was running and the older release may not be schema-compatible. ` +
    `Data is never restored automatically: restore ${backup} only into a database of the matching version and repair the deployment manually`
  )
}

/** Shared schema gate for the automatic rollback after a failed upgrade. It
 *  refuses on a changed schema or when evidence cannot be gathered, matching
 *  the operator-triggered path instead of rolling the old plane back blindly. */
export async function automaticRollbackSchemaGate({
  git,
  fromVersion,
  toVersion,
  jobId,
  backupFile = null,
}) {
  try {
    const schema = await planeSchemaChangedBetweenReleases({ git, fromVersion, toVersion })
    if (!schema.changed) {
      return {
        refused: false,
        logLine: `rollback: plane schema is unchanged between ${toVersion} and ${fromVersion}`,
      }
    }
    return {
      refused: true,
      message: schemaMigrationRefusalMessage({
        fromVersion,
        toVersion,
        sourceJobId: jobId,
        backupFile,
      }),
    }
  } catch (error) {
    const backup = backupFile
      ? `The pre-upgrade backup for update job ${jobId} is at ${backupFile}.`
      : `The pre-upgrade backup for update job ${jobId} is in the updater-state volume.`
    return {
      refused: true,
      message: `${
        error instanceof Error ? error.message : String(error)
      }; refusing to roll back without schema evidence. ${backup}`,
    }
  }
}

const STORAGE_INIT_RELATIVE_PATH = join('deploy', 'docker', 'all-in-one', 'storage-init.mjs')

/** Whether the checked-out release ships storage-init (#2000), whose reconcile
 *  hook accepts the state-group config modes. */
export async function releaseShipsStorageInit(repo) {
  try {
    return (await lstat(join(repo, STORAGE_INIT_RELATIVE_PATH))).isFile()
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false
    throw error
  }
}
