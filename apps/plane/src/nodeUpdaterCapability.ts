/**
 * Persist the node updater's capability report without discarding the other
 * capability bits a cell controller reported in its desired-state ACK.
 * `trainVersion` identifies the release train the node runs; `nodeUpdater`
 * proves an opt-in updater container is present and able to accept
 * `NODE_UPGRADE` ops.
 */
import type { PoolClient } from 'pg'
import { isOfCellTrainVersion, type OfCellCapabilities } from 'openflare-control'
import { appendPlaneEvent } from './planeEvents.js'

export async function mergeNodeUpdaterCapability(
  client: PoolClient,
  cellId: string,
  trainVersion?: string | null
): Promise<OfCellCapabilities | null> {
  const result = await client.query(
    'select capabilities from plane_cells where cluster_id=$1 for update',
    [cellId]
  )
  const row = result.rows[0] as { capabilities?: OfCellCapabilities | null } | undefined
  if (!row) return null
  const previous = row.capabilities
  const previousObj =
    previous && typeof previous === 'object' && !Array.isArray(previous)
      ? (previous as Record<string, unknown>)
      : {}
  const next: Record<string, unknown> = { ...previousObj, nodeUpdater: true }
  if (isOfCellTrainVersion(trainVersion)) next.trainVersion = trainVersion
  const changed =
    !previous ||
    previousObj.nodeUpdater !== true ||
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
