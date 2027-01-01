/**
 * Break-glass: clear the admin's second factor. Run inside the plane
 * container, e.g.
 *
 *   docker compose exec plane sh -c \
 *     'DATABASE_URL=$(cat /run/secrets/database_url) node dist/mfaBreakGlass.js --reset-admin'
 */
import { Pool } from 'pg'
import { breakGlassResetAdmin } from './mfa/breakGlass.js'

const args = process.argv.slice(2)
if (args.length !== 1 || args[0] !== '--reset-admin') {
  console.error(
    'usage: node dist/mfaBreakGlass.js --reset-admin\n' +
      "  Clears the admin's second factor and recovery codes and ends every admin console session."
  )
  process.exit(2)
}

const url = process.env.DATABASE_URL
if (!url) {
  console.error('DATABASE_URL is required')
  process.exit(2)
}

const pool = new Pool({ connectionString: url })
try {
  const result = await breakGlassResetAdmin(pool)
  console.log(
    `admin second factor ${result.totpRemoved ? 'cleared' : 'was not enrolled'}; ` +
      `recovery codes deleted=${result.recoveryCodesDeleted} sessions ended=${result.sessionsRevoked}`
  )
  console.log('audit event auth.mfa.reset recorded; notification auth.mfa.break_glass queued')
} catch (error) {
  console.error('break-glass failed:', error instanceof Error ? error.message : error)
  process.exitCode = 1
} finally {
  await pool.end()
}
