/**
 * Automatic rotation of platform-CA PostgreSQL server certificates.
 *
 * Rotation is an ordinary immutable deployment plus its signed publication in
 * one transaction. The deployment does not change the user-visible spec; its
 * frozen environment snapshot changes because the two secret files change.
 */
import type { Pool, PoolClient } from 'pg'
import type { SnapshotSigningContext } from 'openflare-control'
import { publicTcpCapabilityOf, type OfCellCapabilities } from 'openflare-control'
import type { ContainerSpec } from './containerSpec.js'
import { rows, s, type Row } from './admin/context.js'
import { insertAuditEvent } from './audit.js'
import { containerLock } from './containerLocks.js'
import { insertContainerDeployment } from './containerDeploymentInsert.js'
import { mutateCellAndPublish } from './publish.js'
import {
  POSTGRES_SERVER_CERT_SECRET,
  POSTGRES_SERVER_KEY_SECRET,
  POSTGRES_SERVER_CERTIFICATE_ROTATE_BEFORE_MS,
  certificateCoversNames,
  inspectPostgresServerCertificate,
  issuePostgresServerCertificate,
  postgresCertificateMatchesPrivateKey,
  postgresCertificateNames,
  postgresCommandUsesTlsSecretFiles,
  type PostgresServerCertificateInfo,
} from './postgresTls.js'
import { ensurePostgresTlsCa } from './postgresTlsStore.js'
import type { SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'

export interface PostgresTlsRotationDeps {
  pool: Pool
  signing?: SnapshotSigningContext | null
  secrets: SecretsCipher
}

export interface PostgresTlsRotationSummary {
  scanned: number
  rotated: number
  skipped: number
  errors: { containerId: string; error: string }[]
}

type RotationReason = 'missing' | 'invalid' | 'issuer' | 'key-mismatch' | 'names' | 'expiry'

function decryptOrNull(
  cipher: SecretsCipher,
  stored: unknown,
  context: Parameters<SecretsCipher['decrypt']>[1]
): string | null {
  if (typeof stored !== 'string' || stored.length === 0) return null
  try {
    return cipher.decrypt(stored, context)
  } catch {
    // ignore: undecryptable stored material is treated as missing and reissued
    return null
  }
}

export function postgresServerCertificateRotationReason(
  info: PostgresServerCertificateInfo | null,
  matchesPrivateKey: boolean,
  requiredNames: readonly string[],
  now: Date
): RotationReason | null {
  if (!info) return 'invalid'
  if (!info.issuedByCa) return 'issuer'
  if (!matchesPrivateKey) return 'key-mismatch'
  if (!certificateCoversNames(info, requiredNames)) return 'names'
  if (info.notAfter.getTime() - now.getTime() <= POSTGRES_SERVER_CERTIFICATE_ROTATE_BEFORE_MS)
    return 'expiry'
  return null
}

async function certificateEvaluation(
  cipher: SecretsCipher,
  row: Row,
  caCertificatePem: string,
  requiredNames: readonly string[],
  now: Date
): Promise<{
  reason: RotationReason | null
  certificatePem: string | null
  keyPem: string | null
}> {
  const containerId = s(row.container_id)
  const certificatePem = decryptOrNull(
    cipher,
    row.cert_value,
    secretContexts.containerSecret(containerId, POSTGRES_SERVER_CERT_SECRET)
  )
  const keyPem = decryptOrNull(
    cipher,
    row.key_value,
    secretContexts.containerSecret(containerId, POSTGRES_SERVER_KEY_SECRET)
  )
  if (!certificatePem || !keyPem) return { reason: 'missing', certificatePem, keyPem }
  const info = await inspectPostgresServerCertificate(certificatePem, caCertificatePem)
  const matchesPrivateKey = postgresCertificateMatchesPrivateKey(certificatePem, keyPem)
  return {
    reason: postgresServerCertificateRotationReason(info, matchesPrivateKey, requiredNames, now),
    certificatePem,
    keyPem,
  }
}

function requiredNamesFor(row: Row): string[] {
  const capabilities = row.capabilities as OfCellCapabilities | null
  const pool = publicTcpCapabilityOf(capabilities)
  return postgresCertificateNames(`${s(row.name)}.internal`, pool?.address)
}

async function rotateCandidate(
  deps: PostgresTlsRotationDeps,
  candidate: Row,
  now: Date
): Promise<'rotated' | 'skipped'> {
  const containerId = s(candidate.container_id)
  const team = s(candidate.team_id)
  const cell = s(candidate.cluster_id)
  const name = s(candidate.name)
  const mutation = await mutateCellAndPublish(
    deps,
    {
      cellId: cell,
      cause: 'POSTGRES_TLS_ROTATION',
      target: { workerId: containerId, requestTeamId: team },
      beforeCellLock: containerLock(team, cell, name),
    },
    async (client: PoolClient) => {
      const [locked] = await rows(
        client,
        `select c.container_id, c.team_id, c.cluster_id, c.name, d.spec,
                cert.value as cert_value, key.value as key_value,
                cells.capabilities
           from plane_containers c
           join plane_container_deployments d on d.deployment_id=c.active_deployment_id
           left join plane_container_secrets cert
             on cert.container_id=c.container_id and cert.key=$2
           left join plane_container_secrets key
             on key.container_id=c.container_id and key.key=$3
           left join plane_cells cells on cells.cluster_id=c.cluster_id
          where c.container_id=$1 and c.deleted_at is null
          for update of c`,
        [containerId, POSTGRES_SERVER_CERT_SECRET, POSTGRES_SERVER_KEY_SECRET]
      )
      if (!locked) return { rotate: false as const }
      const [activeMigration] = await rows(
        client,
        `select migration_id from plane_container_migrations
          where container_id=$1 and state not in ('done','rolled-back') limit 1`,
        [containerId]
      )
      if (activeMigration) return { rotate: false as const }
      const spec = locked.spec as ContainerSpec | null
      if (!spec || !postgresCommandUsesTlsSecretFiles(spec.command))
        return { rotate: false as const }
      const ca = await ensurePostgresTlsCa(client, deps.secrets, now)
      const requiredNames = requiredNamesFor(locked)
      const evaluation = await certificateEvaluation(
        deps.secrets,
        locked,
        ca.certificatePem,
        requiredNames,
        now
      )
      if (!evaluation.reason) return { rotate: false as const }
      const material = await issuePostgresServerCertificate(ca, requiredNames, now)
      for (const [key, value] of [
        [POSTGRES_SERVER_CERT_SECRET, material.certificateChainPem],
        [POSTGRES_SERVER_KEY_SECRET, material.privateKeyPem],
      ] as const)
        await client.query(
          `insert into plane_container_secrets (container_id, key, value, as_file)
           values ($1,$2,$3,true)
           on conflict (container_id, key) do update
             set value=excluded.value, as_file=true, updated_at=now()`,
          [
            containerId,
            key,
            deps.secrets.encrypt(value, secretContexts.containerSecret(containerId, key)),
          ]
        )
      const deployment = await insertContainerDeployment(
        client,
        deps.secrets,
        containerId,
        spec,
        'POSTGRES_TLS_ROTATION',
        'system:postgres-tls-rotation'
      )
      await insertAuditEvent(client, {
        actorKind: 'system',
        actorId: 'postgres-tls-rotation',
        teamId: team,
        action: 'container.postgresTls.rotate',
        resourceKind: 'container',
        resourceId: containerId,
        details: {
          containerName: name,
          deploymentId: s(deployment.deployment_id),
          reason: evaluation.reason,
          notAfter: material.notAfter.toISOString(),
          names: material.names,
        },
      })
      return { rotate: true as const }
    }
  )
  return mutation.result.rotate ? 'rotated' : 'skipped'
}

/**
 * Scan one bounded batch in random order. A deterministic order would scan the
 * same head of the fleet every pass, so containers past the batch limit would
 * never rotate; random ordering converges every container over repeated passes.
 * Candidates are revalidated inside their container lock before anything is
 * written, so a concurrent operator deploy or a migration freeze never gets
 * overwritten by stale scan output.
 */
export async function rotatePostgresTemplateCertificatesOnce(
  deps: PostgresTlsRotationDeps,
  now = new Date(),
  limit = 16
): Promise<PostgresTlsRotationSummary> {
  const candidates = await rows(
    deps,
    `select c.container_id, c.team_id, c.cluster_id, c.name, d.spec,
            cert.value as cert_value, key.value as key_value,
            cells.capabilities
       from plane_containers c
       join plane_container_deployments d on d.deployment_id=c.active_deployment_id
       left join plane_container_secrets cert
         on cert.container_id=c.container_id and cert.key=$2
       left join plane_container_secrets key
         on key.container_id=c.container_id and key.key=$3
       left join plane_cells cells on cells.cluster_id=c.cluster_id
      where c.template_id='postgres'
        and c.deleted_at is null
        and d.spec::text like '%/run/secrets/OPENFLARE_POSTGRES_SERVER_CERT%'
        and not exists (
          select 1 from plane_container_migrations m
           where m.container_id=c.container_id and m.state not in ('done','rolled-back')
        )
      order by random()
      limit $1`,
    [limit, POSTGRES_SERVER_CERT_SECRET, POSTGRES_SERVER_KEY_SECRET]
  )
  const summary: PostgresTlsRotationSummary = { scanned: 0, rotated: 0, skipped: 0, errors: [] }
  // Read only the public CA certificate for scan-only evaluation. Rotation
  // itself unlocks the signing key transactionally when a leaf must be issued.
  const [caRow] = await rows(
    deps,
    `select certificate_pem from plane_postgres_tls_ca where id='default'`
  )
  const caCertificatePem = caRow ? s(caRow.certificate_pem) : null
  for (const candidate of candidates) {
    const spec = candidate.spec as ContainerSpec | null
    if (!spec || !postgresCommandUsesTlsSecretFiles(spec.command)) continue
    summary.scanned += 1
    try {
      let rotate = true
      if (caCertificatePem) {
        const evaluation = await certificateEvaluation(
          deps.secrets,
          candidate,
          caCertificatePem,
          requiredNamesFor(candidate),
          now
        )
        rotate = evaluation.reason !== null
      }
      if (!rotate) {
        summary.skipped += 1
        continue
      }
      const result = await rotateCandidate(deps, candidate, now)
      if (result === 'rotated') summary.rotated += 1
      else summary.skipped += 1
    } catch (error) {
      // ignore: per-container failures go to summary.errors, which the scan job logs
      summary.errors.push({
        containerId: s(candidate.container_id),
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return summary
}
