/** Database access for the singleton PostgreSQL template CA. */
import type { PoolClient } from 'pg'
import { generatePostgresTlsCa, type PostgresTlsCaMaterial } from './postgresTls.js'
import type { SecretsCipher } from './secretsCipher.js'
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
      privateKeyPem: secrets.decrypt(s(existing.private_key)),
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
      secrets.encrypt(generated.privateKeyPem),
      generated.notBefore,
      generated.notAfter,
    ]
  )
  return generated
}
