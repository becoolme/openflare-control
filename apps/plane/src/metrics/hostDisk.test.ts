import { describe, expect, it } from 'vitest'
import {
  DEFAULT_DISK_CRITICAL_RATIO,
  DEFAULT_DISK_WARNING_RATIO,
  diskLevel,
  hostDiskMounts,
  readDiskUsage,
} from './hostDisk.js'

const reader = (
  sizes: Record<string, { totalBytes: number; freeBytes: number }>,
  platform: NodeJS.Platform = 'linux'
) => ({
  platform,
  statfs: (path: string) => sizes[path] ?? null,
})

describe('readDiskUsage', () => {
  it('reports root and data volume usage with warning and critical levels', () => {
    const snapshot = readDiskUsage(
      reader({
        '/': { totalBytes: 1000, freeBytes: 140 }, // 86% used
        '/var/lib/openflare/plane-metrics': { totalBytes: 1000, freeBytes: 40 }, // 96% used
      }),
      hostDiskMounts({ PLANE_METRICS_DIR: '/var/lib/openflare/plane-metrics' })
    )
    expect(snapshot.status).toBe('critical')
    expect(snapshot.thresholds).toEqual({
      warningRatio: DEFAULT_DISK_WARNING_RATIO,
      criticalRatio: DEFAULT_DISK_CRITICAL_RATIO,
    })
    expect(snapshot.mounts).toEqual([
      {
        role: 'root',
        mount: '/',
        totalBytes: 1000,
        freeBytes: 140,
        usedBytes: 860,
        usedRatio: 0.86,
        level: 'warning',
      },
      {
        role: 'data',
        mount: '/var/lib/openflare/plane-metrics',
        totalBytes: 1000,
        freeBytes: 40,
        usedBytes: 960,
        usedRatio: 0.96,
        level: 'critical',
      },
    ])
  })

  it('uses strict thresholds: exactly 85% and 95% stay one level below', () => {
    expect(diskLevel(0.85)).toBe('ok')
    expect(diskLevel(0.8501)).toBe('warning')
    expect(diskLevel(0.95)).toBe('warning')
    expect(diskLevel(0.9501)).toBe('critical')
  })

  it('skips unreadable mounts and reports unknown off Linux', () => {
    const partial = readDiskUsage(reader({ '/': { totalBytes: 1000, freeBytes: 500 } }), [
      { role: 'root', mount: '/' },
      { role: 'data', mount: '/missing' },
    ])
    expect(partial.status).toBe('ok')
    expect(partial.mounts).toHaveLength(1)
    expect(partial.mounts[0]?.usedRatio).toBe(0.5)

    const missing = readDiskUsage(reader({}), [{ role: 'root', mount: '/' }])
    expect(missing).toMatchObject({ status: 'unknown', mounts: [] })

    const darwin = readDiskUsage(reader({}, 'darwin'), [{ role: 'root', mount: '/' }])
    expect(darwin).toMatchObject({ status: 'unknown', mounts: [] })
  })

  it('clamps a free value larger than the total to an empty root', () => {
    const snapshot = readDiskUsage(reader({ '/': { totalBytes: 1000, freeBytes: 5000 } }), [
      { role: 'root', mount: '/' },
    ])
    expect(snapshot.mounts[0]).toMatchObject({ freeBytes: 1000, usedBytes: 0, usedRatio: 0 })
  })
})
