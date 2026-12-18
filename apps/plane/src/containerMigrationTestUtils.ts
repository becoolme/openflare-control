/**
 * Test-only helpers for seeding migrations that already exist in databases
 * written before public creation was fail-closed. They intentionally bypass
 * the management API: tests use them for rollback and executor evidence,
 * never as a way to bypass the production creation refusal.
 */
import type { Pool } from 'pg'
import { publicTcpCapabilityOf, type OfCellCapabilities } from 'openflare-control'
import {
  containerMigrationInputHash,
  type ContainerMigrationJsonObject,
  type ContainerMigrationRecord,
} from './containerMigrationDriver.js'
import {
  allocateMigrationPublicPorts,
  buildMigrationPublicTcpPlan,
  containerMigrationEndpointDigest,
  type MigrationPublicPortRequest,
} from './containerMigrationEndpoints.js'
import { migrationEnvSecretMetaFromSnapshot } from './containerMigrationShadow.js'
import type { ContainerMigrationCutoverMode } from './containerMigrationState.js'
import { createContainerMigration } from './containerMigrationStore.js'
import type { ContainerSpec } from './containerSpec.js'
import { decryptEnvSnapshot, specWithFrozenEnv } from './containerRollbackState.js'
import type { SecretsCipher } from './secretsCipher.js'

function bareImageDigest(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (/^[0-9a-f]{64}$/.test(value)) return value
  const match = value.match(/@sha256:([0-9a-f]{64})$/) ?? value.match(/^sha256:([0-9a-f]{64})$/)
  return match ? match[1]! : null
}

async function publicTcpPool(pool: Pool, cellId: string) {
  const { rows } = await pool.query('select capabilities from plane_cells where cluster_id=$1', [
    cellId,
  ])
  return publicTcpCapabilityOf((rows[0]?.capabilities as OfCellCapabilities | null) ?? null)
}

/** Persist the same frozen migration coordinates the management route used
 * to derive, for tests that exercise already-present legacy migration rows. */
export async function seedExistingContainerMigrationForTest(
  pool: Pool,
  secrets: SecretsCipher,
  input: {
    containerId: string
    deploymentId: string
    sourceCellId: string
    targetCellId: string
    callerKey: string
    cutoverMode?: ContainerMigrationCutoverMode
    sourceRetentionHours?: number
  }
): Promise<ContainerMigrationRecord> {
  const { rows } = await pool.query(
    `select c.team_id, c.environment_id, d.spec, d.image_digest, d.source_commit,
            snap.ciphertext as env_snapshot_ciphertext, d.env_snapshot_id
       from plane_containers c
       join plane_container_deployments d
         on d.deployment_id=$2 and d.container_id=c.container_id
       left join plane_container_env_snapshots snap on snap.snapshot_id=d.env_snapshot_id
      where c.container_id=$1`,
    [input.containerId, input.deploymentId]
  )
  const row = rows[0]
  if (!row) throw new Error(`migration test fixture deployment missing: ${input.deploymentId}`)
  if (typeof row.env_snapshot_ciphertext !== 'string')
    throw new Error(`migration test fixture snapshot missing: ${input.deploymentId}`)
  const spec = row.spec as ContainerSpec
  const snapshot = decryptEnvSnapshot(
    secrets,
    row.env_snapshot_ciphertext,
    String(row.env_snapshot_id)
  )
  const imageDigest = bareImageDigest(row.image_digest) ?? bareImageDigest(spec.image)
  if (!imageDigest)
    throw new Error(`migration test fixture image digest missing: ${input.deploymentId}`)

  const publicPortRows = await pool.query(
    `select port_name, host_port, allow_cidrs from plane_container_public_ports
      where container_id=$1 and released_at is null order by port_name`,
    [input.containerId]
  )
  const sourceTcp = await publicTcpPool(pool, input.sourceCellId)
  const targetTcp = await publicTcpPool(pool, input.targetCellId)
  const requests: MigrationPublicPortRequest[] = publicPortRows.rows.map((port) => ({
    portName: String(port.port_name),
    sourceHostPort: Number(port.host_port),
    allowCidrs: (port.allow_cidrs as string[]) ?? [],
  }))
  const busyRows = await pool.query(
    `select host_port from plane_container_public_ports
      where cluster_id=$1 and (released_at is null or reusable_after > now())`,
    [input.targetCellId]
  )
  const allocations = allocateMigrationPublicPorts({
    poolRange: targetTcp?.portRange ?? null,
    busyHostPorts: busyRows.rows.map((port) => Number(port.host_port)),
    requests,
  })
  if (!allocations)
    throw new Error(`migration test fixture cannot allocate target public TCP ports`)
  const publicTcpPlan: ContainerMigrationJsonObject = buildMigrationPublicTcpPlan({
    sourceAddress: sourceTcp?.address ?? null,
    targetAddress: targetTcp?.address ?? null,
    allocations,
  })
  const cutoverMode = input.cutoverMode ?? 'manual'
  return createContainerMigration(pool, {
    containerId: input.containerId,
    teamId: String(row.team_id),
    environmentId: String(row.environment_id),
    sourceCellId: input.sourceCellId,
    targetCellId: input.targetCellId,
    deploymentId: input.deploymentId,
    imageDigest,
    specSha256: containerMigrationInputHash(
      specWithFrozenEnv(spec, snapshot) as unknown as ContainerMigrationJsonObject
    ),
    envSnapshotId: String(row.env_snapshot_id),
    envSecretMeta: migrationEnvSecretMetaFromSnapshot(snapshot),
    sourceCommit: row.source_commit == null ? null : String(row.source_commit),
    callerKey: input.callerKey,
    publicTcpPlan,
    confirmationDigest:
      cutoverMode === 'automatic'
        ? containerMigrationEndpointDigest({ targetCellId: input.targetCellId, publicTcpPlan })
        : null,
    cutoverMode,
    ...(input.sourceRetentionHours === undefined
      ? {}
      : { sourceRetentionHours: input.sourceRetentionHours }),
    actorKind: 'admin',
    actorId: 'container-migration-test',
  })
}
