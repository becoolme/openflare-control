import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LogStore } from './store.js'

export function testLogStore(opts: ConstructorParameters<typeof LogStore>[1] = {}): LogStore {
  const dir = mkdtempSync(join(tmpdir(), 'plane-logs-test-'))
  const store = new LogStore(dir, { clientIpMode: 'full', retentionDays: 7, maxBytes: 0, ...opts })
  process.once('exit', () => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return store
}
