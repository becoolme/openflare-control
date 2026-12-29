/**
 * The two writers of `plane_cells.capabilities` and how they compose.
 *
 * - The cell controller reports its capability set on every desired-state
 *   ACK (`recordCellControllerCapabilities`). That report replaces the
 *   controller-owned bits, but the Rust controller knows nothing about the
 *   node updater, so it must never clear the updater-owned keys.
 * - The opt-in node updater self-reports `nodeUpdater` and `trainVersion`
 *   (`mergeNodeUpdaterCapability`) and leaves every other bit untouched.
 *
 * `trainVersion` identifies the release train the node runs; `nodeUpdater`
 * proves an opt-in updater container is present and able to accept
 * `NODE_UPGRADE` ops. Both writers lock the cell row and emit
 * `cell.capabilities.changed` only when the stored set actually changes.
 */
import type { PoolClient } from 'pg'
import { isOfCellTrainVersion, type OfCellCapabilities } from 'openflare-control'
import { appendPlaneEvent } from './planeEvents.js'

/** Capability keys only the node updater path writes. */
export const UPDATER_OWNED_CAPABILITY_KEYS = [
  'nodeUpdater',
  'trainVersion',
  'trainVersionVerified',
] as const

function capabilityObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * Merge a cell-controller capability report over the stored set: every
 * controller-owned bit comes from the report (a bit the controller stopped
 * sending is still dropped), while the updater-owned keys are ignored in the
 * report and carried over from the stored row.
 */
export function mergeCellControllerCapabilities(
  stored: unknown,
  reported: OfCellCapabilities
): OfCellCapabilities {
  const next: Record<string, unknown> = { ...reported }
  for (const key of UPDATER_OWNED_CAPABILITY_KEYS) delete next[key]
  const previous = capabilityObject(stored)
  if (typeof previous.nodeUpdater === 'boolean') next.nodeUpdater = previous.nodeUpdater
  if (isOfCellTrainVersion(previous.trainVersion)) next.trainVersion = previous.trainVersion
  if (previous.trainVersionVerified === false) next.trainVersionVerified = false
  return next as OfCellCapabilities
}

/**
 * Persist a cell-controller capability report inside a transaction that
 * already holds the cell row lock. Returns whether the stored set changed;
 * an unchanged set writes nothing and emits no event.
 */
export async function recordCellControllerCapabilities(
  client: PoolClient,
  cellId: string,
  reported: OfCellCapabilities
): Promise<boolean> {
  const result = await client.query(
    'select capabilities from plane_cells where cluster_id=$1 for update',
    [cellId]
  )
  const row = result.rows[0] as { capabilities?: OfCellCapabilities | null } | undefined
  if (!row) return false
  const previous = row.capabilities ?? null
  const next = mergeCellControllerCapabilities(previous, reported)
  const updated = await client.query(
    `update plane_cells set capabilities=$2::jsonb
      where cluster_id=$1 and capabilities is distinct from $2::jsonb`,
    [cellId, JSON.stringify(next)]
  )
  if ((updated.rowCount ?? 0) === 0) return false
  await appendPlaneEvent(client, {
    kind: 'cell.capabilities.changed',
    resourceKind: 'cell',
    resourceId: cellId,
    payload: { cellId, capabilities: next, previousCapabilities: previous },
  })
  return true
}

export async function mergeNodeUpdaterCapability(
  client: PoolClient,
  cellId: string,
  trainVersion: string | null
): Promise<OfCellCapabilities | null> {
  const result = await client.query(
    'select capabilities from plane_cells where cluster_id=$1 for update',
    [cellId]
  )
  const row = result.rows[0] as { capabilities?: OfCellCapabilities | null } | undefined
  if (!row) return null
  const previous = row.capabilities
  const previousObj = capabilityObject(previous)
  const next: Record<string, unknown> = { ...previousObj, nodeUpdater: true }
  if (trainVersion === null) next.trainVersionVerified = false
  else if (isOfCellTrainVersion(trainVersion)) {
    next.trainVersion = trainVersion
    delete next.trainVersionVerified
  }
  const changed =
    !previous ||
    previousObj.nodeUpdater !== true ||
    previousObj.trainVersionVerified !== next.trainVersionVerified ||
    (isOfCellTrainVersion(trainVersion) && previousObj.trainVersion !== trainVersion)
  if (!changed) return previous
  await client.query('update plane_cells set capabilities=$2::jsonb where cluster_id=$1', [
    cellId,
    JSON.stringify(next),
  ])
  await appendPlaneEvent(client, {
    kind: 'cell.capabilities.changed',
    resourceKind: 'cell',
    resourceId: cellId,
    payload: {
      cellId,
      capabilities: next,
      previousCapabilities: previous ?? null,
    },
  })
  return next as OfCellCapabilities
}
