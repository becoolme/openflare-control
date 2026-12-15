/** Database access for the singleton PostgreSQL template CA. */
import type { PoolClient } from 'pg'
import { publicTcpCapabilityOf, type OfCellCapabilities } from 'openflare-control'
import {
  POSTGRES_SERVER_CERT_SECRET,
  POSTGRES_SERVER_KEY_SECRET,
  generatePostgresTlsCa,
  issuePostgresServerCertificate,
  postgresCertificateNames,
  type PostgresServerCertificateMaterial,
  type PostgresTlsCaMaterial,
} from './postgresTls.js'
import type { SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'
import { rows, s } from './admin/context.js'

const CA_ID = 'default'

/**
 * Read or create the CA inside the caller's transaction. Creation is rare,
 * but every concurrent template create must agree on one CA; the transaction
 * advisory lock serialises that first insert.
 */
export async function ensurePostgresTlsCa(
  client: PoolClient,
  secrets: SecretsCipher,
  now = new Date()
): Promise<PostgresTlsCaMaterial> {
  await client.query(`select pg_advisory_xact_lock(hashtext('plane_postgres_tls_ca'))`)
  const [existing] = await rows(
    client,
    `select certificate_pem, private_key, not_before, not_after
       from plane_postgres_tls_ca where id=$1`,
    [CA_ID]
  )
  if (existing) {
    return {
      certificatePem: s(existing.certificate_pem),
      privateKeyPem: secrets.decrypt(
        s(existing.private_key),
        secretContexts.postgresTlsCaPrivateKey(CA_ID)
      ),
      notBefore: new Date(s(existing.not_before)),
      notAfter: new Date(s(existing.not_after)),
    }
  }
  const generated = await generatePostgresTlsCa(now)
  await client.query(
    `insert into plane_postgres_tls_ca
       (id, certificate_pem, private_key, not_before, not_after)
     values ($1,$2,$3,$4,$5)`,
    [
      CA_ID,
      generated.certificatePem,
      secrets.encrypt(generated.privateKeyPem, secretContexts.postgresTlsCaPrivateKey(CA_ID)),
      generated.notBefore,
      generated.notAfter,
    ]
  )
  return generated
}

/**
 * Issue a platform-CA server certificate for one PostgreSQL template
 * container and store both secret files in the caller's transaction,
 * replacing any previous values. Used when a container that predates the
 * platform CA moves onto the template command that reads those files.
 */
export async function storePostgresServerCertificate(
  client: PoolClient,
  secrets: SecretsCipher,
  container: { containerId: string; name: string; capabilities: OfCellCapabilities | null },
  now = new Date()
): Promise<PostgresServerCertificateMaterial> {
  const ca = await ensurePostgresTlsCa(client, secrets, now)
  const pool = publicTcpCapabilityOf(container.capabilities)
  const material = await issuePostgresServerCertificate(
    ca,
    postgresCertificateNames(`${container.name}.internal`, pool?.address),
    now
  )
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
        container.containerId,
        key,
        secrets.encrypt(value, secretContexts.containerSecret(container.containerId, key)),
      ]
    )
  return material
}
