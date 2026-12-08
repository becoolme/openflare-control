export function createBackupJobPoller({ api, executeOne, log = console.error }) {
  let executing = false

  return {
    get executing() {
      return executing
    },

    async pollOnce() {
      if (executing) return
      executing = true
      try {
        let claimed
        try {
          claimed = await api('POST', '/api/internal/backup/jobs/claim', { heartbeat: true })
        } catch (error) {
          log(`[backup-runner] claim poll failed: ${error.message}`)
          return
        }
        if (!claimed?.job) return
        try {
          await executeOne(claimed.job)
        } catch (error) {
          log(
            `[backup-runner] job ${claimed.job.id ?? 'unknown'} escaped its error boundary: ${
              error instanceof Error ? error.message : String(error)
            }`
          )
        }
      } finally {
        executing = false
      }
    },
  }
}
