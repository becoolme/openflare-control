import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LogStore } from './store.js'

interface LiveTestStore {
  store: LogStore
  dir: string
}

/**
 * Every live test store, so one shared `exit` handler can clean them all up.
 * Registering a handler per store leaked one listener (and its captured
 * store/temp dir) per `testLogStore()` call for the life of the process.
 */
const liveStores = new Set<LiveTestStore>()
let exitHandler: (() => void) | null = null

function removeExitHandlerWhenEmpty(): void {
  if (liveStores.size > 0 || exitHandler === null) return
  process.removeListener('exit', exitHandler)
  exitHandler = null
}

function deregister(entry: LiveTestStore): boolean {
  const wasLive = liveStores.delete(entry)
  if (wasLive) removeExitHandlerWhenEmpty()
  return wasLive
}

const INLINE_METHODS = {
  query: 'queryInline',
  scanForExport: 'scanForExportInline',
  invocationPage: 'invocationPageInline',
  invocationRecords: 'invocationRecordsInline',
  stats: 'statsInline',
  fieldKeys: 'fieldKeysInline',
  deleteTeamRows: 'deleteTeamRowsInline',
  deleteWorkerRows: 'deleteWorkerRowsInline',
} as const

type InlineMethodName = keyof typeof INLINE_METHODS
export type InlineLogStore = {
  [K in keyof LogStore]: K extends InlineMethodName
    ? LogStore[(typeof INLINE_METHODS)[K]]
    : LogStore[K]
}

/** Expose the synchronous inline read/delete methods under the production
 * method names for focused store tests that assert SQL behavior directly. */
export function inlineLogStore(store: LogStore): InlineLogStore {
  const methods = store as unknown as Record<string, (...args: unknown[]) => unknown>
  for (const [method, inline] of Object.entries(INLINE_METHODS)) {
    Object.defineProperty(store, method, {
      configurable: true,
      writable: true,
      value: methods[inline]!.bind(store),
    })
  }
  return store as unknown as InlineLogStore
}

export function testLogStore(opts: ConstructorParameters<typeof LogStore>[1] = {}): LogStore {
  const dir = mkdtempSync(join(tmpdir(), 'plane-logs-test-'))
  const store = new LogStore(dir, { clientIpMode: 'full', retentionDays: 7, maxBytes: 0, ...opts })
  const entry: LiveTestStore = { store, dir }
  liveStores.add(entry)
  if (exitHandler === null) {
    exitHandler = () => {
      for (const live of [...liveStores]) {
        try {
          live.store.close()
        } catch {
          // ignore: best-effort temp cleanup at exit; keep going for the others
        }
      }
      liveStores.clear()
    }
    process.on('exit', exitHandler)
  }
  // Closing a store deregisters it (and removes its temp dir at once), so a
  // long-running test/watch process neither accumulates listeners nor piles
  // up temp directories until termination.
  const originalClose = store.close.bind(store)
  store.close = () => {
    try {
      originalClose()
    } finally {
      if (deregister(entry)) {
        try {
          rmSync(dir, { recursive: true, force: true })
        } catch {
          // ignore: temp-dir removal failed; the OS temp reaper is the backstop
        }
      }
    }
  }
  return store
}
