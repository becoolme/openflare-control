import { Pool } from 'pg'
import { applySchema } from './applySchema.js'
import { requireEnvSecret } from './envSecret.js'
import { createSecretsCipher } from './secretsCipher.js'
import { migrateSecretsCipherToV2 } from './secretCipherMigration.js'

const url = requireEnvSecret('DATABASE_URL')
const secretsKey = requireEnvSecret('PLANE_SECRETS_KEY')
if (secretsKey.length < 32) throw new Error('PLANE_SECRETS_KEY must be at least 32 characters')
const pool = new Pool({ connectionString: url })
try {
  await applySchema(pool)
  const migration = await migrateSecretsCipherToV2(pool, createSecretsCipher(secretsKey))
  console.log(
    migration.alreadyCompleted
      ? 'openflare-plane schema applied; secrets cipher migration already complete'
      : `openflare-plane schema applied; secrets cipher migration complete: resealed ${migration.resealed} values, validated ${migration.validated}`
  )
} finally {
  await pool.end()
}
