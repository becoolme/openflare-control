import { describe, expect, it } from 'vitest'
import { nextCronTimes } from './cronPreview.js'

describe('UTC cron preview', () => {
  const next = (cron: string, after: string) =>
    nextCronTimes(cron, Date.parse(after))[0]?.slice(0, 16)
  it('matches Cloudflare weekdays, named Sunday range endpoints, and minute steps', () => {
    expect(next('*/15 * * * FRI-SUN', '2026-12-05T23:59Z')).toBe('2026-12-06T00:00')
    expect(next('1 2 * * 1', '2026-12-06T02:01Z')).toBe('2026-12-13T02:01')
    expect(next('0 0 * * MON#2', '2026-12-01T00:00Z')).toBe('2026-12-14T00:00')
    expect(next('0 0 * * FRIL', '2026-12-01T00:00Z')).toBe('2026-12-25T00:00')
  })
  it('handles month boundaries, leap years and the DOM/DOW OR rule', () => {
    expect(next('10 0 1W AUG *', '2026-07-31T23:59Z')).toBe('2026-08-03T00:10')
    expect(next('0 0 LW FEB *', '2026-02-01T00:00Z')).toBe('2026-02-27T00:00')
    expect(next('0 0 29 FEB *', '2026-02-01T00:00Z')).toBe('2028-02-29T00:00')
    expect(next('0 0 1 * FRI', '2026-12-02T00:00Z')).toBe('2026-12-04T00:00')
    expect(nextCronTimes('0 0 31 FEB *', Date.now())).toEqual([])
    expect(() => nextCronTimes('*/0 * * * *', Date.now())).toThrow()
  })
})
