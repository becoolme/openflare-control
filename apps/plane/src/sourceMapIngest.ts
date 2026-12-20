/** Plane-side source map resolution for exception log ingest. */
import type { Pool } from 'pg'
import type { LogWriteRecord } from './logstore/types.js'
import { cachedSourceMap, remapStackTrace } from './sourceMaps.js'

const STACK_HINT = /\n[ \t]*at\s+[^\n]*:\d+:\d+/

function isRemappable(record: LogWriteRecord): boolean {
  if (!STACK_HINT.test(record.message)) return false
  return record.kind === 'exception' || (record.kind === 'cron' && record.level === 'error')
}

function scriptVersionOf(record: LogWriteRecord): string | null {
  const meta = record.meta
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
  const value = meta.scriptVersion
  return typeof value === 'string' && value.length > 0 ? value : null
}

const keyOf = (workerId: string, value: string): string => `${workerId}\u0000${value}`

/**
 * Remap exception stack traces in a parsed ingest batch before persistence.
 * Correlation follows the runtime tail records: the exception row carries the
 * invocation id, while the invocation's outcome row carries
 * `meta.scriptVersion`. The worker's active version is the fallback when the
 * outcome row is absent. Any lookup or decode failure leaves the records
 * untouched; callers must never let remapping drop an event.
 */
export async function remapExceptionLogRecords(
  pool: Pick<Pool, 'query'>,
  cellId: string,
  records: readonly LogWriteRecord[]
): Promise<readonly LogWriteRecord[]> {
  if (!records.some(isRemappable)) return records

  const versionByInvocation = new Map<string, string>()
  for (const record of records) {
    const scriptVersion = scriptVersionOf(record)
    if (scriptVersion && record.invocationId) {
      versionByInvocation.set(keyOf(record.workerId, record.invocationId), scriptVersion)
    }
  }

  const remappable = records.filter(isRemappable)
  const selectedVersion = new Map<LogWriteRecord, string>()
  const missingWorkers = new Set<string>()
  for (const record of remappable) {
    const direct = scriptVersionOf(record)
    const correlated = record.invocationId
      ? versionByInvocation.get(keyOf(record.workerId, record.invocationId))
      : undefined
    const versionId = direct ?? correlated
    if (versionId) selectedVersion.set(record, versionId)
    else if (!record.workerId.startsWith('ctr:')) missingWorkers.add(record.workerId)
  }

  if (missingWorkers.size > 0) {
    const active = await pool.query<{ id: string; active_version_id: string | null }>(
      `select id, active_version_id
         from plane_workers
        where cluster_id=$1 and id = any($2::text[])`,
      [cellId, [...missingWorkers]]
    )
    const activeByWorker = new Map(
      active.rows.map((row) => [row.id, row.active_version_id] as const)
    )
    for (const record of remappable) {
      if (selectedVersion.has(record)) continue
      const versionId = activeByWorker.get(record.workerId)
      if (versionId) selectedVersion.set(record, versionId)
    }
  }

  if (selectedVersion.size === 0) return records
  const targets = new Map<string, { workerId: string; versionId: string }>()
  for (const [record, versionId] of selectedVersion) {
    targets.set(keyOf(record.workerId, versionId), { workerId: record.workerId, versionId })
  }
  const pairs = [...targets.values()]
  const resolved = await pool.query<{
    version_id: string
    worker_id: string
    source_map: string
    sha256: string
  }>(
    `select v.version_id, v.worker_id, s.source_map, s.sha256
       from unnest($1::text[], $2::text[]) as p(worker_id, version_id)
       join plane_versions v
         on v.worker_id = p.worker_id and v.version_id = p.version_id
       join plane_bundle_source_maps s
         on s.worker_id = v.worker_id and s.bundle_sha256 = v.bundle_sha256`,
    [pairs.map((pair) => pair.workerId), pairs.map((pair) => pair.versionId)]
  )
  const maps = new Map<string, { sourceMap: string; sha256: string }>()
  for (const row of resolved.rows) {
    maps.set(keyOf(row.worker_id, row.version_id), {
      sourceMap: row.source_map,
      sha256: row.sha256,
    })
  }
  if (maps.size === 0) return records

  const output = [...records]
  for (let i = 0; i < output.length; i++) {
    const record = output[i]!
    if (!isRemappable(record)) continue
    const versionId = selectedVersion.get(record)
    if (!versionId) continue
    const entry = maps.get(keyOf(record.workerId, versionId))
    if (!entry) continue
    try {
      const map = cachedSourceMap(entry.sha256, entry.sourceMap)
      if (!map) continue
      const remapped = remapStackTrace(record.message, map)
      if (remapped !== record.message) output[i] = { ...record, message: remapped }
    } catch {
      // ignore: a corrupt map or decoder failure falls back to the raw trace
    }
  }
  return output
}
