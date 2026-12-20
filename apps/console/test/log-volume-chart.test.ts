import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import LogVolumeChart from '~/components/observability/LogVolumeChart.vue'
import { logVolumeAxisMax, logVolumeInterval, logVolumeSlots } from '~/utils/logVolume'

const MINUTE = 60_000
const since = 1_700_000_000_000
const window = { sinceMs: since, untilMs: since + 60 * MINUTE, intervalMs: MINUTE }
const first = Math.floor(since / MINUTE) * MINUTE
const buckets = [
  { startMs: first, total: 4, levels: { info: 3, error: 1 } },
  { startMs: first + 30 * MINUTE, total: 2, levels: { info: 2 } },
]

describe('log volume buckets', () => {
  it('picks a round interval that keeps the bar count readable', () => {
    const hour = 60 * MINUTE
    expect(logVolumeInterval(0, hour)).toBe(MINUTE)
    expect(logVolumeInterval(0, 24 * hour)).toBe(30 * MINUTE)
    expect(logVolumeInterval(0, 7 * 24 * hour)).toBe(2 * hour)
    expect(logVolumeInterval(10, 10)).toBe(5 * MINUTE)
    expect(logVolumeInterval(Number.NaN, 10)).toBe(5 * MINUTE)
  })

  it('restores the empty buckets the API leaves out', () => {
    const slots = logVolumeSlots(buckets, window)
    // The window is not minute-aligned, so it touches 61 buckets.
    expect(slots).toHaveLength(61)
    expect(slots.filter((slot) => slot.total).map((slot) => slot.startMs)).toEqual([
      first,
      first + 30 * MINUTE,
    ])
    expect(slots[0]).toMatchObject({ total: 4, errors: 1 })
  })

  it('rounds the axis up to whole-count gridlines', () => {
    expect([0, 1, 2, 3, 7, 11, 45, 100, 101].map(logVolumeAxisMax)).toEqual([
      1, 1, 2, 4, 10, 20, 60, 100, 200,
    ])
  })

  it('falls back to one for a non-finite axis peak', () => {
    expect(logVolumeAxisMax(Number.NaN)).toBe(1)
    expect(logVolumeAxisMax(Number.POSITIVE_INFINITY)).toBe(1)
  })
})

describe('log volume chart', () => {
  it('draws every interval and reads bars out with the arrow keys', async () => {
    const wrapper = mount(LogVolumeChart, { props: { buckets, window, pending: false } })
    expect(wrapper.findAll('.lv-slot')).toHaveLength(61)
    expect(wrapper.findAll('[data-hist-bucket]')).toHaveLength(2)
    expect(wrapper.find('.lv-total').text()).toContain('6')

    const plot = wrapper.find('.lv-plot')
    await plot.trigger('keydown', { key: 'Home' })
    const live = wrapper.find('[aria-live]')
    expect(live.text()).toContain(': 4')
    expect(live.text()).toContain('error 1')
    await plot.trigger('keydown', { key: 'ArrowRight' })
    expect(live.text()).toContain(': 0')
  })

  it('clamps the tooltip inside the plot and lets it wrap on narrow screens', () => {
    const source = readFileSync(
      join(process.cwd(), 'app/components/observability/LogVolumeChart.vue'),
      'utf8'
    )
    expect(source).toMatch(
      /@media \(max-width: 520px\) \{[\s\S]*?\.lv-tip,\s*\.lv-tip\.flip \{[\s\S]*?min-width: 0;[\s\S]*?max-width: 100%;[\s\S]*?white-space: normal;/
    )
    expect(source).toMatch(/\.lv-tip\.flip \{\s*left: auto;\s*right: 0;/)
    expect(source).toContain("'--lv-tip-x': `${activeCenter}%`")
    expect(source).toContain('left: var(--lv-tip-x);')
    expect(source).not.toContain(':style="{ left: `${activeCenter}%` }"')
  })

  it('separates loading, unavailable, empty and refreshing', async () => {
    const wrapper = mount(LogVolumeChart, {
      props: { buckets: [], window: null, pending: true },
    })
    expect(wrapper.find('[role="status"]').exists()).toBe(true)
    await wrapper.setProps({ pending: false })
    expect(wrapper.text()).toContain('Log volume is unavailable.')
    await wrapper.setProps({ window })
    expect(wrapper.text()).toContain('No events in the selected window')
    await wrapper.setProps({ pending: true })
    expect(wrapper.find('.lv-body').attributes('aria-busy')).toBe('true')
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
  })
})
