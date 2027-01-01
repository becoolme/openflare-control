/**
 * Regression coverage for team-scoped logstore purging: deleting a team must
 * remove its rows from every day file so a recreated team id cannot re-attach
 * the dead tenant's retained logs, while other teams' rows survive intact.
 */
import { describe, expect, it } from 'vitest'
import { testLogStore, type LogWriteRecord } from './index.js'

const record = (teamId: string, suffix: string, tsMs: number): LogWriteRecord => ({
  workerId: `${teamId}:${suffix}`,
  teamId,
  bootId: 'boot-1',
  seq: 1,
  tsMs,
  level: 'info',
  kind: 'outcome',
  message: `${suffix}-message`,
  outcome: 'ok',
  status: 200,
  code: null,
  truncated: false,
  invocationId: `inv-${suffix}`,
  meta: null,
  fields: null,
})

describe('logstore deleteTeamRows', () => {
  it('removes every row of the team across day files and keeps other tenants', () => {
    const store = testLogStore()
    const dayMs = 24 * 60 * 60 * 1000
    const now = Date.now()
    // rows in two distinct day files for the doomed team, plus control rows
    store.writeBatchInline('cell-1', 'boot-1', [record('dead-team', 'w1', now)])
    store.writeBatchInline('cell-1', 'boot-1', [record('dead-team', 'w2', now - 2 * dayMs)])
    store.writeBatchInline('cell-1', 'boot-1', [record('other-team', 'w1', now)])

    const before = store.queryInline({ cellId: 'cell-1', since: now - 3 * dayMs, limit: 100 }).logs
    expect(before).toHaveLength(3)

    const removed = store.deleteTeamRowsInline('dead-team')
    expect(removed).toBe(2)

    const after = store.queryInline({ cellId: 'cell-1', since: now - 3 * dayMs, limit: 100 }).logs
    expect(after).toHaveLength(1)
    expect(after[0]!.teamId).toBe('other-team')
    // a repeat delete is a no-op, not an error
    expect(store.deleteTeamRowsInline('dead-team')).toBe(0)
    store.close()
  })
})
