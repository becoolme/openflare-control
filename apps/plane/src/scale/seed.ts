/**
 * Bulk-load a plane database with the seeded scale profile.
 *
 *   DATABASE_URL=postgresql://... pnpm --filter openflare-plane seed:scale
 *   PLANE_SCALE_PROFILE=smoke ... pnpm --filter openflare-plane seed:scale
 *
 * This is the fixture the scale suite uses. It is safe to repeat: rows are
 * written under a fixed prefix and the previous fixture rows are removed
 * first. Point it at a disposable database; it is not intended for a plane
 * that serves traffic.
 *
 * Set PLANE_SCALE_SCHEMA to load into an isolated schema instead of the
 * connection's default schema; the schema is created if missing.
 */
import { Pool } from 'pg'
import { applySchema } from '../applySchema.js'
import { resetScaleFixture, SCALE_PREFIX, seedScaleFixture } from './fixture.js'
import { resolveScaleProfile } from './profile.js'
import { sqlFragment } from '../sqlFragment.js'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('DATABASE_URL is required')
  process.exit(1)
}

const profile = resolveScaleProfile()
const schema = process.env.PLANE_SCALE_SCHEMA?.trim()
const admin = new Pool({ connectionString: url })
let pool: Pool | undefined
try {
  if (schema) {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) {
      throw new Error('PLANE_SCALE_SCHEMA must be a lowercase SQL identifier')
    }
    await admin.query(`create schema if not exists ${sqlFragment(schema)}`)
  }
  pool = new Pool({
    connectionString: url,
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  })
  await applySchema(pool)
  await resetScaleFixture(pool, SCALE_PREFIX)
  const started = Date.now()
  const seeded = await seedScaleFixture(pool, profile, {
    progress: (message) => console.log(`[scale] ${message}`),
  })
  console.log(
    `[scale] seeded profile=${profile.name} schema=${schema ?? 'default'} in ${Date.now() - started}ms`
  )
  console.log(JSON.stringify(seeded.counts, null, 2))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  await pool?.end().catch(() => {})
  await admin.end().catch(() => {})
}
