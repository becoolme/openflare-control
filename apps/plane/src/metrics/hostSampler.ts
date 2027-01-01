/**
 * Whole-machine sampler for the plane process. Writes the same `host` bucket
 * metrics and labels a cell report does (see `hostPoints` in ingest.ts), with
 * `node=plane`. Linux only: a non-Linux platform or an unreadable source
 * writes nothing for that metric, never a fabricated 0.
 */
import { readFileSync, statfsSync } from 'node:fs'
import { metricsDir } from './index.js'
import type { MetricsStore } from './store.js'
import type { Point } from './types.js'
import { runWithJobContext } from '../observability.js'

export interface ProcReader {
  readFile(path: string): string | null
  statfs(path: string): { totalBytes: number; freeBytes: number } | null
  platform: NodeJS.Platform
}

export interface CpuSample {
  idle: number
  total: number
}

export const nodeProcReader: ProcReader = {
  platform: process.platform,
  readFile(path) {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return null
    }
  },
  statfs(path) {
    try {
      const s = statfsSync(path)
      return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize }
    } catch {
      return null
    }
  },
}

/** First `cpu` line of /proc/stat: idle = idle + iowait; total = user..steal
 * (the first eight fields; guest time is already inside user/nice). */
function parseCpu(stat: string | null): CpuSample | null {
  const line = stat?.split('\n').find((l) => /^cpu\s/.test(l))
  if (!line) return null
  const fields = line.trim().split(/\s+/).slice(1, 9).map(Number)
  if (fields.length < 5 || fields.some((n) => !Number.isFinite(n))) return null
  const total = fields.reduce((a, b) => a + b, 0)
  return { idle: (fields[3] ?? 0) + (fields[4] ?? 0), total }
}

/** Online logical CPUs: the `cpuN` lines of /proc/stat, which stays host-wide
 * inside a container (a cgroup CPU limit does not change it). */
function parseCpuCount(stat: string | null): number | null {
  return stat?.match(/^cpu\d+\s/gm)?.length ?? null
}

function meminfoKb(text: string, key: string): number | null {
  const m = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, 'm').exec(text)
  return m ? Number(m[1]) * 1024 : null
}

/** Pure: `ts` is 0 on every point and assigned by the caller. `cpu` is the
 * sample to pass back as `prev` next round; the first round has none, so no
 * cpu ratio is emitted. */
export function sampleHost(
  reader: ProcReader,
  prev: CpuSample | null,
  mounts: string[],
  node = 'plane'
): { points: Point[]; cpu: CpuSample | null } {
  if (reader.platform !== 'linux') return { points: [], cpu: null }
  const points: Point[] = []
  // The plane is its own "cell" so host series always carry a cell label.
  const labels = { cell: 'plane', node }
  const gauge = (metric: string, l: Record<string, string>, value: number) => {
    if (Number.isFinite(value)) points.push({ metric, kind: 'gauge', labels: l, ts: 0, value })
  }

  const stat = reader.readFile('/proc/stat')
  const cpuCount = parseCpuCount(stat)
  if (cpuCount !== null) gauge('cpu_count', labels, cpuCount)
  const cpu = parseCpu(stat)
  if (cpu && prev) {
    const total = cpu.total - prev.total
    const idle = cpu.idle - prev.idle
    if (total > 0 && idle >= 0) gauge('cpu_usage_ratio', labels, Math.min(1, 1 - idle / total))
  }

  const meminfo = reader.readFile('/proc/meminfo')
  if (meminfo !== null) {
    const memTotal = meminfoKb(meminfo, 'MemTotal')
    const memAvailable = meminfoKb(meminfo, 'MemAvailable')
    if (memTotal !== null && memAvailable !== null) {
      gauge('mem_total_bytes', labels, memTotal)
      gauge('mem_available_bytes', labels, memAvailable)
    }
  }

  const loadavg = reader.readFile('/proc/loadavg')
  if (loadavg !== null) gauge('load1', labels, Number(loadavg.trim().split(/\s+/)[0]))

  for (const mount of mounts) {
    const fs = reader.statfs(mount)
    if (!fs) continue
    gauge('disk_total_bytes', { ...labels, mount }, fs.totalBytes)
    gauge('disk_free_bytes', { ...labels, mount }, fs.freeBytes)
  }
  return { points, cpu }
}

export function startHostSampler(
  store: MetricsStore,
  opts: {
    intervalMs?: number
    mounts?: string[]
    node?: string
    reader?: ProcReader
    log?: (msg: string, extra?: object) => void
    reportError?: (error: unknown) => void
  } = {}
): { stop(): void } {
  const reader = opts.reader ?? nodeProcReader
  const mounts = [...new Set(opts.mounts ?? ['/', metricsDir()])]
  let prev: CpuSample | null = null
  const tick = () =>
    runWithJobContext('host-sampler', () => {
      try {
        const { points, cpu } = sampleHost(reader, prev, mounts, opts.node)
        prev = cpu
        const ts = Date.now()
        if (points.length > 0) {
          store.write(
            'host',
            points.map((p) => ({ ...p, ts }))
          )
        }
      } catch (err) {
        if (opts.reportError) opts.reportError(err)
        else opts.log?.('host sampler failed', { error: String(err) })
      }
    })
  tick()
  const timer = setInterval(tick, opts.intervalMs ?? 60_000)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}
