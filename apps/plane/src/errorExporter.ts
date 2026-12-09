import { logPlaneEvent, runWithJobContext, type ErrorReport } from './observability.js'

export interface ErrorExporter {
  enqueue(report: ErrorReport): void
  readonly overflowed: number
  readonly depth: number
  idle(): Promise<void>
  stop(): Promise<void>
}

export interface ErrorExporterOptions {
  sinkUrl?: string
  maxQueue?: number
  timeoutMs?: number
  fetchFn?: typeof fetch
  onOverflow?: (overflowed: number) => void
}

export function parseErrorExportUrl(raw: string | undefined): URL | null {
  const text = raw?.trim()
  if (!text) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new Error('PLANE_ERROR_EXPORT_URL must be an absolute http(s) URL')
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('PLANE_ERROR_EXPORT_URL must use http or https')
  }
  if (url.username || url.password) {
    throw new Error('PLANE_ERROR_EXPORT_URL must not embed credentials')
  }
  if (url.hash) throw new Error('PLANE_ERROR_EXPORT_URL must not contain a fragment')
  return url
}

function validatePositiveInt(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

export function createErrorExporter(opts: ErrorExporterOptions = {}): ErrorExporter {
  const url = parseErrorExportUrl(opts.sinkUrl)
  const maxQueue = validatePositiveInt(
    'PLANE_ERROR_EXPORT_QUEUE_MAX',
    opts.maxQueue ?? 100,
    1,
    10_000
  )
  const timeoutMs = validatePositiveInt(
    'PLANE_ERROR_EXPORT_TIMEOUT_MS',
    opts.timeoutMs ?? 5_000,
    100,
    30_000
  )
  const fetchFn = opts.fetchFn ?? fetch
  const queue: ErrorReport[] = []
  let overflowed = 0
  let stopped = false
  let draining: Promise<void> | null = null

  const post = async (report: ErrorReport): Promise<void> => {
    if (!url) return
    const response = await fetchFn(url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'openflare-plane-error-exporter/1',
      },
      body: JSON.stringify(report),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error(`error export sink answered HTTP ${response.status}`)
  }

  const drain = async (): Promise<void> => {
    while (!stopped && queue.length > 0) {
      const report = queue[0]
      if (!report) continue
      try {
        await post(report)
      } catch (error) {
        logPlaneEvent('warn', 'error export failed', {
          details: { error: error instanceof Error ? error.message : String(error) },
        })
      } finally {
        if (queue[0] === report) queue.shift()
      }
    }
  }

  const pump = (): void => {
    if (!url || stopped || draining) return
    draining = runWithJobContext('error-exporter', () => drain()).finally(() => {
      draining = null
      if (!stopped && queue.length > 0) pump()
    })
  }

  return {
    enqueue(report) {
      if (!url || stopped) return
      if (queue.length >= maxQueue) {
        overflowed += 1
        try {
          opts.onOverflow?.(overflowed)
        } catch (error) {
          logPlaneEvent('warn', 'error export overflow metric failed', {
            details: { error: error instanceof Error ? error.message : String(error) },
          })
        }
        return
      }
      queue.push(report)
      pump()
    },
    get overflowed() {
      return overflowed
    },
    get depth() {
      return queue.length
    },
    async idle() {
      while (draining) await draining
    },
    async stop() {
      stopped = true
      if (draining) await draining
    },
  }
}
