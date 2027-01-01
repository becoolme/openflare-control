import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
// Type-stripped Node/tsx workers do not resolve TypeScript sources through
// `.js` specifiers; rewriteRelativeImportExtensions emits `.js` in dist.
import { readLogDayFiles } from './maintenanceCore.ts'
import { migrateLogDb, PRAGMAS } from './schema.ts'
import { MAX_OPEN_LOG_DB_HANDLES } from './writeCore.ts'
import {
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
} from './readCore.ts'
import type { LogExportScanInput, LogQueryInput, WrittenLogRecord } from './types.js'

type Request =
  | { id: number; type: 'query'; payload: { input: LogQueryInput; policy: LogReadPolicy } }
  | {
      id: number
      type: 'scanForExport'
      payload: { input: LogExportScanInput; policy: LogReadPolicy }
    }
  | {
      id: number
      type: 'invocationPage'
      payload: { input: LogQueryInput & { cursor?: string }; policy: LogReadPolicy }
    }
  | {
      id: number
      type: 'invocationRecords'
      payload: {
        invocationId: string
        input: Omit<LogQueryInput, 'invocationId' | 'limit'> & { limit?: number }
        policy: LogReadPolicy
      }
    }
  | {
      id: number
      type: 'stats'
      payload: {
        input: LogQueryInput
        opts: { intervalMs: number; groupBy: string }
        policy: LogReadPolicy
      }
    }
  | {
      id: number
      type: 'fieldKeys'
      payload: {
        input: Omit<LogQueryInput, 'limit'> & { hours: number; sample?: number }
        policy: LogReadPolicy
      }
    }
  | { id: number; type: 'deleteTeamRows'; payload: { teamId: string } }
  | {
      id: number
      type: 'deleteWorkerRows'
      payload: { cellId: string; workerId: string; throughMs?: number }
    }
  | { id: number; type: 'closeDays'; payload: { days: readonly string[] } }

const dir = (workerData as { dir: string }).dir
const dbs = new Map<string, DatabaseSync>()

function open(day: string): DatabaseSync {
  const existing = dbs.get(day)
  if (existing) {
    dbs.delete(day)
    dbs.set(day, existing)
    return existing
  }
  while (dbs.size >= MAX_OPEN_LOG_DB_HANDLES) {
    const oldest = dbs.keys().next().value as string | undefined
    if (oldest === undefined) break
    const evicted = dbs.get(oldest)!
    dbs.delete(oldest)
    evicted.close()
  }
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, `${day}.db`))
  for (const pragma of PRAGMAS) db.exec(pragma)
  migrateLogDb(db)
  dbs.set(day, db)
  return db
}

function existing(day: string): DatabaseSync | null {
  const cached = dbs.get(day)
  if (cached) {
    dbs.delete(day)
    dbs.set(day, cached)
    return cached
  }
  if (!existsSync(join(dir, `${day}.db`))) return null
  return open(day)
}

function dayFiles(): DayFile[] {
  return readLogDayFiles(dir)
}

const access: LogReadAccess = { existing, dayFiles }

function closeDays(days: readonly string[]): void {
  for (const day of days) {
    const db = dbs.get(day)
    if (!db) continue
    dbs.delete(day)
    db.close()
  }
}

function run(message: Request): unknown {
  mkdirSync(dir, { recursive: true })
  switch (message.type) {
    case 'query':
      return queryLogs(access, message.payload.input, message.payload.policy)
    case 'scanForExport':
      return scanForExportLogs(access, message.payload.input, message.payload.policy)
    case 'invocationPage':
      return invocationPageLogs(access, message.payload.input, message.payload.policy)
    case 'invocationRecords':
      return invocationRecordsLogs(
        access,
        message.payload.invocationId,
        message.payload.input,
        message.payload.policy
      ) as WrittenLogRecord[]
    case 'stats':
      return statsLogs(access, message.payload.input, message.payload.opts, message.payload.policy)
    case 'fieldKeys':
      return fieldKeysLogs(access, message.payload.input, message.payload.policy)
    case 'deleteTeamRows':
      return deleteTeamRowsLogs(access, message.payload.teamId)
    case 'deleteWorkerRows':
      return deleteWorkerRowsLogs(
        access,
        message.payload.cellId,
        message.payload.workerId,
        message.payload.throughMs
      )
    case 'closeDays':
      closeDays(message.payload.days)
      return null
  }
}

if (!parentPort) throw new Error('log reader must run as a worker thread')
const port = parentPort

port.on('message', (message: Request) => {
  port.postMessage({ type: 'active', active: true })
  let response: {
    id: number
    ok: boolean
    result?: unknown
    error?: { name: string; message: string }
  }
  try {
    response = { id: message.id, ok: true, result: run(message) }
  } catch (error) {
    // ignore: the failure is returned to the parent thread as an ok:false response
    response = {
      id: message.id,
      ok: false,
      error: {
        name: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
  port.postMessage({ type: 'active', active: false })
  port.postMessage(response)
})

process.once('exit', () => {
  for (const db of dbs.values()) {
    try {
      db.close()
    } catch {
      // ignore: the worker is already exiting
    }
  }
  dbs.clear()
})

port.postMessage({ type: 'ready' })
