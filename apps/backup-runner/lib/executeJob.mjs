import { checksumSidecarName, executeBackup } from './backup.mjs'
import { scrubCredentialValues, scrubUrlCredentials, uploadToS3 } from './s3.mjs'
import { destinationStillEnabled, throttledDestinationCheck } from './retentionOps.mjs'
import { startJobHeartbeat } from './heartbeat.mjs'
import { reportBackupDone } from './completionReport.mjs'

/** Typed lease-loss reason: the process machinery preserves it (rather than
 *  wrapping it) so the plane-visible failure says exactly why the work was
 *  cancelled. */
export function backupLeaseLostError(jobId) {
  const error = new Error(
    'backup lease lost: the plane no longer considers this job running, cancelling local work'
  )
  error.name = 'BackupLeaseLostError'
  error.code = 'BACKUP_LEASE_LOST'
  error.jobId = jobId
  return error
}

/**
 * Execute one claimed job and report its outcome. Reporting a successful
 * execution is deliberately outside the execution failure boundary: a backup
 * that executed must never be contradicted by outcome=failed merely because
 * the done report itself timed out. Dependencies are injectable so this
 * boundary is exercised without booting the daemon composition.
 */
export async function executeBackupJob({
  config,
  job,
  api,
  sweepAfterAttempt,
  executeBackupImpl = executeBackup,
  startHeartbeatImpl = startJobHeartbeat,
  reportDoneImpl = reportBackupDone,
  uploadToS3Impl = uploadToS3,
  destinationStillEnabledImpl = destinationStillEnabled,
  throttledDestinationCheckImpl = throttledDestinationCheck,
  logger = console,
}) {
  // Confirmed lease loss (a heartbeat 404) aborts the local pipeline: the
  // plane has reaped the job, so its completion would be refused and every
  // further byte is wasted work that still holds the single backup slot.
  const cancellation = new AbortController()
  const heartbeat = startHeartbeatImpl({
    api,
    job,
    onLeaseLost: () => cancellation.abort(backupLeaseLostError(job.id)),
  })
  const reportFailure = async (error) => {
    const message = scrubUrlCredentials(
      error instanceof Error ? error.message : String(error)
    ).slice(0, 2000)
    logger.error(`[backup-runner] job ${job.id} failed: ${message}`)
    await api('POST', `/api/internal/backup/jobs/${job.id}/complete`, {
      outcome: 'failed',
      ...(job.attemptCount === undefined ? {} : { attemptCount: job.attemptCount }),
      error: message,
    }).catch((reportError) => {
      logger.error(
        `[backup-runner] job ${job.id}: failure report itself failed: ${reportError.message}`
      )
    })
  }
  try {
    let doneReport = null
    try {
      const artifact = await executeBackupImpl({
        config,
        kind: job.kind,
        jobId: job.id,
        signal: cancellation.signal,
      })
      // Offsite copies are dynamic: the destination set is pulled fresh for
      // every job, so operator changes through the console apply to the very
      // next backup without touching this service. Uploads run concurrently
      // and report per destination — the artifact decides done/failed, while
      // a failing target neither blocks nor hides the others; its red row is
      // the honest signal the operator acts on.
      let uploads = []
      try {
        const fetchedDestinations = (await api('GET', '/api/internal/backup/destinations'))
          ?.destinations
        const destinations = (Array.isArray(fetchedDestinations) ? fetchedDestinations : []).filter(
          (dest) => dest !== null && typeof dest === 'object'
        )
        // A destination is a stale authorization snapshot: the operator can
        // disable or retarget it while a job — or a long multipart upload —
        // is in flight. Revalidate the fetched snapshot against the live
        // list immediately before each upload and, for multipart copies,
        // between parts (throttled: one revalidation per destination per
        // few seconds, never one per part). The revalidation compares the
        // endpoint, bucket, credentials, region and prefix, and fails
        // closed when it cannot be completed, so a changed or unconfirmed
        // destination is skipped or aborted rather than used as fetched.
        const raceCancellation = async (operation) => {
          if (cancellation.signal.aborted) return false
          /** @type {(() => void) | null} */
          let onAbort = null
          const aborted = new Promise((resolve) => {
            onAbort = () => resolve(false)
            cancellation.signal.addEventListener('abort', onAbort, { once: true })
          })
          try {
            const verdict = await Promise.race([Promise.resolve().then(operation), aborted])
            return cancellation.signal.aborted ? false : verdict
          } finally {
            if (onAbort) cancellation.signal.removeEventListener('abort', onAbort)
          }
        }
        const stillEnabled = (destination) =>
          raceCancellation(() => destinationStillEnabledImpl(api, destination))
        const throttledContinue = (destination) => {
          const check = throttledDestinationCheckImpl(api, destination)
          return () => raceCancellation(check)
        }
        uploads = await Promise.all(
          destinations.map(async (dest) => {
            // The key this attempt is about to write. Set before the upload
            // starts so a failure after the object may have landed (lost
            // response, disabled mid-flight, sidecar failure) still records
            // where a copy may exist; deleting a key that never landed is a
            // no-op, while forgetting a landed copy strands it silently.
            let attemptedKey = null
            try {
              if (!(await stillEnabled(dest))) {
                logger.log(
                  `[backup-runner] job ${job.id}: destination '${dest.name}' disabled or changed before upload, skipping`
                )
                return {
                  destinationId: dest.id,
                  name: dest.name,
                  status: 'failed',
                  error: 'destination disabled or changed before upload',
                }
              }
              const s3Target = {
                endpoint: dest.endpoint,
                bucket: dest.bucket,
                accessKey: dest.accessKey,
                secretKey: dest.secretKey,
                region: dest.region,
                prefix: dest.prefix,
              }
              attemptedKey = `${dest.prefix}/${artifact.file}`
              const uploaded = await uploadToS3Impl(
                s3Target,
                `${config.backupDir}/${artifact.file}`,
                artifact.file,
                { shouldContinue: throttledContinue(dest), signal: cancellation.signal }
              )
              attemptedKey = uploaded.key
              // The checksum sidecar travels with the offsite copy as a
              // corruption check only. It is uploaded under the same
              // credentials and prefix as the artifact, so it is not a trust
              // gate: scripts/restore.sh requires the independently recorded
              // console/API artifactSha256 (--sha256) for a root restore.
              if (!(await stillEnabled(dest))) {
                throw new Error(
                  'destination disabled or changed while the artifact upload was in flight'
                )
              }
              await uploadToS3Impl(
                s3Target,
                `${config.backupDir}/${checksumSidecarName(artifact.file)}`,
                checksumSidecarName(artifact.file),
                { signal: cancellation.signal }
              )
              logger.log(
                `[backup-runner] job ${job.id}: uploaded to '${dest.name}' s3://${dest.bucket}/${uploaded.key}`
              )
              // Record where this copy actually went, not just its key: if
              // the destination is later pointed at another bucket or
              // endpoint, retention needs the upload-time target to avoid
              // deleting (and reporting success for) the wrong bucket.
              return {
                destinationId: dest.id,
                name: dest.name,
                status: 'done',
                key: uploaded.key,
                endpoint: dest.endpoint,
                bucket: dest.bucket,
                region: dest.region,
              }
            } catch (error) {
              // Scrub with this destination's exact credentials, not only URL
              // userinfo: the plane-side scrub list is built from rows that
              // exist at completion time, so a destination deleted mid-job
              // would otherwise echo its keys into backup history. Exact-match
              // scrubbing here is race-free because the credentials in play are
              // the ones this attempt actually used.
              const message = scrubCredentialValues(
                scrubUrlCredentials(error instanceof Error ? error.message : String(error)),
                [dest.accessKey, dest.secretKey]
              ).slice(0, 500)
              logger.error(
                `[backup-runner] job ${job.id}: upload to '${dest.name}' failed: ${message}`
              )
              return {
                destinationId: dest.id,
                name: dest.name,
                status: 'failed',
                ...(attemptedKey
                  ? {
                      key: attemptedKey,
                      endpoint: dest.endpoint,
                      bucket: dest.bucket,
                      region: dest.region,
                    }
                  : {}),
                error: message,
              }
            }
          })
        )
      } catch (error) {
        if (cancellation.signal.aborted) throw cancellation.signal.reason
        // The destination LIST failing is not a backup failure — the artifact
        // exists locally. Report zero uploads and let the log carry the why.
        logger.error(
          `[backup-runner] job ${job.id}: destination fetch failed: ${scrubUrlCredentials(error.message)}`
        )
      }
      doneReport = { artifact, uploads }
    } catch (error) {
      await reportFailure(error)
    }

    if (doneReport && cancellation.signal.aborted) {
      doneReport = null
      await reportFailure(cancellation.signal.reason)
    }

    if (doneReport) {
      // Reporting is deliberately outside the execution failure boundary: a
      // backup that executed and uploaded successfully must never be turned
      // into outcome=failed merely because the done report timed out. Retry
      // the same idempotent report; if the plane already processed it, its
      // status fence turns the retry into a harmless 404.
      try {
        const report = await reportDoneImpl({
          api,
          jobId: job.id,
          attemptCount: job.attemptCount,
          artifact: doneReport.artifact,
          uploads: doneReport.uploads,
        })
        if (!report.reported) {
          logger.error(
            `[backup-runner] job ${job.id}: done report reached a plane that no longer considers the job running`
          )
        }
      } catch (error) {
        logger.error(
          `[backup-runner] job ${job.id}: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  } finally {
    heartbeat.stop()
  }
  // Awaited so the retention sweep stays inside the poller's single-flight window;
  // every request it makes is now bounded by a timeout.
  await sweepAfterAttempt()
}
