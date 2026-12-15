/**
 * Retention decision logic for the backup runner, extracted from the
 * composition so the destructive paths are unit-testable with a fake plane
 * API. Everything here is fail-closed: a destructive sweep runs only on
 * confirmed settings, and offsite deletion follows the keys the uploads
 * were recorded under rather than what a destination's current prefix
 * would imply.
 */
import { deleteFromS3, deleteKeyFromS3, scrubUrlCredentials } from './s3.mjs'
import { checksumSidecarName } from './backup.mjs'

/**
 * Plane settings over env defaults. Env defaults are legitimate only when
 * the plane is confirmed to predate the settings endpoint (404): any other
 * fetch failure returns null and the caller must not delete anything,
 * because the authoritative retention may be stricter than the env guess.
 */
export async function loadRetentionSettings({ api, effective, log }) {
  try {
    const data = await api('GET', '/api/internal/backup/settings')
    return effective(data?.settings)
  } catch (error) {
    if (error.status === 404) {
      log('settings endpoint absent (older plane), using env retention')
      return effective(null)
    }
    log(`settings fetch failed, retention deferred: ${error.message}`, 'error')
    return null
  }
}

/**
 * The fields that decide where bytes go and how they are signed. A
 * revalidation must compare the whole snapshot, not only the destination
 * id: an endpoint, bucket or credential change under the same id is a
 * different target than the one the caller fetched.
 */
const DESTINATION_SNAPSHOT_FIELDS = [
  'endpoint',
  'bucket',
  'accessKey',
  'secretKey',
  'region',
  'prefix',
]

const destinationMatchesSnapshot = (entry, expected) =>
  entry?.id === expected.id &&
  DESTINATION_SNAPSHOT_FIELDS.every((field) => entry[field] === expected[field])

/**
 * True only while the plane's enabled list still contains the destination
 * exactly as fetched: same id and same endpoint, bucket, credentials,
 * region and prefix. Display-only fields such as the name may change.
 *
 * Fail closed: a recheck that cannot be completed (fetch error, malformed
 * reply, or a snapshot missing fields to compare against) is not evidence
 * the destination is unchanged, so the answer is false and the caller
 * skips or aborts instead of continuing on the stale snapshot. The next
 * job or sweep fetches a fresh list.
 */
export async function destinationStillEnabled(api, expected) {
  if (
    !expected ||
    typeof expected !== 'object' ||
    typeof expected.id !== 'string' ||
    expected.id === '' ||
    DESTINATION_SNAPSHOT_FIELDS.some((field) => expected[field] === undefined)
  ) {
    return false
  }
  try {
    const live = (await api('GET', '/api/internal/backup/destinations'))?.destinations
    if (!Array.isArray(live)) return false
    return live.some((entry) => destinationMatchesSnapshot(entry, expected))
  } catch {
    return false
  }
}

/**
 * Time-throttled wrapper around destinationStillEnabled for multipart
 * uploads: one revalidation per few seconds, never one per part.
 */
export function throttledDestinationCheck(api, expected, intervalMs = 5000, now = Date.now) {
  // Negative infinity forces the first call to revalidate: an upload must
  // never run on a verdict that was never fetched.
  let lastCheck = Number.NEGATIVE_INFINITY
  let lastVerdict = false
  return async () => {
    const nowMs = now()
    if (nowMs - lastCheck < intervalMs) return lastVerdict
    lastCheck = nowMs
    lastVerdict = await destinationStillEnabled(api, expected)
    return lastVerdict
  }
}

/** Recorded per-destination upload keys from a job row's `uploads`. */
export const recordedUploads = (uploads) =>
  (Array.isArray(uploads) ? uploads : [])
    .filter((up) => up && typeof up.key === 'string' && typeof up.destinationId === 'string')
    .map((up) => ({ destinationId: up.destinationId, key: up.key }))

/**
 * Delete pruned artifacts (and their checksum sidecars) offsite, keyed by
 * the uploads the jobs actually recorded. Recorded keys carry their
 * upload-time prefix inside the key, so they are deleted by that exact key
 * with no current prefix applied; bare names remain as the fallback for rows that predate
 * key recording or whose upload outcome never reached the runner. Copies recorded
 * against destinations that no longer accept
 * deletion are flagged as operator-managed orphans, not silent leaks.
 * A failed delete is logged and the object stays, with the result carrying
 * `failed: true` so the caller keeps its local artifact/row and retries on a
 * later sweep. When the destination list itself cannot be fetched nothing is
 * attempted and the result is failed for the same reason.
 */
export async function pruneOffsite({
  api,
  names,
  recorded = [],
  log,
  deleteImpl = deleteFromS3,
  deleteKeyImpl = deleteKeyFromS3,
}) {
  let destinations = []
  try {
    destinations = (await api('GET', '/api/internal/backup/destinations'))?.destinations
  } catch (error) {
    log(`retention: destination fetch failed: ${scrubUrlCredentials(error.message)}`, 'error')
    return { destinations: 0, orphans: 0, failed: true }
  }
  // A malformed reply is not an empty destination set: attempting nothing
  // and reporting failed keeps the journal/tombstone for a later sweep.
  if (!Array.isArray(destinations)) {
    log('retention: destination fetch returned a malformed list', 'error')
    return { destinations: 0, orphans: 0, failed: true }
  }
  destinations = destinations.filter((dest) => dest !== null && typeof dest === 'object')
  const liveIds = new Set(destinations.map((dest) => dest.id))
  const objectBase = (key) => key.slice(key.lastIndexOf('/') + 1)
  const orphaned = recorded.filter((rec) => !liveIds.has(rec.destinationId))
  if (orphaned.length > 0) {
    log(
      `retention: ${orphaned.length} recorded copy key(s) belong to disabled or removed ` +
        'destinations and cannot be managed; empty those buckets manually: ' +
        [...new Set(orphaned.map((rec) => rec.destinationId))].join(', ')
    )
  }
  const sidecarKeyOf = (key) => {
    const slash = key.lastIndexOf('/')
    return `${slash < 0 ? '' : key.slice(0, slash + 1)}${checksumSidecarName(objectBase(key))}`
  }
  let failed = false
  const deletePair = async (target, key, label, remove) => {
    for (const object of [key, sidecarKeyOf(key)]) {
      try {
        await remove(target, object)
      } catch (error) {
        failed = true
        log(
          `retention: delete of ${object} from '${label}' failed: ` +
            scrubUrlCredentials(error instanceof Error ? error.message : String(error)).slice(
              0,
              300
            ),
          'error'
        )
      }
    }
  }
  for (const dest of destinations) {
    // Same revalidation as the upload path: the list above is a snapshot,
    // and a destination disabled or retargeted since it was taken must not
    // keep receiving deletes against the old credentials. Deferring keeps
    // the journal/tombstone for a later sweep with a fresh list.
    if (!(await destinationStillEnabled(api, dest))) {
      failed = true
      log(
        `retention: destination '${dest.name}' is no longer available unchanged; deferring its offsite deletes`,
        'error'
      )
      continue
    }
    const s3Target = {
      endpoint: dest.endpoint,
      bucket: dest.bucket,
      accessKey: dest.accessKey,
      secretKey: dest.secretKey,
      region: dest.region,
      prefix: dest.prefix,
    }
    // Bare names remain the fallback for rows that predate key recording and
    // for uncertain copies whose upload outcome never reached the runner.
    for (const name of names) await deletePair(s3Target, name, dest.name, deleteImpl)
    const seen = new Set()
    for (const rec of recorded) {
      if (rec.destinationId !== dest.id || seen.has(rec.key)) continue
      seen.add(rec.key)
      await deletePair(s3Target, rec.key, dest.name, deleteKeyImpl)
    }
  }
  return { destinations: destinations.length, orphans: orphaned.length, failed }
}
