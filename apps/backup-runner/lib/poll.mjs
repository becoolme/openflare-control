import { isExecutableJob } from './backup.mjs'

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
        // A compromised plane can return any id/kind; both become filesystem
        // paths and URL segments. Refuse the claim entirely (the plane reaps
        // the untouched job by lease) instead of echoing the hostile value.
        if (!isExecutableJob(claimed.job)) {
          log('[backup-runner] refused a claimed backup job: id or kind outside the expected shape')
          return
        }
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
