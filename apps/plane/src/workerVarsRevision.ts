import type { PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'

export const WORKER_VARS_REVISION_CONFLICT = 'OF_WORKER_VARS_REVISION_CONFLICT'

export async function bumpWorkerVarsRevision(
  client: PoolClient,
  workerId: string
): Promise<number> {
  const updated = await client.query(
    'update plane_workers set vars_revision=vars_revision+1 where id=$1 returning vars_revision',
    [workerId]
  )
  if ((updated.rowCount ?? 0) !== 1) {
    throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
  }
  return Number(updated.rows[0]!.vars_revision)
}

function varsRevisionConflictError(): OfControlError {
  return new OfControlError(
    409,
    'Worker variables changed. Reload the current variables and retry the deploy.',
    WORKER_VARS_REVISION_CONFLICT
  )
}

export async function assertWorkerVarsRevision(
  client: PoolClient,
  workerId: string,
  expected: number
): Promise<void> {
  const current = await client.query(
    'select vars_revision from plane_workers where id=$1 for update',
    [workerId]
  )
  if (current.rows.length === 0) {
    throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
  }
  if (Number(current.rows[0]!.vars_revision) !== expected) {
    throw varsRevisionConflictError()
  }
}

/** Enforce the vars revision recorded when a keepVars=false version was
 * created, locking the worker row before reading the version so a concurrent
 * variable write or version update cannot race the check. */
export async function assertVersionVarsRevision(
  client: PoolClient,
  workerId: string,
  versionId: string
): Promise<void> {
  const current = await client.query(
    'select vars_revision from plane_workers where id=$1 for update',
    [workerId]
  )
  if (current.rows.length === 0) {
    throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
  }
  const stored = await client.query(
    'select expected_vars_revision from plane_versions where worker_id=$1 and version_id=$2',
    [workerId, versionId]
  )
  if (stored.rows.length === 0) {
    throw new OfControlError(404, 'Version not found', 'OF_VERSION_NOT_FOUND')
  }
  const expected = stored.rows[0]!.expected_vars_revision
  if (expected == null) return
  if (Number(current.rows[0]!.vars_revision) !== Number(expected)) {
    throw varsRevisionConflictError()
  }
}
