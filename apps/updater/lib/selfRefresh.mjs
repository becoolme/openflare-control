import { readFile } from 'node:fs/promises'

/** Verification machinery for the detached updater self-refresh.
 *
 *  The recreate of the updater container is deliberately performed by a
 *  detached helper container after the job is already marked SUCCEEDED —
 *  nobody waits for it. Without evidence, a helper that fails to start or
 *  whose recreate fails leaves the panel update surface silently dead (or
 *  simply old) while the job claims success. The contract:
 *
 *  1. before launching the helper, the job records
 *     `updaterRefresh: { state: 'pending', markerFile, ... }`;
 *  2. the helper runs the recreate and then writes a completion marker JSON
 *     into the shared updater-state volume — success or failure, with output;
 *  3. the next updater process (usually the recreated one) evaluates the
 *     marker honestly: verified, failed, still pending inside a generous
 *     grace window, or missing/unverifiable once that window has passed.
 *
 *  There is deliberately no automated recovery: surfacing the truth is the
 *  feature; recreating the sidecar manually is a one-line operator action. */

// The helper recreates one service whose image is already pulled; even a
// heavily loaded daemon finishes in minutes. Ten minutes is a generous
// window — it exists to avoid false 'missing' verdicts right after boot,
// not to police slow operation.
export const SELF_REFRESH_GRACE_MS = 10 * 60 * 1000

// In-helper deadline for the compose recreate itself.
export const SELF_REFRESH_COMPOSE_TIMEOUT_MS = 300_000

export function selfRefreshMarkerName(jobId) {
  return `${jobId}-self-refresh.json`
}

const summaries = {
  verified: 'updater self-refresh verified: the helper recreated the updater service successfully',
  failed:
    'updater self-refresh failed: the helper ran but the recreate did not succeed; the running updater may still be the previous version — verify the deployment and recreate the updater service manually',
  'start-failed':
    'updater self-refresh never started: the helper container could not be launched; the updater is still the previous version — recreate the updater service manually',
  pending:
    'updater self-refresh is within its completion window but the helper has not written a completion marker yet',
  missing:
    'updater self-refresh is unverified: the completion window passed with no marker from the helper, so the recreate likely did not complete; the running updater may still be the previous version — verify the deployment and recreate the updater service manually',
}

/** Evaluate the recorded self-refresh state of a finished job against the
 *  completion marker in the state volume. Returns null when the job has no
 *  self-refresh record at all (updates predating this machinery, or
 *  deployments whose state directory is not a mounted volume — in which case
 *  no pending state was ever recorded, honestly because nothing can be
 *  verified there). */
export async function evaluateSelfRefresh(refresh, { now = Date.now() } = {}) {
  if (!refresh) return null
  const base = {
    startedAt: refresh.startedAt ?? null,
    markerFile: refresh.markerFile ?? null,
  }
  if (refresh.state === 'start-failed') {
    return {
      state: 'start-failed',
      ...base,
      error: refresh.error ?? null,
      summary: summaries['start-failed'],
    }
  }

  let markerText = null
  let readError = null
  try {
    markerText = await readFile(refresh.markerFile, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      markerText = null
    } else {
      readError = error instanceof Error ? error.message : String(error)
    }
  }

  if (readError !== null) {
    return {
      state: 'failed',
      ...base,
      error: `the self-refresh completion marker cannot be read (${readError}); the outcome of the recreate is unknown`,
      summary: summaries.failed,
    }
  }

  if (markerText !== null) {
    let marker = null
    try {
      marker = JSON.parse(markerText)
    } catch {
      // handled below as failed verification
    }
    if (!marker || typeof marker !== 'object') {
      return {
        state: 'failed',
        ...base,
        error:
          'the self-refresh completion marker is corrupt or unreadable; the outcome of the recreate is unknown',
        summary: summaries.failed,
      }
    }
    if (marker.ok === true) {
      return {
        state: 'verified',
        ...base,
        finishedAt: marker.finishedAt ?? null,
        summary: summaries.verified,
      }
    }
    return {
      state: 'failed',
      ...base,
      finishedAt: marker.finishedAt ?? null,
      exitCode: marker.exitCode ?? null,
      output: typeof marker.output === 'string' ? marker.output.slice(-2000) : null,
      error: marker.error ?? null,
      summary: summaries.failed,
    }
  }

  const startedAtMs = Date.parse(refresh.startedAt ?? '')
  const elapsed = Number.isNaN(startedAtMs) ? Number.POSITIVE_INFINITY : now - startedAtMs
  if (elapsed < SELF_REFRESH_GRACE_MS) {
    return { state: 'pending', ...base, summary: summaries.pending }
  }
  return { state: 'missing', ...base, summary: summaries.missing }
}
