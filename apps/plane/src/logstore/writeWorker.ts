import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
// Type-stripped Node/tsx workers do not resolve TypeScript sources through
// `.js` specifiers; rewriteRelativeImportExtensions emits `.js` in dist.
import { maintainLogFiles } from './maintenanceCore.ts'
import { migrateLogDb, PRAGMAS } from './schema.ts'
import {
  MAX_OPEN_LOG_DB_HANDLES,
  writeBatchToConnections,
  type LogBatchWritePolicy,
} from './writeCore.ts'
import type { LogWriteRecord } from './types.js'

interface WriteBatchMessage {
  cellId: string
  bootId: string
  records: readonly LogWriteRecord[]
  policy: LogBatchWritePolicy
}

interface MaintainMessage {
  nowMs: number
  retentionDays: number
  maxBytes: number
}

type Request =
  | { id: number; type: 'writeBatch'; payload: WriteBatchMessage }
  | { id: number; type: 'maintain'; payload: MaintainMessage }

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

if (!parentPort) throw new Error('log ingest writer must run as a worker thread')
const port = parentPort

port.on('message', (message: Request) => {
  port.postMessage({ type: 'active', active: true })
  let response: {
    id: number
    ok: boolean
    result?: unknown
    error?: { name: string; message: string }
  }
  const requestType = message.type
  try {
    mkdirSync(dir, { recursive: true })
    if (message.type === 'writeBatch') {
      const result = writeBatchToConnections(
        { open },
        message.payload.cellId,
        message.payload.bootId,
        message.payload.records,
        message.payload.policy
      )
      response = { id: message.id, ok: true, result }
    } else if (message.type === 'maintain') {
      const result = maintainLogFiles(
        dir,
        {
          close: (day) => {
            const db = dbs.get(day)
            if (db) {
              db.close()
              dbs.delete(day)
            }
          },
        },
        message.payload
      )
      response = { id: message.id, ok: true, result }
    } else {
      throw new Error(`unknown log writer request ${requestType}`)
    }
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
