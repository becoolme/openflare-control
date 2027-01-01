/**
 * Live filesystem usage of the plane host: the root filesystem and the plane
 * data volume (`PLANE_METRICS_DIR`). Uses the same ProcReader statfs seam as
 * the host sampler so health responses and alerts agree on Linux-only
 * semantics: a non-Linux platform or unreadable mount reports no entry, never
 * a fabricated 0.
 */
import { metricsDir } from './index.js'
import { nodeProcReader, type ProcReader } from './hostSampler.js'

export const DEFAULT_DISK_WARNING_RATIO = 0.85
export const DEFAULT_DISK_CRITICAL_RATIO = 0.95

export type DiskLevel = 'ok' | 'warning' | 'critical'

export interface DiskMount {
  role: 'root' | 'data'
  mount: string
}

export interface DiskUsage {
  role: DiskMount['role']
  mount: string
  totalBytes: number
  freeBytes: number
  usedBytes: number
  usedRatio: number
  level: DiskLevel
}

export interface DiskUsageSnapshot {
  status: 'ok' | 'warning' | 'critical' | 'unknown'
  mounts: DiskUsage[]
  thresholds: { warningRatio: number; criticalRatio: number }
}

export interface DiskThresholds {
  warningRatio: number
  criticalRatio: number
}

export function diskLevel(
  ratio: number,
  thresholds: DiskThresholds = {
    warningRatio: DEFAULT_DISK_WARNING_RATIO,
    criticalRatio: DEFAULT_DISK_CRITICAL_RATIO,
  }
): DiskLevel {
  if (ratio > thresholds.criticalRatio) return 'critical'
  if (ratio > thresholds.warningRatio) return 'warning'
  return 'ok'
}

/** Root and data volume, deduplicated when both resolve to the same path. */
export function hostDiskMounts(env: NodeJS.ProcessEnv = process.env): DiskMount[] {
  const mounts: DiskMount[] = [{ role: 'root', mount: '/' }]
  const data = metricsDir(env)
  if (data !== '/') mounts.push({ role: 'data', mount: data })
  return mounts
}

export function readDiskUsage(
  reader: Pick<ProcReader, 'platform' | 'statfs'> = nodeProcReader,
  mounts: readonly DiskMount[] = hostDiskMounts(),
  thresholds: DiskThresholds = {
    warningRatio: DEFAULT_DISK_WARNING_RATIO,
    criticalRatio: DEFAULT_DISK_CRITICAL_RATIO,
  }
): DiskUsageSnapshot {
  if (reader.platform !== 'linux') return { status: 'unknown', mounts: [], thresholds }
  const entries: DiskUsage[] = []
  let status: DiskUsageSnapshot['status'] = 'ok'
  for (const { role, mount } of mounts) {
    const fs = reader.statfs(mount)
    if (
      !fs ||
      !Number.isFinite(fs.totalBytes) ||
      fs.totalBytes <= 0 ||
      !Number.isFinite(fs.freeBytes)
    )
      continue
    const freeBytes = Math.max(0, Math.min(fs.freeBytes, fs.totalBytes))
    const usedBytes = fs.totalBytes - freeBytes
    const usedRatio = Math.min(1, Math.max(0, usedBytes / fs.totalBytes))
    const level = diskLevel(usedRatio, thresholds)
    entries.push({ role, mount, totalBytes: fs.totalBytes, freeBytes, usedBytes, usedRatio, level })
    if (level === 'critical') status = 'critical'
    else if (level === 'warning' && status === 'ok') status = 'warning'
  }
  if (entries.length === 0) status = 'unknown'
  return { status, mounts: entries, thresholds }
}
