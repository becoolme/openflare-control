import type { Pool } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LogWriteRecord } from './logstore/types.js'
import { remapExceptionLogRecords } from './sourceMapIngest.js'
import { cachedSourceMap, clearSourceMapCache } from './sourceMaps.js'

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

const remappedMessage = 'TypeError: boom\n    at handler (src/foo.ts:1:1)'

type StoredMap = {
  version_id: string
  worker_id: string
  source_map: string
  sha256: string
}

function mockPool(storedRows: StoredMap[]) {
  const metadataCalls: unknown[][] = []
  const blobCalls: unknown[][] = []
  const blobSql: string[] = []
  const query = vi.fn(async (text: string, values: unknown[] = []) => {
    if (text.includes('s.source_map')) {
      blobCalls.push(values)
      blobSql.push(text)
      const [workerIds, versionIds, digests] = values as [string[], string[], string[]]
      const wanted = new Set(
        workerIds.map(
          (workerId, index) => `${workerId}\u0000${versionIds[index]}\u0000${digests[index]}`
        )
      )
      const rows: { source_map: string; sha256: string }[] = []
      const seen = new Set<string>()
      for (const row of storedRows) {
        if (!wanted.has(`${row.worker_id}\u0000${row.version_id}\u0000${row.sha256}`)) continue
        if (seen.has(row.sha256)) continue
        seen.add(row.sha256)
        rows.push({ source_map: row.source_map, sha256: row.sha256 })
      }
      return { rows }
    }
    metadataCalls.push(values)
    const [workerIds, versionIds] = values as [string[], string[]]
    const pairs = new Set(
      workerIds.map((workerId, index) => `${workerId}\u0000${versionIds[index]}`)
    )
    return {
      rows: storedRows
        .filter((row) => pairs.has(`${row.worker_id}\u0000${row.version_id}`))
        .map((row) => ({
          version_id: row.version_id,
          worker_id: row.worker_id,
          sha256: row.sha256,
        })),
    }
  })
  return {
    pool: { query } as unknown as Pick<Pool, 'query'>,
    query,
    metadataCalls,
    blobCalls,
    blobSql,
  }
}

describe('remapExceptionLogRecords', () => {
  afterEach(() => {
    clearSourceMapCache()
  })

  it("returns 0 rows for Worker A referencing Worker B's version_id", async () => {
    const storedRows = [
      {
        version_id: 'v-b',
        worker_id: 'team-b:other',
        source_map: sourceMap,
        sha256: 'a'.repeat(64),
      },
    ]
    const { pool, query, blobCalls } = mockPool(storedRows)
    const input = [
      record({
        workerId: 'team-a:api',
        invocationId: 'inv-1',
        meta: { scriptVersion: 'v-b' },
      }),
    ]
    const output = await remapExceptionLogRecords(pool, 'cell-a', input)

    expect(query).toHaveBeenCalledTimes(1)
    expect(blobCalls).toHaveLength(0)
    const sql = query.mock.calls[0]?.[0]
    expect(sql).toContain('unnest($1::text[], $2::text[])')
    expect(sql).toContain('v.worker_id = p.worker_id')
    expect(sql).toContain('v.version_id = p.version_id')
    expect(sql).not.toContain('s.source_map')
    expect(query.mock.calls[0]?.[1]).toEqual([['team-a:api'], ['v-b']])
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

  it('does not fetch source_map on a second batch for a cached digest', async () => {
    const storedRows: StoredMap[] = [
      {
        version_id: 'v-1',
        worker_id: 'team-a:api',
        source_map: sourceMap,
        sha256: 'a'.repeat(64),
      },
    ]
    const { pool, metadataCalls, blobCalls } = mockPool(storedRows)
    const input = [
      record({
        invocationId: 'inv-1',
        meta: { scriptVersion: 'v-1' },
      }),
    ]

    const first = await remapExceptionLogRecords(pool, 'cell-a', input)
    expect(first[0]?.message).toBe(remappedMessage)
    expect(blobCalls).toHaveLength(1)
    expect(blobCalls[0]).toEqual([['team-a:api'], ['v-1'], ['a'.repeat(64)]])

    const second = await remapExceptionLogRecords(pool, 'cell-a', input)
    expect(second[0]?.message).toBe(remappedMessage)
    expect(metadataCalls).toHaveLength(2)
    expect(blobCalls).toHaveLength(1)
  })

  it('fetches source_map only for digests missing from the cache', async () => {
    const cachedDigest = 'a'.repeat(64)
    const missingDigest = 'b'.repeat(64)
    cachedSourceMap(cachedDigest, sourceMap)
    const storedRows: StoredMap[] = [
      {
        version_id: 'v-cached',
        worker_id: 'team-a:cached',
        source_map: sourceMap,
        sha256: cachedDigest,
      },
      {
        version_id: 'v-missing',
        worker_id: 'team-a:missing',
        source_map: sourceMap,
        sha256: missingDigest,
      },
    ]
    const { pool, blobCalls, blobSql } = mockPool(storedRows)
    const input = [
      record({
        workerId: 'team-a:cached',
        invocationId: 'inv-1',
        meta: { scriptVersion: 'v-cached' },
      }),
      record({
        workerId: 'team-a:missing',
        invocationId: 'inv-2',
        meta: { scriptVersion: 'v-missing' },
      }),
    ]

    const output = await remapExceptionLogRecords(pool, 'cell-a', input)

    expect(output.map((item) => item.message)).toEqual([remappedMessage, remappedMessage])
    expect(blobCalls).toEqual([[['team-a:missing'], ['v-missing'], [missingDigest]]])
    expect(blobSql[0]).toContain('s.sha256 = p.sha256')
  })

  it('fetches each missed digest once when versions share a source map', async () => {
    const digest = 'c'.repeat(64)
    const storedRows: StoredMap[] = [
      {
        version_id: 'v-1',
        worker_id: 'team-a:api',
        source_map: sourceMap,
        sha256: digest,
      },
      {
        version_id: 'v-2',
        worker_id: 'team-a:api',
        source_map: sourceMap,
        sha256: digest,
      },
    ]
    const { pool, blobCalls, blobSql } = mockPool(storedRows)
    const input = [
      record({ invocationId: 'inv-1', meta: { scriptVersion: 'v-1' } }),
      record({ invocationId: 'inv-2', meta: { scriptVersion: 'v-2' } }),
    ]

    const output = await remapExceptionLogRecords(pool, 'cell-a', input)

    expect(output.map((item) => item.message)).toEqual([remappedMessage, remappedMessage])
    expect(blobCalls).toHaveLength(1)
    expect(blobCalls[0]).toEqual([
      ['team-a:api', 'team-a:api'],
      ['v-1', 'v-2'],
      [digest, digest],
    ])
    expect(blobSql[0]).toContain('distinct on (p.sha256)')
  })

  it('leaves records untouched when the map cannot be decoded', async () => {
    const storedRows: StoredMap[] = [
      {
        version_id: 'v-1',
        worker_id: 'team-a:api',
        source_map: 'not json',
        sha256: 'd'.repeat(64),
      },
    ]
    const { pool, blobCalls } = mockPool(storedRows)
    const input = [record({ invocationId: 'inv-1', meta: { scriptVersion: 'v-1' } })]

    const output = await remapExceptionLogRecords(pool, 'cell-a', input)

    expect(output).toEqual(input)
    expect(blobCalls).toHaveLength(1)
  })
})
