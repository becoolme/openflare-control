import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
// Type-stripped Node/tsx workers do not resolve TypeScript sources through
// `.js` specifiers; rewriteRelativeImportExtensions emits `.js` in dist.
import { PRAGMAS, SCHEMA } from './schema.ts'
import {
  prepareMetricsWriteStatements,
  writeMetricsPoints,
  type MetricsWriteStatements,
} from './writeCore.ts'
import type { BucketName, BucketOptions, Point } from './types.js'

interface WriteMessage {
  bucket: BucketName
  bucketOpts: BucketOptions
  points: Point[]
  dedupeKey?: string
  nowMs: number
}

interface Request {
  id: number
  type: string
  payload: WriteMessage
}

interface BucketConnection {
  db: DatabaseSync
  opts: BucketOptions
  stmts: MetricsWriteStatements
}

const dir = (workerData as { dir: string }).dir
const buckets = new Map<BucketName, BucketConnection>()

function bucket(name: BucketName, opts: BucketOptions): BucketConnection {
  const existing = buckets.get(name)
  if (existing) {
    existing.opts = opts
    return existing
  }
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, `${name}.db`))
  for (const pragma of PRAGMAS) db.exec(pragma)
  db.exec(SCHEMA)
  const connection = { db, opts, stmts: prepareMetricsWriteStatements(db) }
  buckets.set(name, connection)
  return connection
}

if (!parentPort) throw new Error('metrics ingest writer must run as a worker thread')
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
    if (message.type !== 'write') throw new Error(`unknown metrics writer request ${message.type}`)
    const { payload } = message
    const b = bucket(payload.bucket, payload.bucketOpts)
    const result = writeMetricsPoints(
      { db: b.db, opts: b.opts, now: () => payload.nowMs, stmts: b.stmts },
      payload.points,
      { dedupeKey: payload.dedupeKey }
    )
    response = { id: message.id, ok: true, result }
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
  for (const b of buckets.values()) {
    try {
      b.db.close()
    } catch {
      // ignore: the worker is already exiting
    }
  }
  buckets.clear()
})

port.postMessage({ type: 'ready' })
