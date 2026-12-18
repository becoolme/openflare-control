import { INTERNAL_LOG_KIND, isInternalPollRecord } from './internal.js'
import type { WrittenLogRecord } from './types.js'

export interface TailFilter {
  teamIds?: readonly string[]
  workerIds?: readonly string[]
  cellId?: string
  level?: string
  kind?: string
  /**
   * Include internal runtime poll rows (`kind: 'internal'`). They are
   * held back by default; `kind: 'internal'` streams only those rows.
   */
  includeInternal?: boolean
  status?: string
  q?: string
}

interface Subscription extends TailFilter {
  send: (record: WrittenLogRecord) => void
}

export function tailMatches(filter: TailFilter, record: WrittenLogRecord): boolean {
  if (filter.teamIds?.length && !filter.teamIds.includes(record.teamId)) return false
  if (filter.workerIds?.length && !filter.workerIds.includes(record.workerId)) return false
  if (filter.cellId && filter.cellId !== record.cellId) return false
  if (filter.level && filter.level !== record.level) return false
  // Internal runtime polls stream only when explicitly requested. The
  // classifier also catches records that were not relabelled at ingest
  // (a live record built outside writeBatch), by their probe URL,
  // message, or entrypoint.
  const internal = isInternalPollRecord(record)
  if (filter.kind === INTERNAL_LOG_KIND) {
    if (!internal) return false
  } else if (filter.kind) {
    // Mirror the listing semantics: with includeInternal, a legacy poll
    // row still stored as `kind: 'outcome'` matches its stored kind;
    // without it, poll rows never stream under another kind's filter.
    if (!filter.includeInternal && internal) return false
    if (filter.kind !== record.kind) return false
  } else if (!filter.includeInternal && internal) {
    return false
  }
  if (filter.status) {
    if (record.status == null) return false
    if (/^\d{3}$/.test(filter.status)) {
      if (record.status !== Number(filter.status)) return false
    } else {
      const lo = Number(filter.status[0]) * 100
      if (record.status < lo || record.status >= lo + 100) return false
    }
  }
  if (filter.q && !record.message.toLowerCase().includes(filter.q.toLowerCase())) return false
  return true
}

export class TailHub {
  private readonly subscriptions = new Set<Subscription>()
  private readonly drainUntil = new Map<string, number>()

  constructor(private readonly opts: { now?: () => number; fastDrainTtlMs?: number } = {}) {}

  publish(records: readonly WrittenLogRecord[]): void {
    let failures = 0
    let lastError: unknown = null
    for (const record of records) {
      for (const subscription of this.subscriptions) {
        if (tailMatches(subscription, record)) {
          this.mark(record.workerId)
          try {
            subscription.send(record)
          } catch (error) {
            // One dead subscriber (a closed SSE stream, a throwing sink) must
            // not abort delivery to the rest or fail the ingest that already
            // committed the batch. Keep the subscription: it may recover.
            // ignore: counted here and reported once per publish batch below
            failures++
            lastError = error
          }
        }
      }
    }
    // One line per batch: a subscriber that throws on every record would
    // otherwise flood the log with one warning per record.
    if (failures) {
      console.warn('[openflare-plane] log tail subscriber failed', {
        deliveries: failures,
        error: lastError instanceof Error ? lastError.message : String(lastError),
      })
    }
  }

  subscribe(filter: TailFilter, send: (record: WrittenLogRecord) => void): () => void {
    const subscription: Subscription = { ...filter, send }
    this.subscriptions.add(subscription)
    for (const worker of filter.workerIds ?? []) this.mark(worker)
    return () => {
      this.subscriptions.delete(subscription)
      for (const worker of filter.workerIds ?? []) this.mark(worker)
    }
  }

  private mark(workerId: string): void {
    const now = this.opts.now?.() ?? Date.now()
    this.drainUntil.set(workerId, now + (this.opts.fastDrainTtlMs ?? 60_000))
  }

  fastDrain(): string[] {
    const now = this.opts.now?.() ?? Date.now()
    const workers = new Set<string>()
    for (const subscription of this.subscriptions) {
      for (const worker of subscription.workerIds ?? []) workers.add(worker)
    }
    for (const [worker, until] of this.drainUntil) {
      if (until <= now) this.drainUntil.delete(worker)
      else workers.add(worker)
    }
    return [...workers].sort()
  }

  get size(): number {
    return this.subscriptions.size
  }
}
