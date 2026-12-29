const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export const DONE_REPORT_ATTEMPTS = 3
export const DONE_REPORT_RETRY_DELAY_MS = 1_000

/**
 * Report a successful execution without ever turning it into a contradictory
 * failure report. The plane fences completion on status='running', so a retry
 * after a request that timed out but was processed is harmless; a 404 means
 * the job is already terminal or reaped and further retries cannot succeed.
 */
export async function reportBackupDone({
  api,
  jobId,
  attemptCount,
  artifact,
  uploads,
  attempts = DONE_REPORT_ATTEMPTS,
  retryDelayMs = DONE_REPORT_RETRY_DELAY_MS,
  sleep = defaultSleep,
}) {
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    throw new Error('done report attempts must be a positive integer')
  }
  let lastError = null
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await api('POST', `/api/internal/backup/jobs/${jobId}/complete`, {
        outcome: 'done',
        ...(attemptCount === undefined ? {} : { attemptCount }),
        artifact,
        uploads,
      })
      return { reported: true, attempts: attempt }
    } catch (error) {
      lastError = error
      if (error?.status === 404) {
        return { reported: false, notRunning: true, attempts: attempt, error }
      }
      if (attempt < attempts) await sleep(retryDelayMs * attempt)
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError)
  const error = new Error(`done report failed after ${attempts} attempt(s): ${message}`)
  error.cause = lastError
  throw error
}
