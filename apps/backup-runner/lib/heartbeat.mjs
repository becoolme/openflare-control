/**
 * B5: keep a claimed backup job's plane lease alive while it executes.
 *
 * The plane grants a short lease to a claim that asks for heartbeats and
 * fails the job once the lease lapses, so a runner killed mid-pg_dump leaves
 * a visible `failed` row instead of a `running` one that blocks every later
 * backup. A plane that predates leases answers the claim without
 * `heartbeatIntervalMs`; then no heartbeat is sent at all.
 *
 * Heartbeat errors never abort the backup: the plane is the authority, and a
 * reaped job's completion is refused there (404). A 404 heartbeat is logged
 * once as "lease lost" so the operator can correlate.
 */
export function startJobHeartbeat({
  api,
  job,
  log = console.error,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
}) {
  const intervalMs = Number(job?.heartbeatIntervalMs)
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return { stop() {} }
  let lost = false
  let inFlight = false
  const beat = async () => {
    if (lost || inFlight) return
    inFlight = true
    try {
      await api('POST', `/api/internal/backup/jobs/${job.id}/heartbeat`)
    } catch (error) {
      if (error?.status === 404) {
        lost = true
        log(
          `[backup-runner] job ${job.id}: plane no longer considers this job running (lease lost)`
        )
      } else {
        log(`[backup-runner] job ${job.id}: heartbeat failed: ${error?.message ?? String(error)}`)
      }
    } finally {
      inFlight = false
    }
  }
  const timer = setIntervalImpl(() => void beat(), intervalMs)
  timer?.unref?.()
  return {
    stop() {
      clearIntervalImpl(timer)
    },
  }
}
