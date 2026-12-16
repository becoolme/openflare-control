/** Shared insertion of immutable standalone-container deployments. */
import { randomBytes } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { ContainerSpec } from './containerSpec.js'
import { rows, s, type AdminDeps, type Row } from './admin/context.js'
import type { SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'
import { pruneDeploymentHistory } from './containerDeploymentHistory.js'
import type { PreDeployBackupResult } from './preDeployBackups.js'
import {
  buildEnvSnapshot,
  encryptEnvSnapshot,
  envSnapshotKeys,
  type ContainerSecretValue,
} from './containerRollbackState.js'

export const newDeploymentId = () => 'dep_' + randomBytes(10).toString('hex')
const newEnvSnapshotId = () => 'env_' + randomBytes(10).toString('hex')

export async function secretValues(
  client: AdminDeps | PoolClient,
  cipher: SecretsCipher,
  containerId: string
): Promise<ContainerSecretValue[]> {
  const list = await rows(
    client,
    'select key, value, as_file from plane_container_secrets where container_id=$1 order by key',
    [containerId]
  )
  return list.map((row) => ({
    name: s(row.key),
    value: cipher.decrypt(s(row.value), secretContexts.containerSecret(containerId, s(row.key))),
    asFile: row.as_file === true,
  }))
}

const bareImageDigest = (image: string): string | null => {
  const match = image.match(/@(sha256:[0-9a-f]{64})$/)
  return match?.[1] ?? null
}

export async function insertContainerDeployment(
  client: PoolClient,
  cipher: SecretsCipher,
  containerId: string,
  spec: ContainerSpec,
  cause: string,
  actor: string,
  preDeployBackups: PreDeployBackupResult['backups'] = []
): Promise<Row> {
  const deploymentId = newDeploymentId()
  const snapshotId = newEnvSnapshotId()
  const snapshot = buildEnvSnapshot(spec, await secretValues(client, cipher, containerId))
  await client.query(
    `insert into plane_container_env_snapshots (snapshot_id, container_id, ciphertext)
     values ($1,$2,$3)`,
    [snapshotId, containerId, encryptEnvSnapshot(cipher, snapshot, snapshotId)]
  )
  const [dep] = await rows(
    client,
    `insert into plane_container_deployments
       (deployment_id, container_id, spec, cause, created_by, image_digest, freeze_state,
        env_snapshot_id, env_keys, source_commit, pre_deploy_backups, status, source, activated_at)
     values ($1,$2,$3,$4,$5,$6,'frozen',$7,$8,$9,$10,'ACTIVE','image',now()) returning *`,
    [
      deploymentId,
      containerId,
      JSON.stringify(spec),
      cause,
      actor,
      bareImageDigest(spec.image),
      snapshotId,
      JSON.stringify(envSnapshotKeys(snapshot)),
      null,
      JSON.stringify(preDeployBackups.map((backup) => ({ ...backup }))),
    ]
  )
  await client.query(
    'update plane_containers set active_deployment_id=$2, updated_at=now() where container_id=$1',
    [containerId, dep!.deployment_id]
  )
  await pruneDeploymentHistory(client, containerId)
  return dep!
}
