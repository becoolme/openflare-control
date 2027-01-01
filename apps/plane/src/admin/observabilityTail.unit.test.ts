import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { registerObservability } from './observability.js'
import type { AdminDeps } from './context.js'
import {
  TailHub,
  type LogPage,
  type LogQueryInput,
  type LogStore,
  type WrittenLogRecord,
} from '../logstore/index.js'

function record(id: string, message: string): WrittenLogRecord {
  return {
    id,
    rowId: Number(id.slice(id.indexOf(':') + 1)),
    day: id.slice(0, id.indexOf(':')),
    cellId: 'cell-1',
    workerId: 'team-a:api',
    teamId: 'team-a',
    bootId: 'boot-1',
    seq: 1,
    tsMs: Date.parse('2026-01-10T12:00:00Z'),
    level: 'info',
    kind: 'log',
    message,
    outcome: null,
    status: null,
    code: null,
    truncated: false,
    invocationId: null,
    trigger: null,
    method: null,
    url: null,
    cpuMs: null,
    wallMs: null,
    scriptVersion: null,
    clientIp: null,
    country: null,
    asn: null,
    meta: null,
    fields: null,
  }
}

describe('observability tail replay', () => {
  it('orders live records after the async backlog and drops duplicates', async () => {
    const tailHub = new TailHub()
    let resolveBacklog: ((page: LogPage) => void) | null = null
    let queryInput: LogQueryInput | undefined
    const logstore = {
      query: (input: LogQueryInput) => {
        queryInput = input
        return new Promise<LogPage>((resolve) => {
          resolveBacklog = resolve
        })
      },
    } as unknown as LogStore
    const pool = {
      query: async (sql: string) => {
        if (sql.includes('plane_team_members')) return { rows: [{ team_id: 'team-a' }] }
        return { rows: [] }
      },
    }
    const app = new Hono()
    app.use('*', async (c, next) => {
      c.set('member', { login: 'alice', credentialHash: 'hash' })
      await next()
    })
    registerObservability(app, { pool, logstore, tailHub } as unknown as AdminDeps)

    const res = await app.request('/api/v1/observability/tail?team=team-a', {
      headers: { 'last-event-id': '2026-01-10:0' },
    })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    const readText = async (): Promise<string> => {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('timed out waiting for tail frame')), 2_000)
        ),
      ])
      return chunk.done ? '' : decoder.decode(chunk.value)
    }
    try {
      const connected = await readText()
      expect(connected).toContain(': connected')
      expect(queryInput?.after).toBe('2026-01-10:0')

      const backlogRow = record('2026-01-10:1', 'backlog-only')
      const duplicateRow = record('2026-01-10:1', 'backlog-only')
      const liveRow = record('2026-01-10:2', 'live-only')
      tailHub.publish([duplicateRow, liveRow])
      resolveBacklog!({ logs: [backlogRow], hasMore: false, nextCursor: null })

      let frames = ''
      while (!frames.includes('backlog-only') || !frames.includes('live-only')) {
        const chunk = await readText()
        if (!chunk) break
        frames += chunk
      }
      expect(frames.split('backlog-only').length - 1).toBe(1)
      expect(frames.indexOf('backlog-only')).toBeLessThan(frames.indexOf('live-only'))
    } finally {
      await reader.cancel()
    }
  })
})
