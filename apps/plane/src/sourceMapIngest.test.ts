import type { Pool } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import type { LogWriteRecord } from './logstore/types.js'
import { remapExceptionLogRecords } from './sourceMapIngest.js'

function record(overrides: Partial<LogWriteRecord> = {}): LogWriteRecord {
  return {
    workerId: 'team-a:api',
    teamId: 'team-a',
    bootId: 'boot-a',
    seq: 1,
    tsMs: Date.now(),
    level: 'error',
    kind: 'exception',
    message: 'TypeError: boom\n    at handler (worker.js:1:5)',
    outcome: null,
    status: null,
    code: null,
    truncated: false,
    invocationId: null,
    meta: null,
    fields: null,
    ...overrides,
  }
}

const sourceMap = JSON.stringify({
  version: 3,
  file: 'worker.js',
  sources: ['src/foo.ts'],
  names: [],
  mappings: 'AAAA',
})

describe('remapExceptionLogRecords', () => {
  it("returns 0 rows for Worker A referencing Worker B's version_id", async () => {
    const storedRows = [
      {
        version_id: 'v-b',
        worker_id: 'team-b:other',
        source_map: sourceMap,
        sha256: 'a'.repeat(64),
      },
    ]
    let returnedRows = storedRows
    const query = vi.fn(async (_text: string, values: unknown[] = []) => {
      const [workerIds, versionIds] = values as [string[], string[]]
      const pairs = new Set(
        workerIds.map((workerId, index) => `${workerId}\u0000${versionIds[index]}`)
      )
      returnedRows = storedRows.filter((row) =>
        pairs.has(`${row.worker_id}\u0000${row.version_id}`)
      )
      return { rows: returnedRows }
    })
    const input = [
      record({
        workerId: 'team-a:api',
        invocationId: 'inv-1',
        meta: { scriptVersion: 'v-b' },
      }),
    ]
    const output = await remapExceptionLogRecords(
      { query } as unknown as Pick<Pool, 'query'>,
      'cell-a',
      input
    )

    expect(query).toHaveBeenCalledTimes(1)
    const sql = query.mock.calls[0]?.[0]
    expect(sql).toContain('unnest($1::text[], $2::text[])')
    expect(sql).toContain('v.worker_id = p.worker_id')
    expect(sql).toContain('v.version_id = p.version_id')
    expect(query.mock.calls[0]?.[1]).toEqual([['team-a:api'], ['v-b']])
    expect(returnedRows).toHaveLength(0)
    expect(output).toEqual(input)
  })

  it('looks up each selected worker and version pair', async () => {
    const query = vi.fn(async (_text: string, _values: unknown[] = []) => ({ rows: [] }))
    const input = [
      record({
        workerId: 'team-a:api',
        invocationId: 'inv-1',
        meta: { scriptVersion: 'v-shared' },
      }),
      record({
        workerId: 'team-b:other',
        invocationId: 'inv-2',
        meta: { scriptVersion: 'v-shared' },
      }),
    ]
    await remapExceptionLogRecords({ query } as unknown as Pick<Pool, 'query'>, 'cell-a', input)

    expect(query.mock.calls[0]?.[1]).toEqual([
      ['team-a:api', 'team-b:other'],
      ['v-shared', 'v-shared'],
    ])
  })
})
