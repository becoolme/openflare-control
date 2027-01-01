import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import Num from '../app/components/ui/Num.vue'
import { useI18n } from '../app/composables/useI18n'
import {
  durationParts,
  exactBytes,
  exactCount,
  exactDuration,
  formatBytes,
  formatBytesOf,
  formatCount,
  formatDate,
  formatDuration,
  formatNumber,
  formatSampleInterval,
} from '../app/utils/format'

describe('formatCount', () => {
  it('keeps small counts exact with grouping', () => {
    expect(formatCount(0)).toBe('0')
    expect(formatCount(85)).toBe('85')
    expect(formatCount(1003)).toBe('1,003')
    expect(formatCount(9999)).toBe('9,999')
  })

  it('compacts large counts to three significant digits', () => {
    expect(formatCount(10_000)).toBe('10K')
    expect(formatCount(12_345)).toBe('12.3K')
    expect(formatCount(999_999)).toBe('1M')
    expect(formatCount(1_389_730)).toBe('1.39M')
    expect(formatCount(2_500_000_000)).toBe('2.5B')
  })

  it('accepts bigint-backed strings and bigints', () => {
    expect(formatCount('1389730')).toBe('1.39M')
    expect(formatCount(1_389_730n)).toBe('1.39M')
  })

  it('renders missing or invalid values as a dash', () => {
    expect(formatCount(null)).toBe('—')
    expect(formatCount(undefined)).toBe('—')
    expect(formatCount('')).toBe('—')
    expect(formatCount('nope')).toBe('—')
    expect(formatCount(Number.NaN)).toBe('—')
  })
})

describe('exactCount', () => {
  it('groups the full value, preserving bigint precision', () => {
    expect(exactCount(1_389_730)).toBe('1,389,730')
    expect(exactCount('9007199254740993')).toBe('9,007,199,254,740,993')
    expect(exactCount(null)).toBe('—')
  })
})

describe('formatDuration', () => {
  it('keeps sub-second values in ms', () => {
    expect(formatDuration(0)).toBe('0 ms')
    expect(formatDuration(3)).toBe('3 ms')
    expect(formatDuration(12.34)).toBe('12.3 ms')
    expect(formatDuration(999)).toBe('999 ms')
  })

  it('scales to s, min, h and d', () => {
    expect(formatDuration(1_000)).toBe('1.0 s')
    expect(formatDuration(45_500)).toBe('45.5 s')
    expect(formatDuration(1_389_730)).toBe('23.2 min')
    expect(formatDuration(5_400_000)).toBe('1.5 h')
    expect(formatDuration(3 * 86_400_000)).toBe('3.0 d')
  })

  it('promotes instead of printing a rounded-up boundary', () => {
    expect(formatDuration(59_990)).toBe('1.0 min')
    expect(formatDuration(3_599_000)).toBe('1.0 h')
  })

  it('renders missing values as a dash', () => {
    expect(durationParts(5 * 60_000)).toEqual({ value: '5.0', unit: 'min' })
    expect(durationParts(3 * 86_400_000)).toEqual({ value: '3.0', unit: 'd' })
    expect(formatDuration(null)).toBe('—')
    expect(exactDuration(undefined)).toBe('—')
  })

  it('keeps the exact ms for tooltips', () => {
    expect(exactDuration(1_389_730)).toBe('1,389,730 ms')
    expect(exactDuration('42')).toBe('42 ms')
  })
})

describe('formatSampleInterval', () => {
  it('shows whole minutes as m and everything else in whole seconds', () => {
    expect(formatSampleInterval(30_000)).toBe('30s')
    expect(formatSampleInterval(45_000)).toBe('45s')
    expect(formatSampleInterval(60_000)).toBe('1m')
    expect(formatSampleInterval(120_000)).toBe('2m')
    expect(formatSampleInterval(90_500)).toBe('91s')
  })
})

describe('formatBytesOf', () => {
  it('shares the unit when both sides have it and names both otherwise', () => {
    const GiB = 1024 ** 3
    expect(formatBytesOf(5.3 * GiB, 7.6 * GiB)).toBe('5.3 / 7.6 GiB')
    expect(formatBytesOf(200 * 1024 ** 2, 9.8 * GiB)).toBe('200.0 MiB / 9.8 GiB')
    expect(formatBytesOf(0, 9.8 * GiB)).toBe('0 B / 9.8 GiB')
  })
})

describe('formatBytes', () => {
  it('scales by 1024 with one decimal', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(38)).toBe('38 B')
    expect(formatBytes(1023)).toBe('1,023 B')
    expect(formatBytes(2048)).toBe('2.0 KiB')
    expect(formatBytes(1536)).toBe('1.5 KiB')
    expect(formatBytes(2 * 1024 ** 2)).toBe('2.0 MiB')
    expect(formatBytes(5e9)).toBe('4.7 GiB')
    expect(formatBytes(3 * 1024 ** 4)).toBe('3.0 TiB')
  })

  it('promotes instead of printing 1024.0 of a unit', () => {
    expect(formatBytes(1024 ** 2 - 1)).toBe('1.0 MiB')
  })

  it('keeps the exact byte count for tooltips', () => {
    expect(exactBytes(2048)).toBe('2,048 bytes')
    expect(exactBytes(1)).toBe('1 byte')
    expect(exactBytes(null)).toBe('—')
    expect(formatBytes(undefined)).toBe('—')
  })
})

describe('UiNum', () => {
  afterEach(() => useI18n().setLocale('en'))

  it('uses the active locale for compact and exact unit labels', () => {
    useI18n().setLocale('zh-CN')
    const duration = mount(Num, { props: { value: 600_000, kind: 'duration' } })
    expect(duration.text()).toBe('10.0\u5206\u949f')
    expect(duration.attributes('title')).toBe('600,000\u6beb\u79d2')
    const bytes = mount(Num, { props: { value: 512, kind: 'bytes' } })
    expect(bytes.text()).toBe('512 B')
    const kib = mount(Num, { props: { value: 2048, kind: 'bytes' } })
    expect(kib.text()).toBe('2.0 KiB')
    expect(kib.attributes('title')).toBe('2,048\u5b57\u8282')
  })

  it('shows the compact value with the exact one as a tooltip', () => {
    const w = mount(Num, { props: { value: 1_389_730, kind: 'duration' } })
    expect(w.text()).toBe('23.2 min')
    expect(w.attributes('title')).toBe('1,389,730 ms')
  })

  it('defaults to counts and bytes keep their unit', () => {
    expect(mount(Num, { props: { value: '1389730' } }).text()).toBe('1.39M')
    const bytes = mount(Num, { props: { value: 2048, kind: 'bytes' } })
    expect(bytes.text()).toBe('2.0 KiB')
    expect(bytes.attributes('title')).toBe('2,048 bytes')
  })

  it('omits the tooltip when the compact value is already exact', () => {
    expect(mount(Num, { props: { value: 85 } }).attributes('title')).toBeUndefined()
    expect(mount(Num, { props: { value: null } }).text()).toBe('—')
  })
})

describe('active-locale formatting', () => {
  it('formats dates, numbers, bytes and durations in the selected locale', () => {
    useI18n().setLocale('zh-CN')
    try {
      const when = new Date(2026, 0, 15, 8, 5, 30)
      const zhDate = formatDate(when)
      expect(zhDate).toBe(
        new Intl.DateTimeFormat('zh-CN', {
          year: 'numeric',
          month: 'numeric',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          second: '2-digit',
        }).format(when)
      )
      // zh-CN orders the date year-first and uses a 24-hour clock; a formatter
      // pinned to en would render the month first with AM/PM.
      expect(zhDate).not.toBe(
        new Intl.DateTimeFormat('en', {
          year: 'numeric',
          month: 'numeric',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          second: '2-digit',
        }).format(when)
      )
      expect(formatNumber(1234.5)).toBe(new Intl.NumberFormat('zh-CN').format(1234.5))
      expect(formatCount(12_345)).toBe(
        new Intl.NumberFormat('zh-CN', {
          notation: 'compact',
          maximumSignificantDigits: 3,
        }).format(12_345)
      )
      // Duration units localize: minutes use the Chinese unit (\u5206\u949f), not min.
      expect(formatDuration(1_389_730)).toContain('\u5206\u949f')
      expect(formatDuration(1_389_730)).not.toContain('min')
      expect(formatBytes(2048)).toContain('KiB')
    } finally {
      useI18n().setLocale('en')
    }
  })

  it('returns to the en compact forms when the locale switches back', () => {
    useI18n().setLocale('zh-CN')
    formatDuration(1_389_730)
    useI18n().setLocale('en')
    expect(formatDuration(1_389_730)).toBe('23.2 min')
    expect(formatCount(12_345)).toBe('12.3K')
  })
})
