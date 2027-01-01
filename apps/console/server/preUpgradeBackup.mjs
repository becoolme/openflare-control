import { readBoundedResponseJson } from './httpResponse.mjs'

export const PRE_UPGRADE_BACKUP_DEADLINE_MS = 8 * 60_000
export const PRE_UPGRADE_ENQUEUE_TIMEOUT_MS = 30_000
export const PRE_UPGRADE_POLL_TIMEOUT_MS = 15_000
export const PRE_UPGRADE_POLL_INTERVAL_MS = 2_000

const errorMessage = (error) => (error instanceof Error ? error.message : String(error))

/**
 * Race an operation against an abort signal that fires after `timeoutMs`.
 * The signal is passed to fetch so the underlying request is aborted too; the
 * race keeps the bound even when a fetch implementation ignores the signal.
 */
async function withRequestTimeout(timeoutMs, operation) {
  const bound = Math.max(1, Math.ceil(timeoutMs))
  const signal = AbortSignal.timeout(bound)
  const timeout = new Promise((_, reject) => {
    const fail = () => reject(new Error(`timed out after ${bound}ms`))
    if (signal.aborted) fail()
    else signal.addEventListener('abort', fail, { once: true })
  })
  return await Promise.race([Promise.resolve().then(() => operation(signal)), timeout])
}

/**
 * Pre-upgrade backup orchestration. The official update path snapshots the
 * control plane before the updater touches anything: enqueue through the
 * plane's backup queue, poll the job row, fail closed if the backup cannot
 * be produced. A failed backup aborts the upgrade with an honest error —
 * upgrading without a restore point is the operator's explicit decision,
 * never a silent default. Operators calling the updater API directly bypass
 * this by construction; the guarantee covers the console path.
 *
 * Every request is bounded by a timeout capped by the remaining deadline, and
 * unread response bodies are cancelled so failed polls do not strand pooled
 * connections.
 */
export async function runPreUpgradeBackup({
  planeUrl,
  adminToken,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  deadlineMs = PRE_UPGRADE_BACKUP_DEADLINE_MS,
  enqueueTimeoutMs = PRE_UPGRADE_ENQUEUE_TIMEOUT_MS,
  pollTimeoutMs = PRE_UPGRADE_POLL_TIMEOUT_MS,
  pollIntervalMs = PRE_UPGRADE_POLL_INTERVAL_MS,
} = {}) {
  const headers = {
    authorization: `Bearer ${adminToken}`,
    'content-type': 'application/json',
  }
  const deadline = now() + deadlineMs
  const remaining = () => deadline - now()

  let enqueueResult
  try {
    enqueueResult = await withRequestTimeout(
      Math.min(enqueueTimeoutMs, Math.max(1, remaining())),
      async (signal) => {
        const enqueue = await fetchImpl(`${planeUrl}/api/v1/backups`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ kind: 'pre-upgrade' }),
          signal,
        })
        if (!enqueue.ok) {
          const text = await enqueue.text().catch(() => '')
          return {
            ok: false,
            error: `backup enqueue failed: HTTP ${enqueue.status} ${text.slice(0, 200)}`,
          }
        }
        const { data } = await readBoundedResponseJson(
          enqueue,
          1024 * 1024,
          'backup enqueue response'
        )
        if (!data?.id) {
          return { ok: false, error: 'backup enqueue failed: response had no backup id' }
        }
        return { ok: true, id: data.id }
      }
    )
  } catch (error) {
    return {
      ok: false,
      error: `pre-upgrade backup enqueue failed: ${errorMessage(error)}`,
    }
  }
  if (!enqueueResult.ok) return enqueueResult

  while (remaining() > 0) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, remaining())))
    const pollRemaining = remaining()
    if (pollRemaining <= 0) break
    let job
    try {
      job = await withRequestTimeout(Math.min(pollTimeoutMs, pollRemaining), async (signal) => {
        const status = await fetchImpl(
          `${planeUrl}/api/v1/backups/${encodeURIComponent(enqueueResult.id)}`,
          { headers, signal }
        )
        if (!status.ok) {
          await status.body?.cancel().catch(() => {})
          return null
        }
        const body = await readBoundedResponseJson(status, 64 * 1024, 'backup status response')
        return body?.data?.backup ?? null
      })
    } catch {
      // A timed-out or failed poll is treated like a non-OK poll: keep polling
      // until the job reports a terminal state or the deadline passes.
      continue
    }
    if (!job) continue
    if (job.status === 'done') return { ok: true, job }
    if (job.status === 'failed') {
      return { ok: false, error: `pre-upgrade backup failed: ${job.error ?? 'unknown error'}` }
    }
  }
  return { ok: false, error: 'pre-upgrade backup timed out after 8 minutes' }
}
