import { describe, expect, it } from 'vitest'
import {
  discardedCommits,
  formatLocalMs,
  formatUtcMs,
  parseTimeTravelOutcome,
  parseTimeTravelPayload,
  parseUtcDatetimeLocal,
  targetText,
  toUtcDatetimeLocal,
  truncateBookmark,
} from '../app/utils/d1TimeTravel'

const outcome = {
  databaseId: 'db',
  targetMs: 1_700_000_000_000,
  resolvedEpoch: 1,
  resolvedLsn: 40,
  resolvedAtMs: 1_699_999_000_000,
  snapshotLsn: 30,
  segmentsReplayed: 10,
  previousEpoch: 2,
  previousLsn: 96,
  newEpoch: 2,
  newLsn: 96,
  previousBookmark: 'pb',
  newBookmark: null,
  dryRun: true,
}

describe('parseTimeTravelOutcome', () => {
  it('parses a full outcome', () => {
    expect(parseTimeTravelOutcome(outcome)).toEqual(outcome)
  })

  it('rejects non-outcome shapes instead of fabricating a restore', () => {
    expect(parseTimeTravelOutcome(null)).toBeNull()
    expect(parseTimeTravelOutcome({})).toBeNull()
    expect(parseTimeTravelOutcome({ resolvedLsn: 1 })).toBeNull()
    expect(parseTimeTravelOutcome('done')).toBeNull()
    // a query-op result must never parse as a time-travel outcome
    expect(parseTimeTravelOutcome({ results: [{ results: [], success: true }] })).toBeNull()
  })

  it('rejects timestamps outside the ECMAScript Date range instead of crashing the render', () => {
    // One poisoned op previously took the whole history view down for every
    // console user: targetText → formatUtcMs → toISOString throws RangeError
    // beyond ±8.64e15. The parsers now drop or reject such values and the
    // formatters fall back to the absent-value dash.
    const poisoned = 9_000_000_000_000_000 // beyond ±8.64e15, finite
    expect(parseTimeTravelOutcome({ ...outcome, resolvedAtMs: poisoned })).toBeNull()
    const parsedTarget = parseTimeTravelOutcome({ ...outcome, targetMs: poisoned })
    expect(parsedTarget).not.toBeNull()
    expect(parsedTarget?.targetMs).toBeNull()
    // boundary values exactly at the range edge still parse
    const atEdge = parseTimeTravelOutcome({ ...outcome, resolvedAtMs: 8_640_000_000_000_000 })
    expect(atEdge).not.toBeNull()

    expect(parseTimeTravelPayload({ atMs: poisoned })).toEqual({})
    expect(parseTimeTravelPayload({ atMs: 8_640_000_000_000_000 })).toEqual({
      atMs: 8_640_000_000_000_000,
    })
    // the render path itself never throws, even if a value bypasses the parsers
    expect(() => formatUtcMs(poisoned)).not.toThrow()
    expect(formatUtcMs(poisoned)).toBe('—')
    expect(formatUtcMs(-poisoned)).toBe('—')
    expect(formatUtcMs(Number.NaN)).toBe('—')
    expect(formatLocalMs(poisoned)).toBe('—')
    expect(targetText({ atMs: poisoned })).toBe('—')
    // valid timestamps render exactly as before
    expect(formatUtcMs(1_700_000_000_000)).toBe('2023-11-14 22:13:20 UTC')
  })

  it('tolerates missing optional fields', () => {
    const parsed = parseTimeTravelOutcome({
      resolvedLsn: 40,
      resolvedAtMs: 100,
      previousLsn: 96,
    })
    expect(parsed).toMatchObject({
      targetMs: null,
      previousBookmark: null,
      newBookmark: null,
      dryRun: false,
    })
  })
})

describe('discardedCommits', () => {
  it('is the commits between the target and the head', () => {
    expect(discardedCommits(parseTimeTravelOutcome(outcome)!)).toBe(56)
  })

  it('never goes negative when the target is at/after the head', () => {
    const at = parseTimeTravelOutcome({ ...outcome, resolvedLsn: 96 })!
    expect(discardedCommits(at)).toBe(0)
    const beyond = parseTimeTravelOutcome({ ...outcome, resolvedLsn: 130 })!
    expect(discardedCommits(beyond)).toBe(0)
  })
})

describe('parseTimeTravelPayload', () => {
  it('keeps only the target metadata fields', () => {
    expect(parseTimeTravelPayload({ atMs: 5, dryRun: true })).toEqual({ atMs: 5, dryRun: true })
    expect(parseTimeTravelPayload({ bookmark: 'bm' })).toEqual({ bookmark: 'bm' })
    expect(parseTimeTravelPayload({ bookmark: 42, atMs: 'x' })).toEqual({})
  })

  it('returns null for non-objects', () => {
    expect(parseTimeTravelPayload(null)).toBeNull()
    expect(parseTimeTravelPayload('bm')).toBeNull()
  })
})

describe('time formatting', () => {
  it('renders UTC pinned and locale-independent', () => {
    expect(formatUtcMs(1_700_000_000_000)).toBe('2023-11-14 22:13:20 UTC')
  })

  it('renders a local hint containing the same calendar instant', () => {
    // exact wall-clock depends on the browser timezone; the shape does not
    expect(formatLocalMs(1_700_000_000_000)).toMatch(/Nov 1[45], 2023/)
  })

  it('round-trips datetime-local values as UTC', () => {
    expect(parseUtcDatetimeLocal('2023-11-14T22:13:20')).toBe(1_700_000_000_000)
    expect(toUtcDatetimeLocal(1_700_000_000_000)).toBe('2023-11-14T22:13:20')
    expect(parseUtcDatetimeLocal('2023-11-14T22:13:20Z')).toBe(1_700_000_000_000)
    expect(parseUtcDatetimeLocal('')).toBeNull()
    expect(parseUtcDatetimeLocal('junk')).toBeNull()
  })
})

describe('truncateBookmark', () => {
  it('keeps short bookmarks whole and ellipsizes long ones', () => {
    expect(truncateBookmark('abc')).toBe('abc')
    const bm = '0000000000000002-0000000000000060-0123456789abcdef'
    const truncated = truncateBookmark(bm)
    expect(truncated).toContain('…')
    expect(truncated.startsWith('00000000000000')).toBe(true)
    expect(truncated.endsWith('23456789abcdef')).toBe(true)
    expect(truncated.length).toBeLessThan(bm.length)
  })
})

describe('targetText', () => {
  it('prefers the requested input so pending/failed ops stay legible', () => {
    expect(targetText({ atMs: 1_700_000_000_000 })).toBe('2023-11-14 22:13:20 UTC')
    expect(targetText({ bookmark: 'x'.repeat(60) })).toContain('…')
    expect(targetText({})).toBe('—')
    expect(targetText(null)).toBe('—')
  })
})
