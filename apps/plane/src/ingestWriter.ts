import { existsSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { OfControlError } from 'openflare-control'

/** State of one embedded-store ingest writer, surfaced through health and metrics. */
export interface IngestWriterStatus {
  state: 'idle' | 'starting' | 'running' | 'restarting' | 'stopped'
  pending: number
  active: number
  maxPending: number
  crashes: number
  rejectedOverflow: number
  lastCrashAtMs: number | null
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

interface Options {
  name: string
  /** Human-readable role used in logs and errors; defaults to `ingest writer`. */
  role?: string
  workerUrl: URL
  workerData?: unknown
  maxPending: number
}

interface WorkerResponse {
  type?: string
  id?: number
  ok?: boolean
  result?: unknown
  error?: { name?: string; message?: string }
  active?: boolean
}

const INITIAL_RESTART_MS = 25
const MAX_RESTART_MS = 1_000

/**
 * Small RPC owner for one SQLite writer worker. Calls are posted in order and
 * the worker executes one at a time; `maxPending` bounds the promises waiting
 * in this process and therefore, because ingest callers bound their own batch
 * sizes, the payload memory waiting in the worker's message queue.
 * A worker crash rejects every in-flight call (SQLite transaction atomicity
 * makes the retried write idempotent) and the worker is restarted in the
 * background. A caller waiting on the response still receives exactly the same
 * durable-commit signal as a synchronous write: success means the worker
 * committed, failure means it may not have and must be retried.
 */
export class IngestWriterClient {
  private worker: Worker | null = null
  private restartTimer: NodeJS.Timeout | null = null
  private readonly pending = new Map<number, PendingCall>()
  private nextId = 0
  private restartMs = INITIAL_RESTART_MS
  private closed = false
  private state: IngestWriterStatus['state'] = 'idle'
  private active = 0
  private crashes = 0
  private rejectedOverflow = 0
  private lastCrashAtMs: number | null = null
  private readonly role: string

  constructor(private readonly opts: Options) {
    this.role = opts.role ?? 'ingest writer'
    if (!Number.isSafeInteger(opts.maxPending) || opts.maxPending < 1) {
      throw new Error(`${this.role} maxPending must be a positive integer`)
    }
  }

  status(): IngestWriterStatus {
    return {
      state: this.state,
      pending: this.pending.size,
      active: this.active,
      maxPending: this.opts.maxPending,
      crashes: this.crashes,
      rejectedOverflow: this.rejectedOverflow,
      lastCrashAtMs: this.lastCrashAtMs,
    }
  }

  async call<T>(type: string, payload: unknown, opts: { force?: boolean } = {}): Promise<T> {
    if (this.closed) throw this.unavailable()
    if (!opts.force && this.pending.size >= this.opts.maxPending) {
      this.rejectedOverflow++
      throw new OfControlError(
        503,
        `${this.opts.name} ${this.role} queue is full; retry shortly`,
        'OF_RESOURCE_BUSY'
      )
    }
    this.ensureWorker()
    if (!this.worker) throw this.unavailable()
    const id = ++this.nextId
    return await new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      })
      try {
        this.worker?.postMessage({ id, type, payload })
      } catch (error) {
        // ignore: the failure reaches the caller through the pending promise's reject
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /** Starts termination without awaiting it. Long-lived test fixtures use the
   * synchronous close path; production shutdown should prefer `closeAsync`. */
  close(): void {
    void this.closeAsync()
  }

  async closeAsync(): Promise<void> {
    if (this.closed && !this.worker) return
    this.closed = true
    this.state = 'stopped'
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const worker = this.worker
    this.worker = null
    this.rejectAll(this.unavailable())
    if (worker) {
      try {
        await worker.terminate()
      } catch {
        // ignore: termination is best-effort during process shutdown
      }
    }
  }

  private ensureWorker(): void {
    if (this.worker || this.restartTimer || this.closed) return
    this.startWorker()
  }

  private startWorker(): void {
    this.state = 'starting'
    let worker: Worker
    try {
      worker = new Worker(this.opts.workerUrl, {
        workerData: this.opts.workerData,
      })
    } catch (error) {
      this.worker = null
      this.crashes++
      this.lastCrashAtMs = Date.now()
      console.error(
        `[openflare-plane] ${this.opts.name} ${this.role} failed to start:`,
        error instanceof Error ? error : new Error(String(error))
      )
      this.scheduleRestart()
      return
    }
    this.worker = worker
    worker.on('message', (message: WorkerResponse) => this.onMessage(worker, message))
    worker.once('error', (error) =>
      this.onCrash(worker, error instanceof Error ? error : new Error(String(error)))
    )
    worker.once('exit', (code) => {
      if (!this.closed) {
        this.onCrash(worker, new Error(`${this.opts.name} ${this.role} exited with code ${code}`))
      }
    })
  }

  private onMessage(worker: Worker, message: WorkerResponse): void {
    if (worker !== this.worker) return
    if (message.type === 'ready') {
      this.state = 'running'
      return
    }
    if (message.type === 'active') {
      this.active = Math.max(0, this.active + (message.active === true ? 1 : -1))
      return
    }
    if (typeof message.id !== 'number') return
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    // A worker that answered application work proved more than module load;
    // only now is it safe to reset the restart backoff.
    this.restartMs = INITIAL_RESTART_MS
    if (message.ok) {
      pending.resolve(message.result)
      return
    }
    const error = new Error(message.error?.message || `${this.opts.name} ${this.role} failed`)
    error.name = message.error?.name || 'Error'
    pending.reject(error)
  }

  private onCrash(worker: Worker, error: Error): void {
    if (worker !== this.worker) return
    this.worker = null
    this.crashes++
    this.active = 0
    this.lastCrashAtMs = Date.now()
    console.error(`[openflare-plane] ${this.opts.name} ${this.role} crashed:`, error)
    this.rejectAll(this.unavailable())
    void worker.terminate().catch(() => {})
    this.scheduleRestart()
  }

  private scheduleRestart(): void {
    if (this.closed || this.restartTimer) return
    this.state = 'restarting'
    const delay = this.restartMs
    this.restartMs = Math.min(this.restartMs * 2, MAX_RESTART_MS)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.closed) this.startWorker()
    }, delay)
    this.restartTimer.unref()
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
  }

  private unavailable(): OfControlError {
    return new OfControlError(
      503,
      `${this.opts.name} ${this.role} is unavailable; retry shortly`,
      'OF_RESOURCE_BUSY'
    )
  }
}

/** Resolve the compiled worker in production (`*.js`) or the type-stripped
 * source used by tsx/vitest (`*.ts`). */
export function siblingWorkerUrl(importMetaUrl: string, workerFileBase: string): URL {
  const js = new URL(`./${workerFileBase}.js`, importMetaUrl)
  if (existsSync(js)) return js
  return new URL(`./${workerFileBase}.ts`, importMetaUrl)
}

export function idleIngestWriterStatus(maxPending: number): IngestWriterStatus {
  return {
    state: 'idle',
    pending: 0,
    active: 0,
    maxPending,
    crashes: 0,
    rejectedOverflow: 0,
    lastCrashAtMs: null,
  }
}
