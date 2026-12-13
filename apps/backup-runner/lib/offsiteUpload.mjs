/** Offsite upload orchestration with licence revalidation.
 *
 * The destination list is a snapshot taken at job start; a destination the
 * operator disables because the bucket is compromised must not keep receiving
 * the remainder of a backup. Two recheck points: once immediately before the
 * upload starts, and — throttled — between multipart parts. The internal
 * endpoint answers enabled rows only, so presence in the fresh list is the
 * whole verdict. A recheck that itself fails (plane error, timeout) fails
 * open: the threat is a compromised bucket, not a degraded plane, and killing
 * every offsite copy over a transient blip would be the worse availability
 * outcome. */

import { uploadToS3 } from './s3.mjs'

/** Minimum interval between mid-upload licence rechecks per destination. */
export const RECHECK_INTERVAL_MS = 30_000

/** Whether the destination is still present — hence still enabled — in the
 * freshest list. */
export function destinationStillLicensed(dest, freshList) {
  return freshList.some((row) => row.id === dest.id)
}

/**
 * Upload one artifact (and its checksum sidecar) to one destination with
 * licence revalidation. Returns the per-destination report entry.
 */
export async function uploadForDestination({
  dest,
  artifactPath,
  artifactName,
  sidecarPath,
  sidecarName,
  fetchDestinations,
  upload = uploadToS3,
  recheckIntervalMs = RECHECK_INTERVAL_MS,
  scrub,
  jobId,
  log,
  errorLog,
}) {
  const report = (status, extra) => ({
    destinationId: dest.id,
    name: dest.name,
    status,
    ...extra,
  })
  const s3Target = {
    endpoint: dest.endpoint,
    bucket: dest.bucket,
    accessKey: dest.accessKey,
    secretKey: dest.secretKey,
    region: dest.region,
    prefix: dest.prefix,
  }
  const freshEnabled = async () => {
    try {
      return (await fetchDestinations()) ?? []
    } catch {
      // undecidable recheck — see the module comment for why this fails open
      return null
    }
  }
  const licensedNow = async () => {
    const fresh = await freshEnabled()
    if (fresh === null) return true
    return destinationStillLicensed(dest, fresh)
  }

  if (!(await licensedNow())) {
    errorLog(
      `[backup-runner] job ${jobId}: '${dest.name}' was disabled before the upload started — skipped`
    )
    return report('failed', { error: 'destination disabled before upload started' })
  }

  let lastRecheck = 0
  const shouldContinue = async () => {
    const now = Date.now()
    if (now - lastRecheck < recheckIntervalMs) return true
    lastRecheck = now
    return licensedNow()
  }

  try {
    const uploaded = await upload(s3Target, artifactPath, artifactName, { shouldContinue })
    await upload(s3Target, sidecarPath, sidecarName)
    log(
      `[backup-runner] job ${jobId}: uploaded to '${dest.name}' s3://${dest.bucket}/${uploaded.key}`
    )
    return report('done', { key: uploaded.key })
  } catch (error) {
    const aborted = error && error.aborted === true
    const message = scrub(error instanceof Error ? error.message : String(error)).slice(0, 500)
    errorLog(
      `[backup-runner] job ${jobId}: upload to '${dest.name}' ${aborted ? 'aborted (destination disabled mid-upload)' : 'failed'}: ${message}`
    )
    return report('failed', {
      error: aborted ? 'destination disabled mid-upload' : message,
    })
  }
}
