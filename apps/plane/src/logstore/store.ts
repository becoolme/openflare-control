import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  IngestWriterClient,
  idleIngestWriterStatus,
  siblingWorkerUrl,
  type IngestWriterStatus,
} from '../ingestWriter.js'
import { maintainLogFiles, readLogDayFiles } from './maintenanceCore.js'
import {
  LogWhereError,
  deleteTeamRowsLogs,
  deleteWorkerRowsLogs,
  fieldKeysLogs,
  invocationPageLogs,
  invocationRecordsLogs,
  queryLogs,
  scanForExportLogs,
  statsLogs,
  type DayFile,
  type LogReadAccess,
  type LogReadPolicy,
} from './readCore.js'
import { migrateLogDb, PRAGMAS } from './schema.js'
import { MAX_OPEN_LOG_DB_HANDLES, writeBatchToConnections } from './writeCore.js'
import type {
  ClientIpMode,
  InvocationPage,
  LogExportScanInput,
  LogExportScanResult,
  LogMaintainReport,
  LogPage,
  LogQueryInput,
  LogStatsBucket,
  LogWriteRecord,
  RequestBodyMode,
  WrittenLogRecord,
} from './types.js'

export {
  DEFAULT_LOG_QUERY_WINDOW_MS,
  LOG_CURSOR_PATTERN,
  LogWhereError,
  MAX_AGGREGATION_WINDOW_MS,
  MAX_INVOCATION_PAGE_LIMIT,
  MAX_STATS_BUCKETS,
  MAX_STATS_GROUPS,
  MAX_STATS_ROWS,
  whereExpression,
} from './readCore.js'
export { MAX_LOG_DAYS_PER_BATCH, MAX_OPEN_LOG_DB_HANDLES, dayForTs } from './writeCore.js'

/** Largest ingest write queue retained in the plane process. Overflow fails
 * the push with a retryable 503 instead of buffering unbounded request
 * payloads in memory while SQLite is busy. */
export const LOG_INGEST_WRITER_QUEUE_MAX = 16
/** Largest read/delete queue retained in the plane process. Overflow fails
 * the request with a retryable 503 instead of buffering unbounded work while
 * the reader worker is busy. */
export const LOG_READER_QUEUE_MAX = 32

export class LogStore {
  private readonly dbs = new Map<string, DatabaseSync>()
  private writer: IngestWriterClient | null = null
  private reader: IngestWriterClient | null = null
  private readonly reads: LogReadAccess = {
    existing: (day) => this.existing(day),
    dayFiles: () => this.dayFiles(),
  }

  constructor(
    private readonly dir: string,
    private readonly opts: {
      clientIpMode?: ClientIpMode
      retentionDays?: number
      maxBytes?: number
      requestBodyMode?: RequestBodyMode
      now?: () => number
      ingestQueueMax?: number
      readQueueMax?: number
    } = {}
  ) {
    mkdirSync(dir, { recursive: true })
  }

  updatePolicy(policy: {
    clientIpMode?: ClientIpMode
    requestBodyMode?: RequestBodyMode
    retentionDays?: number
  }) {
    Object.assign(this.opts, policy)
  }

  /** Read-only instance observability settings surfaced to the console. */
  observabilitySettings(): { requestBody: RequestBodyMode; logRetentionDays: number } {
    return {
      requestBody: this.opts.requestBodyMode ?? 'allow',
      logRetentionDays: this.opts.retentionDays ?? 7,
    }
  }

  private open(day: string): DatabaseSync {
    const existing = this.dbs.get(day)
    if (existing) {
      // Refresh recency so eviction below drops the least-recently-used day.
      this.dbs.delete(day)
      this.dbs.set(day, existing)
      return existing
    }
    while (this.dbs.size >= MAX_OPEN_LOG_DB_HANDLES) {
      const oldest = this.dbs.keys().next().value as string | undefined
      if (oldest === undefined) break
      const evicted = this.dbs.get(oldest)!
      this.dbs.delete(oldest)
      evicted.close()
    }
    mkdirSync(this.dir, { recursive: true })
    const db = new DatabaseSync(join(this.dir, `${day}.db`))
    for (const pragma of PRAGMAS) db.exec(pragma)
    migrateLogDb(db)
    this.dbs.set(day, db)
    return db
  }

  private existing(day: string): DatabaseSync | null {
    const cached = this.dbs.get(day)
    if (cached) return cached
    if (!existsSync(join(this.dir, `${day}.db`))) return null
    return this.open(day)
  }

  private dayFiles(): DayFile[] {
    return readLogDayFiles(this.dir)
  }

  private readPolicy(): LogReadPolicy {
    return {
      clientIpMode: this.opts.clientIpMode ?? 'full',
      nowMs: this.opts.now?.() ?? Date.now(),
    }
  }

  /** Synchronous write against the store's read connections. This inline
   * path is kept for focused store tests and maintenance tooling; the ingest
   * route uses {@link writeBatch}, whose SQLite work runs in the writer
   * worker. Both paths execute the same transactional implementation. */
  writeBatchInline(
    cellId: string,
    bootId: string,
    records: readonly LogWriteRecord[]
  ): WrittenLogRecord[] {
    return writeBatchToConnections({ open: (day) => this.open(day) }, cellId, bootId, records, {
      nowMs: this.opts.now?.() ?? Date.now(),
      clientIpMode: this.opts.clientIpMode ?? 'full',
      retentionDays: this.opts.retentionDays ?? 7,
    })
  }

  /**
   * Ingest a batch through the dedicated writer worker. The returned promise
   * resolves only after the worker confirms the transactional commit, so the
   * push route keeps its durable-acknowledgement semantics without blocking
   * the request-serving event loop while SQLite writes.
   */
  async writeBatch(
    cellId: string,
    bootId: string,
    records: readonly LogWriteRecord[]
  ): Promise<WrittenLogRecord[]> {
    if (!records.length) return []
    return await this.ingestWriter().call<WrittenLogRecord[]>('writeBatch', {
      cellId,
      bootId,
      records,
      policy: {
        nowMs: this.opts.now?.() ?? Date.now(),
        clientIpMode: this.opts.clientIpMode ?? 'full',
        retentionDays: this.opts.retentionDays ?? 7,
      },
    })
  }

  ingestWriterStatus(): IngestWriterStatus {
    return (
      this.writer?.status() ??
      idleIngestWriterStatus(this.opts.ingestQueueMax ?? LOG_INGEST_WRITER_QUEUE_MAX)
    )
  }

  /** Status of the log read/delete worker. Before the first read starts the
   * worker is idle with the configured read queue bound. */
  readerStatus(): IngestWriterStatus {
    return (
      this.reader?.status() ??
      idleIngestWriterStatus(this.opts.readQueueMax ?? LOG_READER_QUEUE_MAX)
    )
  }

  private ingestWriter(): IngestWriterClient {
    if (!this.writer) {
      this.writer = new IngestWriterClient({
        name: 'log',
        workerUrl: siblingWorkerUrl(import.meta.url, 'writeWorker'),
        workerData: { dir: this.dir },
        maxPending: this.opts.ingestQueueMax ?? LOG_INGEST_WRITER_QUEUE_MAX,
      })
    }
    return this.writer
  }

  private readerClient(): IngestWriterClient {
    if (!this.reader) {
      this.reader = new IngestWriterClient({
        name: 'log',
        role: 'reader',
        workerUrl: siblingWorkerUrl(import.meta.url, 'readWorker'),
        workerData: { dir: this.dir },
        maxPending: this.opts.readQueueMax ?? LOG_READER_QUEUE_MAX,
      })
    }
    return this.reader
  }

  private async readCall<T>(
    type: string,
    payload: unknown,
    opts: { force?: boolean } = {}
  ): Promise<T> {
    try {
      return await this.readerClient().call<T>(type, payload, opts)
    } catch (error) {
      // The worker boundary strips custom error prototypes; restore the
      // validation error type HTTP handlers branch on.
      if (error instanceof Error && error.name === 'LogWhereError') {
        throw new LogWhereError(error.message)
      }
      throw error
    }
  }

  /** Synchronous read against the store's inline connections. Focused store
   * tests and maintenance tooling use this path; the HTTP routes use
   * {@link query}, whose SQLite work runs in the reader worker. */
  queryInline(input: LogQueryInput): LogPage {
    return queryLogs(this.reads, input, this.readPolicy())
  }

  async query(input: LogQueryInput): Promise<LogPage> {
    return await this.readCall<LogPage>('query', { input, policy: this.readPolicy() })
  }

  scanForExportInline(input: LogExportScanInput): LogExportScanResult {
    return scanForExportLogs(this.reads, input, this.readPolicy())
  }

  async scanForExport(input: LogExportScanInput): Promise<LogExportScanResult> {
    return await this.readCall<LogExportScanResult>('scanForExport', {
      input,
      policy: this.readPolicy(),
    })
  }

  invocationPageInline(q: LogQueryInput & { cursor?: string }): InvocationPage {
    return invocationPageLogs(this.reads, q, this.readPolicy())
  }

  async invocationPage(q: LogQueryInput & { cursor?: string }): Promise<InvocationPage> {
    return await this.readCall<InvocationPage>('invocationPage', {
      input: q,
      policy: this.readPolicy(),
    })
  }

  invocationRecordsInline(
    invocationId: string,
    q: Omit<LogQueryInput, 'invocationId' | 'limit'> & { limit?: number }
  ): WrittenLogRecord[] {
    return invocationRecordsLogs(this.reads, invocationId, q, this.readPolicy())
  }

  async invocationRecords(
    invocationId: string,
    q: Omit<LogQueryInput, 'invocationId' | 'limit'> & { limit?: number }
  ): Promise<WrittenLogRecord[]> {
    return await this.readCall<WrittenLogRecord[]>('invocationRecords', {
      invocationId,
      input: q,
      policy: this.readPolicy(),
    })
  }

  statsInline(q: LogQueryInput, opts: { intervalMs: number; groupBy: string }): LogStatsBucket[] {
    return statsLogs(this.reads, q, opts, this.readPolicy())
  }

  async stats(
    q: LogQueryInput,
    opts: { intervalMs: number; groupBy: string }
  ): Promise<LogStatsBucket[]> {
    return await this.readCall<LogStatsBucket[]>('stats', {
      input: q,
      opts,
      policy: this.readPolicy(),
    })
  }

  fieldKeysInline(q: Omit<LogQueryInput, 'limit'> & { hours: number; sample?: number }): string[] {
    return fieldKeysLogs(this.reads, q, this.readPolicy())
  }

  async fieldKeys(
    q: Omit<LogQueryInput, 'limit'> & { hours: number; sample?: number }
  ): Promise<string[]> {
    return await this.readCall<string[]>('fieldKeys', {
      input: q,
      policy: this.readPolicy(),
    })
  }

  /** Delete every stored row of one team across all day files. Teams are
   * lifecycle boundaries: a deleted team's logs must not survive to be
   * re-attached to a recreated team id, so team deletion calls this after
   * the postgres purge. Returns the number of rows removed. */
  deleteTeamRowsInline(teamId: string): number {
    return deleteTeamRowsLogs(this.reads, teamId)
  }

  async deleteTeamRows(teamId: string): Promise<number> {
    return await this.readCall<number>('deleteTeamRows', { teamId })
  }

  /** Delete every stored row of one worker in one cell across all day files.
   * Worker ids are deterministic (`team:name`), so a deleted worker's logs
   * would otherwise reattach to a same-named recreation. `throughMs` keeps
   * rows logged after that instant. Returns the number of rows removed. */
  deleteWorkerRowsInline(cellId: string, workerId: string, throughMs?: number): number {
    return deleteWorkerRowsLogs(this.reads, cellId, workerId, throughMs)
  }

  async deleteWorkerRows(cellId: string, workerId: string, throughMs?: number): Promise<number> {
    return await this.readCall<number>('deleteWorkerRows', { cellId, workerId, throughMs })
  }

  /** Inline maintenance for focused store tests and maintenance tooling. */
  maintainInline(overrides: { retentionDays?: number; maxBytes?: number } = {}): LogMaintainReport {
    return maintainLogFiles(
      this.dir,
      {
        close: (day) => {
          const db = this.dbs.get(day)
          if (db) {
            db.close()
            this.dbs.delete(day)
          }
        },
      },
      {
        nowMs: this.opts.now?.() ?? Date.now(),
        retentionDays: overrides.retentionDays ?? this.opts.retentionDays ?? 7,
        maxBytes: overrides.maxBytes ?? this.opts.maxBytes ?? 0,
      }
    ).report
  }

  /** Run retention on the writer worker, ordered behind every queued ingest
   * batch. The worker closes its own write handles before unlinking day files;
   * the read handles closed here are then harmless even if a concurrent query
   * already holds one open. */
  async maintain(
    overrides: { retentionDays?: number; maxBytes?: number } = {}
  ): Promise<LogMaintainReport> {
    const result = await this.ingestWriter().call<{
      report: LogMaintainReport
      deletedDays: string[]
    }>('maintain', {
      nowMs: this.opts.now?.() ?? Date.now(),
      retentionDays: overrides.retentionDays ?? this.opts.retentionDays ?? 7,
      maxBytes: overrides.maxBytes ?? this.opts.maxBytes ?? 0,
    })
    for (const day of result.deletedDays) {
      const db = this.dbs.get(day)
      if (db) {
        db.close()
        this.dbs.delete(day)
      }
    }
    if (this.reader && result.deletedDays.length) {
      // This control message must not be dropped when concurrent reads fill
      // the bounded queue; leaving a deleted day handle cached would let a
      // recreated file be read through the old unlinked inode.
      await this.readCall<null>('closeDays', { days: result.deletedDays }, { force: true })
    }
    return result.report
  }

  close(): void {
    for (const db of this.dbs.values()) db.close()
    this.dbs.clear()
    this.writer?.close()
    this.reader?.close()
  }

  async closeAsync(): Promise<void> {
    for (const db of this.dbs.values()) db.close()
    this.dbs.clear()
    await Promise.all([this.writer?.closeAsync(), this.reader?.closeAsync()])
  }
}
