#!/usr/bin/env node
/** Entrypoint of the one-shot ofctl refresh helper container.
 *
 *  This module ships inside the updater image and is executed with
 *  `docker run --rm --entrypoint node <target-updater-image>
 *  /app/lib/ofctlRefreshHelper.mjs`. It exists as a separate container for the
 *  first upgrade after the replacement machinery lands: the running updater
 *  was created by an older compose file and has no host mount for the CLI, so
 *  the helper supplies its own dedicated mount instead of requiring the new
 *  compose file to have been active already.
 *
 *  It performs exactly one fixed operation: verified replacement of the host
 *  `ofctl` from the target release assets. The updater waits for it and logs
 *  the outcome; a failed replacement never fails the platform upgrade. */
import { applyOfctlRefresh, OFCTL_DESTINATION_NAME, OFCTL_MOUNT_DIR } from './ofctlRefresh.mjs'
import { sigstoreConfigFromEnv } from './releaseSignatureVerification.mjs'
import { execText } from './proc.mjs'

const tag = process.env.OPENFLARE_OFCTL_TARGET ?? ''
const mountDir = process.env.OPENFLARE_OFCTL_MOUNT ?? OFCTL_MOUNT_DIR
const destinationName = process.env.OPENFLARE_OFCTL_DESTINATION ?? OFCTL_DESTINATION_NAME

try {
  if (!tag) throw new Error('OPENFLARE_OFCTL_TARGET is missing')
  // The unsigned-evidence escape hatch deliberately does not reach this path:
  // an unsigned `ofctl` would become root-controlled code on the host. When
  // signature verification is unavailable the installed CLI stays in place.
  const sigstore = sigstoreConfigFromEnv()
  const expectedOfctlSha256 = process.env.OPENFLARE_OFCTL_EXPECTED_SHA256 || null
  const result = await applyOfctlRefresh({
    tag,
    mountDir,
    destinationName,
    sigstore,
    template: process.env.OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE,
    execTextImpl: execText,
    expectedOfctlSha256,
  })
  if (result.state === 'unavailable') {
    process.stdout.write(
      `ofctl: release ${tag} publishes no ofctl asset; the installed CLI was not changed\n`
    )
  } else {
    process.stdout.write(`ofctl: replaced with ${tag} (sha256:${result.sha256})\n`)
  }
} catch (error) {
  process.stderr.write(
    `ofctl: replacement failed: ${error instanceof Error ? error.message : String(error)}\n`
  )
  process.exitCode = 1
}
