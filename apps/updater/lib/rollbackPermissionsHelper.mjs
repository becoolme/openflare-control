#!/usr/bin/env node
/** Entrypoint of the one-shot rollback permissions helper container.
 *
 *  This module ships inside the updater image and is executed with
 *  `docker run --rm --user 0:0 --entrypoint node <self-image>
 *  /app/lib/rollbackPermissionsHelper.mjs`. It restores the legacy config
 *  ownership and modes expected by a pre-#2000 release's reconcile hook,
 *  which the unprivileged updater cannot do itself. It performs exactly one
 *  fixed operation on the mounted config root and env file and never reads
 *  or writes file contents. */
import { restoreLegacyConfigPermissions } from './rollbackPermissions.mjs'

const configRoot = process.env.OPENFLARE_ROLLBACK_CONFIG_ROOT ?? ''
const envFile = process.env.OPENFLARE_ROLLBACK_ENV_FILE ?? ''
const rawUid = process.env.OPENFLARE_ROLLBACK_UID ?? ''

try {
  if (!/^\d+$/.test(rawUid)) {
    throw new Error('OPENFLARE_ROLLBACK_UID must be a non-negative integer')
  }
  const summary = restoreLegacyConfigPermissions({
    configRoot,
    envFile,
    uid: Number(rawUid),
  })
  process.stdout.write(
    `rollback-permissions: restored legacy config permissions (${summary.chmodded} modes, ${summary.chowned} owners updated; ${summary.skippedSymlinks} symlinks skipped)\n`
  )
} catch (error) {
  process.stderr.write(
    `rollback-permissions: ${error instanceof Error ? error.message : String(error)}\n`
  )
  process.exitCode = 1
}
