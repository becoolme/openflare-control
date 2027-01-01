import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { dayForTs } from './writeCore.ts'
import type { LogMaintainReport } from './types.js'

const DAY = /^(\d{4}-\d{2}-\d{2})\.db$/
const DAY_MS = 24 * 60 * 60 * 1000

export interface LogDayFile {
  day: string
  bytes: number
}

export function readLogDayFiles(dir: string): LogDayFile[] {
  mkdirSync(dir, { recursive: true })
  const files: LogDayFile[] = []
  for (const name of readdirSync(dir)) {
    const match = DAY.exec(name)
    if (!match) continue
    const base = join(dir, name)
    // Writer-thread maintenance can unlink a day after readdir but before
    // these stats on another thread. Treat that as an already-deleted file;
    // other filesystem failures stay loud.
    const statSize = (path: string): number | null => {
      try {
        return statSync(path).size
      } catch (error) {
        const code = (error as { code?: unknown }).code
        if (code === 'ENOENT' || code === 'ENOTDIR') return null
        throw error
      }
    }
    const baseBytes = statSize(base)
    if (baseBytes === null) continue
    let bytes = baseBytes
    for (const suffix of ['-wal', '-shm']) bytes += statSize(base + suffix) ?? 0
    files.push({ day: match[1]!, bytes })
  }
  return files.sort((a, b) => a.day.localeCompare(b.day))
}

export interface LogMaintenanceIo {
  close(day: string): void
}

export interface LogMaintenanceResult {
  report: LogMaintainReport
  deletedDays: string[]
}

/**
 * Whole-day retention and size-cap maintenance. The caller supplies the close
 * hook for the connection set that owns the write side, so a day file is
 * never unlinked while that side can still acknowledge writes into it.
 */
export function maintainLogFiles(
  dir: string,
  io: LogMaintenanceIo,
  policy: { nowMs: number; retentionDays: number; maxBytes: number }
): LogMaintenanceResult {
  const files = readLogDayFiles(dir)
  const before = files.reduce((sum, file) => sum + file.bytes, 0)
  const now = policy.nowMs
  const cutoff = policy.retentionDays > 0 ? dayForTs(now - policy.retentionDays * DAY_MS) : null
  let deleted = 0
  const deletedDays: string[] = []
  const remove = (day: string) => {
    io.close(day)
    for (const suffix of ['', '-wal', '-shm'])
      rmSync(join(dir, `${day}.db${suffix}`), { force: true })
    deleted++
    deletedDays.push(day)
  }
  let kept = files
  if (cutoff) {
    for (const file of files) if (file.day < cutoff) remove(file.day)
    kept = readLogDayFiles(dir)
  }
  let after = kept.reduce((sum, file) => sum + file.bytes, 0)
  let trimmed = false
  const currentDay = dayForTs(now)
  if (policy.maxBytes > 0 && after > policy.maxBytes) {
    for (const file of kept) {
      if (after <= policy.maxBytes) break
      // The current day holds every log ingested today, including batches
      // the cell already saw acknowledged. Deleting it would erase live
      // tenant data and let the next write recreate an empty file that
      // maintenance deletes again. A single noisy day over the cap is
      // reported instead of trimmed.
      if (file.day === currentDay) continue
      remove(file.day)
      after -= file.bytes
      trimmed = true
    }
  }
  return {
    deletedDays,
    report: {
      deletedFiles: deleted,
      bytesBefore: before,
      bytesAfter: after,
      trimmedForSize: trimmed,
      currentDayOverCap: policy.maxBytes > 0 && after > policy.maxBytes,
    },
  }
}
