import { describe, expect, it, vi } from 'vitest'
import {
  appendPlaneEvent,
  mapPlaneEvent,
  planeEventHead,
  type PlaneEventQueryable,
} from './planeEvents.js'
import { parseWatchKinds, parseWatchWaitSeconds, watchQuery } from './admin/watch.js'

describe('appendPlaneEvent', () => {
  it('writes one INSERT on the caller-owned transaction client', async () => {
    const query = vi.fn(async () => ({ rows: [] }))
    const client: PlaneEventQueryable = { query: query as never }
    await appendPlaneEvent(client, {
      kind: 'publication.acked',
      resourceKind: 'publication',
      resourceId: 'cell-a:4',
      teamId: null,
      payload: { cellId: 'cell-a', revision: 4, status: 'APPLIED' },
    })
    expect(query).toHaveBeenCalledTimes(1)
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain('insert into plane_events')
    expect(sql).not.toContain('begin')
    expect(sql).not.toContain('commit')
    expect(params).toEqual([
      'publication.acked',
      'publication',
      'cell-a:4',
      null,
      JSON.stringify({ cellId: 'cell-a', revision: 4, status: 'APPLIED' }),
    ])
  })

  it('defaults team_id to null and payload to an empty object', async () => {
    const query = vi.fn(async () => ({ rows: [] }))
    await appendPlaneEvent(
      { query: query as never },
      {
        kind: 'cell.status.changed',
        resourceKind: 'cell',
        resourceId: 'cell-b',
      }
    )
    const [, params] = query.mock.calls[0] as unknown as [string, unknown[]]
    expect(params).toEqual(['cell.status.changed', 'cell', 'cell-b', null, '{}'])
  })
})

describe('planeEventHead', () => {
  it('keeps the head at least at the retention floor boundary', () => {
    expect(planeEventHead(1, 0)).toEqual({ head: 0, floor: 1 })
    expect(planeEventHead(null, null)).toEqual({ head: 0, floor: 1 })
    expect(planeEventHead(5, 12)).toEqual({ head: 12, floor: 5 })
    expect(planeEventHead(10, 7)).toEqual({ head: 9, floor: 10 })
  })
})

describe('watch query parsing', () => {
  it('parses, dedupes and validates kinds', () => {
    expect(parseWatchKinds(undefined)).toBeNull()
    expect(parseWatchKinds('publication.acked,cell_op.state_changed')).toEqual([
      'publication.acked',
      'cell_op.state_changed',
    ])
    expect(parseWatchKinds('publication.acked,publication.acked')).toEqual(['publication.acked'])
    expect(() => parseWatchKinds('')).toThrow()
    expect(() => parseWatchKinds('bad kind')).toThrow()
    expect(() =>
      parseWatchKinds(Array.from({ length: 33 }, (_, i) => `kind${i}`).join(','))
    ).toThrow()
  })

  it('clamps wait seconds to 0-30 and rejects invalid values', () => {
    expect(parseWatchWaitSeconds(undefined)).toBe(0)
    expect(parseWatchWaitSeconds('0')).toBe(0)
    expect(parseWatchWaitSeconds('12')).toBe(12)
    expect(parseWatchWaitSeconds('0.5')).toBe(0.5)
    expect(parseWatchWaitSeconds('999')).toBe(30)
    expect(() => parseWatchWaitSeconds('-1')).toThrow()
  })

  it('validates the wire query schema', () => {
    expect(watchQuery.safeParse({}).success).toBe(true)
    expect(watchQuery.safeParse({ since: '0', wait: '30' }).success).toBe(true)
    expect(watchQuery.safeParse({ since: '-1' }).success).toBe(false)
    expect(watchQuery.safeParse({ since: '9999999999999999' }).success).toBe(false)
    expect(watchQuery.safeParse({ wait: 'soon' }).success).toBe(false)
    expect(watchQuery.safeParse({ unknown: 'x' }).success).toBe(false)
  })

  it('maps event rows to the wire shape', () => {
    expect(
      mapPlaneEvent({
        seq: '12',
        kind: 'publication.acked',
        resource_kind: 'publication',
        resource_id: 'cell-a:4',
        team_id: null,
        payload: { status: 'APPLIED' },
        created_at: new Date('2026-01-02T03:04:05.000Z'),
      })
    ).toEqual({
      seq: 12,
      kind: 'publication.acked',
      resourceKind: 'publication',
      resourceId: 'cell-a:4',
      teamId: null,
      payload: { status: 'APPLIED' },
      createdAt: '2026-01-02T03:04:05.000Z',
    })
  })
})
