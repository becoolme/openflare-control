/**
 * B5: keep a claimed backup job's plane lease alive while it executes.
 *
 * The plane grants a short lease to a claim that asks for heartbeats and
 * fails the job once the lease lapses, so a runner killed mid-pg_dump leaves
 * a visible `failed` row instead of a `running` one that blocks every later
 * backup. A plane that predates leases answers the claim without
 * `heartbeatIntervalMs`; then no heartbeat is sent at all. The interval is
 * peer-controlled input, so only a bounded safe integer reaches setInterval;
 * any other value is treated like a missing interval.
 *
 * Heartbeat errors never abort the backup — the plane is the authority and a
 * transiently unreachable plane must not kill healthy local work — with one
 * exception: a 404 means the plane has positively reaped this job, so its
 * completion would be refused and every further byte is wasted. Then the
 * lease-loss callback cancels the local pipeline exactly once.
 */
const MIN_HEARTBEAT_INTERVAL_MS = 1_000
const MAX_HEARTBEAT_INTERVAL_MS = 60 * 60_000

export function startJobHeartbeat({
  api,
  job,
  log = console.error,
  onLeaseLost,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
}) {
  const intervalMs = job?.heartbeatIntervalMs
  if (intervalMs === undefined) return { stop() {} }
  if (
    typeof intervalMs !== 'number' ||
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < MIN_HEARTBEAT_INTERVAL_MS ||
    intervalMs > MAX_HEARTBEAT_INTERVAL_MS
  ) {
    log(
      '[backup-runner] claimed job heartbeat interval is not a safe integer between 1000 and 3600000 ms; heartbeats disabled'
    )
    return { stop() {} }
  }
  let lost = false
  let inFlight = false
  const beat = async () => {
    if (lost || inFlight) return
    inFlight = true
    try {
      await api(
        'POST',
        `/api/internal/backup/jobs/${job.id}/heartbeat`,
        job.attemptCount === undefined ? undefined : { attemptCount: job.attemptCount }
      )
    } catch (error) {
      if (error?.status === 404) {
        lost = true
        log(
          `[backup-runner] job ${job.id}: plane no longer considers this job running (lease lost)`
        )
        // A reaped job's completion is refused at the plane, so every further
        // byte of local work is wasted: let the caller cancel the pipeline.
        // Heartbeats stop either way — renewing a lost lease is impossible.
        try {
          onLeaseLost?.()
        } catch (callbackError) {
          log(
            `[backup-runner] job ${job.id}: lease-loss callback failed: ${
              callbackError instanceof Error ? callbackError.message : String(callbackError)
            }`
          )
        }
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
    get leaseLost() {
      return lost
    },
  }
}
