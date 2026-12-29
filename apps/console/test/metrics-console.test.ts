import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import MetricAlertBanner from '~/components/MetricAlertBanner.vue'
import MetricChart from '~/components/MetricChart.vue'
import MetricRangePicker from '~/components/MetricRangePicker.vue'
import NavIcon from '~/components/ui/NavIcon.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import HostsPage from '~/pages/hosts.vue'
import ContainerMetricsPage from '~/pages/apps/[name]/metrics.vue'
import { NAV_FOOTER, NAV_GROUPS, NAV_SETTINGS } from '~/utils/nav'
import { METRIC_RANGES } from '~/utils/metricRanges'
import { NAV_ICONS } from '~/utils/icons'
import { translate, useI18n } from '~/composables/useI18n'
import { alertValue, sinceLabel } from '~/utils/metricAlerts'

enableAutoUnmount(afterEach)

// The page tests read what the real chart draws.
const global = {
  components: { MetricChart, MetricRangePicker, UiErrorState, UiErrorInline },
}

vi.stubGlobal('computed', computed)
vi.stubGlobal('ref', ref)
vi.stubGlobal('watch', watch)
vi.stubGlobal('onMounted', onMounted)
vi.stubGlobal('onBeforeUnmount', onBeforeUnmount)
vi.stubGlobal('definePageMeta', () => undefined)

const metricAlerts = vi.fn()
const hostMetrics = vi.fn()
const containerMetrics = vi.fn()
vi.stubGlobal('metricAlerts', metricAlerts)
vi.stubGlobal('hostMetrics', hostMetrics)
vi.stubGlobal('containerMetrics', containerMetrics)
vi.stubGlobal('useRoute', () => ({ params: { name: 'api' }, query: { team: 'team-1' } }))
const activeCell = ref<string | null>('cell-1')
vi.stubGlobal('useCellSelection', () => ({ activeCell }))
// The container's team as the shared container state resolved it.
const teamId = ref('team-1')
vi.stubGlobal('useStandaloneContainer', () => ({ teamId }))

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0)
const HOUR = 3_600_000
const DAY = 24 * HOUR

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  metricAlerts.mockReset()
  hostMetrics.mockReset()
  containerMetrics.mockReset()
  activeCell.value = 'cell-1'
  teamId.value = 'team-1'
  useI18n().setLocale('en')
})
afterEach(() => {
  useI18n().setLocale('en')
  vi.useRealTimers()
})

const alert = (rule: string, subject: string, startedAt = NOW) => ({
  rule,
  subject,
  teamId: null,
  state: 'firing' as const,
  startedAt,
  detail: {},
})

describe('MetricAlertBanner', () => {
  it('shows the firing count and the first summary, expanding to the list on click', async () => {
    metricAlerts.mockResolvedValue({
      alerts: [
        alert('disk_full', 'node-a'),
        alert('disk_critical', 'node-a'),
        alert('cell_silent', 'cell-9'),
      ],
    })
    const w = mount(MetricAlertBanner)
    await flushPromises()
    expect(metricAlerts).toHaveBeenCalledWith('firing')
    const bar = w.get('[data-alert-banner]')
    expect(bar.text()).toContain('3')
    expect(bar.text()).toContain('Disk almost full')
    expect(bar.text()).not.toContain('disk_full')
    expect(bar.text()).toContain('node-a')
    expect(w.find('[data-alert-list]').exists()).toBe(false)
    await w.get('[data-alert-toggle]').trigger('click')
    const items = w.findAll('[data-alert-item]')
    expect(items).toHaveLength(3)
    expect(items[1]!.text()).toContain('Disk critically full')
    expect(items[2]!.text()).toContain('cell-9')
    expect(items[2]!.text()).toContain('Cell stopped reporting')
    expect(w.get('a[href="/alerts"]').text()).toBe('View alerts')
  })

  it('localizes built-in rule labels, silence values and relative times', async () => {
    useI18n().setLocale('zh-CN')
    metricAlerts.mockResolvedValue({
      alerts: [
        {
          ...alert('cell_silent', 'cell-9', NOW - 5 * 60_000),
          detail: { silentMs: 5 * 60_000 },
        },
      ],
    })
    const w = mount(MetricAlertBanner)
    await flushPromises()
    await w.get('[data-alert-toggle]').trigger('click')
    const text = w.get('[data-alert-item]').text()
    expect(text).toContain('\u5355\u5143\u505c\u6b62\u4e0a\u62a5')
    expect(text).toContain('\u5df2\u9759\u9ed8 5.0 \u5206\u949f')
    expect(text).toContain('\u81ea 5 \u5206\u949f\u524d')
    expect(text).not.toContain('Cell stopped reporting')
    expect(text).not.toContain('silent 5 min')
  })

  it('keeps the English duration precision of the alerts page helpers', () => {
    const silentAlert = {
      ...alert('cell_silent', 'cell-9'),
      detail: { silentMs: 5.5 * 60_000 },
    }
    expect(alertValue(silentAlert)).toBe('silent 5.5 min')
    expect(sinceLabel(NOW - 5.5 * 60_000, NOW)).toBe('5 min ago')
  })

  it('names user rules instead of showing their raw id', async () => {
    metricAlerts.mockResolvedValue({
      alerts: [
        {
          ...alert('user:ar_123', 'container_id=web'),
          detail: { ruleName: 'Web memory', value: 0.97, threshold: 0.9, denominatorMetric: 'm' },
        },
      ],
    })
    const w = mount(MetricAlertBanner)
    await flushPromises()
    expect(w.get('[data-alert-banner]').text()).toContain('Web memory · container_id=web')
    expect(w.text()).not.toContain('ar_123')
    await w.get('[data-alert-toggle]').trigger('click')
    expect(w.get('[data-alert-item]').text()).toContain('97% / 90%')
  })

  it('renders nothing without firing alerts', async () => {
    metricAlerts.mockResolvedValue({ alerts: [] })
    const w = mount(MetricAlertBanner)
    await flushPromises()
    expect(w.find('[data-alert-banner]').exists()).toBe(false)
  })

  it('stays silent on errors and keeps polling every 60s', async () => {
    metricAlerts.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }))
    const w = mount(MetricAlertBanner)
    await flushPromises()
    expect(w.find('[data-alert-banner]').exists()).toBe(false)
    expect(w.text()).toBe('')
    expect(metricAlerts).toHaveBeenCalledTimes(1)
    metricAlerts.mockResolvedValue({ alerts: [alert('mem_high', 'node-b')] })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(metricAlerts).toHaveBeenCalledTimes(2)
    expect(w.get('[data-alert-banner]').text()).toContain('mem_high')
  })

  it('keeps firing alerts with a stale note when a poll fails, and clears only on success', async () => {
    metricAlerts.mockResolvedValue({ alerts: [alert('mem_high', 'node-b')] })
    const w = mount(MetricAlertBanner)
    await flushPromises()
    expect(w.get('[data-alert-banner]').text()).toContain('mem_high')
    expect(w.find('[data-alert-stale]').exists()).toBe(false)

    metricAlerts.mockRejectedValueOnce(new Error('transient 5xx'))
    await vi.advanceTimersByTimeAsync(60_000)
    await flushPromises()
    const banner = w.get('[data-alert-banner]')
    expect(banner.text()).toContain('mem_high')
    expect(w.get('[data-alert-stale]').text()).toContain('updates unavailable')

    metricAlerts.mockResolvedValueOnce({ alerts: [] })
    await vi.advanceTimersByTimeAsync(60_000)
    await flushPromises()
    expect(w.find('[data-alert-banner]').exists()).toBe(false)
  })

  it('pauses polling while hidden and refreshes on return', async () => {
    const mockHidden = (hidden: boolean) =>
      Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
    metricAlerts.mockResolvedValue({ alerts: [] })
    const w = mount(MetricAlertBanner)
    await flushPromises()
    expect(metricAlerts).toHaveBeenCalledTimes(1)

    mockHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(180_000)
    expect(metricAlerts).toHaveBeenCalledTimes(1)

    mockHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(metricAlerts).toHaveBeenCalledTimes(2)
    w.unmount()
    mockHidden(false)
  })

  it('stops polling when unmounted', async () => {
    metricAlerts.mockResolvedValue({ alerts: [] })
    const w = mount(MetricAlertBanner)
    await flushPromises()
    w.unmount()
    await vi.advanceTimersByTimeAsync(180_000)
    expect(metricAlerts).toHaveBeenCalledTimes(1)
  })
})

describe('MetricChart', () => {
  const path = (w: ReturnType<typeof mount>) => w.get('path[data-series]').attributes('d') ?? ''
  it('breaks the line at null points instead of drawing zeros', () => {
    const points = [1, 1, null, 2, 2].map((v, i) => ({ t: i * 1000, v }))
    const w = mount(MetricChart, { props: { title: 'CPU', series: [{ label: 'a', points }] } })
    expect(path(w).match(/M/g)).toHaveLength(2)
    expect(path(w)).not.toContain('NaN')
  })

  it('draws an isolated point as a dot and says so when nothing was sampled', () => {
    const lone = [null, 5, null].map((v, i) => ({ t: i * 1000, v }))
    const w = mount(MetricChart, {
      props: { title: 'CPU', series: [{ label: 'a', points: lone }] },
    })
    // A <circle> inside the stretched SVG turns into an ellipse; single-point
    // dots are positioned HTML elements instead.
    expect(w.find('svg [data-dot]').exists()).toBe(false)
    const dots = w.findAll('[data-dot]')
    expect(dots).toHaveLength(1)
    expect(dots[0]!.element.tagName).toBe('I')
    const empty = mount(MetricChart, {
      props: { title: 'CPU', series: [{ label: 'a', points: [{ t: 0, v: null }] }] },
    })
    expect(empty.text()).toContain('No samples')
  })

  it('centers a single-bucket dot and derives inspection ids deterministically', () => {
    const series = [{ label: 'a', points: [{ t: 0, v: 5 }] }]
    const first = mount(MetricChart, { props: { title: 'CPU', series } })
    const second = mount(MetricChart, { props: { title: 'CPU', series } })
    const dot = first.get('[data-dot]')
    expect((dot.element as HTMLElement).style.left).toBe('50%')
    expect((dot.element as HTMLElement).style.top).toBe('5%')
    // Fixed ids keep SSR and client hydration markup identical.
    expect(first.get('[data-plot]').attributes('aria-describedby')).toBe(
      second.get('[data-plot]').attributes('aria-describedby')
    )
  })

  it('draws a dashed reference series', () => {
    const points = [1, 2].map((v, i) => ({ t: i * 1000, v }))
    const w = mount(MetricChart, {
      props: {
        title: 'Memory',
        series: [
          { label: 'used', points },
          { label: 'max', points, dashed: true },
        ],
      },
    })
    expect(w.findAll('path[data-series]')).toHaveLength(2)
    expect(w.findAll('path[data-series][stroke-dasharray]')).toHaveLength(1)
  })

  it('starts the time axis at the first sample instead of the empty range start', () => {
    // 10 buckets, only the last 3 sampled: the line spans the full width.
    const points = Array.from({ length: 10 }, (_, i) => ({ t: i * 60_000, v: i < 7 ? null : 0.5 }))
    const w = mount(MetricChart, { props: { title: 'CPU', series: [{ label: 'a', points }] } })
    const xs = [...path(w).matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => Number(m[1]))
    expect(Math.min(...xs)).toBeLessThan(10)
    expect(Math.max(...xs)).toBeGreaterThan(590)
    expect(w.get('[data-since]').text()).toMatch(/^since /)
  })

  it('clamps the tooltip inside the plot and lets it wrap on narrow screens', () => {
    const source = readFileSync(join(process.cwd(), 'app/components/MetricChart.vue'), 'utf8')
    expect(source).toMatch(
      /@media \(max-width: 520px\) \{[\s\S]*?\.mc-tip,\s*\.mc-tip\.flip \{[\s\S]*?min-width: 0;[\s\S]*?max-width: 100%;[\s\S]*?white-space: normal;/
    )
    expect(source).toMatch(/\.mc-tip\.flip \{\s*left: auto;\s*right: 0;/)
    expect(source).toContain("'--mc-tip-x': `${hover.pct}%`")
    expect(source).toContain('left: var(--mc-tip-x);')
    expect(source).not.toContain(':style="{ left: `${hover.pct}%` }"')
  })

  it('shows a crosshair and every series value at the hovered bucket', async () => {
    const points = [0.1, 0.2, 0.3].map((v, i) => ({ t: i * 60_000, v }))
    const w = mount(MetricChart, {
      props: {
        title: 'CPU',
        series: [
          { label: 'cell-1', points },
          { label: 'plane', points: points.map((p) => ({ ...p, v: p.t ? null : 0.9 })) },
        ],
        format: (v: number) => `${Math.round(v * 100)}%`,
      },
    })
    const plot = w.get('[data-plot]')
    plot.element.getBoundingClientRect = () => ({ left: 0, width: 600 }) as DOMRect
    expect(w.find('[data-tooltip]').exists()).toBe(false)
    await plot.trigger('pointermove', { clientX: 300 })
    expect(w.find('[data-crosshair]').exists()).toBe(true)
    const tip = w.get('[data-tooltip]').text()
    expect(tip).toContain('cell-1')
    expect(tip).toContain('20%')
    expect(tip).toContain('—')
    await plot.trigger('pointerleave')
    expect(w.find('[data-tooltip]').exists()).toBe(false)
  })

  it('localizes chart copy and formats dates and numbers in the active locale', async () => {
    useI18n().setLocale('zh-CN')
    try {
      const points = [
        { t: 0, v: 1 },
        { t: 60_000, v: null },
        { t: 2 * DAY, v: 2 },
      ]
      const w = mount(MetricChart, {
        props: { title: 'CPU', series: [{ label: 'a', points }] },
      })
      const plot = w.get('[data-plot]')
      expect(plot.attributes('aria-label')).toBe(
        translate('zh-CN', 'chart.plotAria', { title: 'CPU' })
      )
      const [instructionsId, valuesId] = plot.attributes('aria-describedby')!.split(/\s+/)
      expect(w.get(`#${instructionsId}`).text()).toBe(
        translate('zh-CN', 'chart.keyboardInstructions')
      )
      expect(w.get(`#${instructionsId}`).text()).not.toContain('arrow keys')
      plot.element.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true })
      )
      await nextTick()
      plot.element.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
      )
      await nextTick()
      expect(w.get(`#${valuesId}`).text()).toContain(translate('zh-CN', 'chart.noSample'))
      // The window spans two days, so bucket times carry month and day. zh-CN
      // orders and spells them differently from en, which catches a formatter
      // that ignores the active locale.
      const spanOpts: Intl.DateTimeFormatOptions = {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }
      const zhTime = new Intl.DateTimeFormat('zh-CN', spanOpts).format(60_000)
      expect(zhTime).not.toBe(new Intl.DateTimeFormat('en', spanOpts).format(60_000))
      expect(w.get(`#${valuesId}`).text()).toContain(zhTime)
      expect(w.get('[data-timezone]').text().length).toBeGreaterThan(0)
    } finally {
      useI18n().setLocale('en')
    }
  })
})

const pts = (vals: (number | null)[]) => vals.map((v, i) => ({ t: NOW - 60_000 * (3 - i), v }))

describe('hosts page', () => {
  it('re-requests with the matching from and step when the range changes', async () => {
    hostMetrics.mockResolvedValue({
      nodes: ['cell-1', 'plane'],
      series: [
        { metric: 'cpu_usage_ratio', labels: { node: 'cell-1' }, points: pts([0.1, null, 0.3]) },
        { metric: 'mem_used_ratio', labels: { node: 'cell-1' }, points: pts([0.5, 0.5, 0.5]) },
        {
          metric: 'disk_used_ratio',
          labels: { node: 'cell-1', mount: '/' },
          points: pts([0.2, 0.2, 0.2]),
        },
        {
          metric: 'disk_used_ratio',
          labels: { node: 'cell-1', mount: '/data' },
          points: pts([0.4, 0.4, 0.4]),
        },
      ],
    })
    const w = mount(HostsPage, { global })
    await flushPromises()
    expect(hostMetrics).toHaveBeenCalledTimes(1)
    expect(hostMetrics.mock.calls[0]![0]).toMatchObject({ from: NOW - DAY, to: NOW, step: 300_000 })
    expect(w.findAll('[data-chart]')).toHaveLength(3)

    for (const range of METRIC_RANGES) {
      await w.get(`[data-range="${range.key}"]`).trigger('click')
      await flushPromises()
      expect(hostMetrics.mock.calls.at(-1)![0]).toMatchObject({
        from: NOW - range.ms,
        to: NOW,
        step: range.stepMs,
      })
    }
    expect(METRIC_RANGES.map((r) => r.key)).toEqual(['1h', '24h', '7d', '30d'])
    expect(METRIC_RANGES.map((r) => r.ms)).toEqual([HOUR, DAY, 7 * DAY, 30 * DAY])
  })

  it('passes the chosen node and draws one line per mount', async () => {
    hostMetrics.mockResolvedValue({
      nodes: ['cell-1', 'plane'],
      series: [
        {
          metric: 'disk_used_ratio',
          labels: { node: 'cell-1', mount: '/' },
          points: pts([0.2, 0.2, 0.2]),
        },
        {
          metric: 'disk_used_ratio',
          labels: { node: 'cell-1', mount: '/data' },
          points: pts([0.4, 0.4, 0.4]),
        },
      ],
    })
    const w = mount(HostsPage, { global })
    await flushPromises()
    const disk = w.get('[data-chart="disk"]')
    expect(disk.findAll('path[data-series]')).toHaveLength(2)
    await w.get('select[aria-label="Host"]').setValue('plane')
    await flushPromises()
    expect(hostMetrics.mock.calls.at(-1)![0]).toMatchObject({ node: 'plane' })
  })

  describe('machine capacity', () => {
    const GiB = 1024 ** 3
    const series = (
      metric: string,
      vals: (number | null)[],
      labels: Record<string, string> = {}
    ) => ({ metric, labels: { cell: 'c1', node: 'cell-1', ...labels }, points: pts(vals) })
    const mountHosts = async (list: ReturnType<typeof series>[], nodes = ['cell-1']) => {
      hostMetrics.mockResolvedValue({ nodes, series: list })
      const w = mount(HostsPage, { global })
      await flushPromises()
      return w
    }
    const legend = (w: Awaited<ReturnType<typeof mountHosts>>, chart: string) =>
      w.findAll(`[data-chart="${chart}"] .mc-legend li`).map((li) => li.text())

    it('names the cores, memory and each disk behind the percentages', async () => {
      const w = await mountHosts([
        series('cpu_usage_ratio', [0.1, 0.2, 0.35]),
        series('cpu_count', [4, 4, 4]),
        series('mem_used_ratio', [0.5, 0.5, 0.7]),
        series('mem_total_bytes', [7.6 * GiB, 7.6 * GiB, 7.6 * GiB]),
        series('disk_used_ratio', [0.5, 0.5, 0.5], { mount: '/' }),
        series('disk_used_ratio', [0.01, 0.01, 0.01], { mount: '/data' }),
        // Listed in the other order: a disk takes its own mount's size.
        series('disk_total_bytes', [10 * GiB, 10 * GiB, 10 * GiB], { mount: '/data' }),
        series('disk_total_bytes', [75 * GiB, 75 * GiB, 75 * GiB], { mount: '/' }),
      ])
      expect(legend(w, 'cpu')).toEqual(['CPU 35.0% · 4 cores'])
      expect(legend(w, 'memory')).toEqual(['Memory 70.0% · 5.3 / 7.6 GiB'])
      expect(legend(w, 'disk')).toEqual([
        '/ 50.0% · 37.5 / 75.0 GiB',
        '/data 1.0% · 102.4 MiB / 10.0 GiB',
      ])
    })

    it('shows the size sampled with each point, and the percentage alone without one', async () => {
      const w = await mountHosts([
        series('cpu_usage_ratio', [0.1, 0.2, 0.35]),
        series('cpu_count', [null, 1, 2]),
      ])
      const plot = w.get('[data-chart="cpu"] [data-plot]')
      const at = async (key: string) => {
        await plot.trigger('keydown', { key })
        return [
          w.get('[data-chart="cpu"] [data-tooltip] .mc-tip-r .mono').text(),
          w.get('[data-chart="cpu"] [aria-live]').text().split(' — ')[1],
        ]
      }
      expect(await at('End')).toEqual(['35.0% · 2 cores', 'CPU: 35.0% · 2 cores'])
      expect(await at('ArrowLeft')).toEqual(['20.0% · 1 core', 'CPU: 20.0% · 1 core'])
      expect(await at('Home')).toEqual(['10.0%', 'CPU: 10.0%'])
    })

    it('keeps the bare percentage for hosts and samples without a usable total', async () => {
      const w = await mountHosts([
        series('cpu_usage_ratio', [0.1, 0.2, 0.35]),
        series('mem_used_ratio', [0.5, 0.5, 0.7]),
        series('mem_total_bytes', [0, 0, 0]),
        series('disk_used_ratio', [0.5, 0.5, 0.5], { mount: '/' }),
        // Another cell's disk under the same node name is not this one's size.
        series('disk_total_bytes', [GiB, GiB, GiB], { mount: '/', cell: 'c2' }),
      ])
      expect(legend(w, 'cpu')).toEqual(['CPU 35.0%'])
      expect(legend(w, 'memory')).toEqual(['Memory 70.0%'])
      expect(legend(w, 'disk')).toEqual(['/ 50.0%'])
      expect(w.text()).not.toContain('NaN')
    })

    it('uses the size of the host that is picked', async () => {
      const w = await mountHosts(
        [
          series('cpu_usage_ratio', [0.1, 0.1, 0.1]),
          series('cpu_count', [4, 4, 4]),
          series('cpu_usage_ratio', [0.2, 0.2, 0.2], { cell: 'c2', node: 'cell-2' }),
          series('cpu_count', [16, 16, 16], { cell: 'c2', node: 'cell-2' }),
        ],
        ['cell-1', 'cell-2']
      )
      expect(legend(w, 'cpu')).toEqual(['CPU 10.0% · 4 cores'])
      await w.get('select[aria-label="Host"]').setValue('cell-2')
      await flushPromises()
      expect(legend(w, 'cpu')).toEqual(['CPU 20.0% · 16 cores'])
    })
  })

  it('shows the plane error instead of charts when the request fails', async () => {
    hostMetrics.mockRejectedValue(new Error('boom'))
    const w = mount(HostsPage, { global })
    await flushPromises()
    expect(w.get('[role="alert"]').text()).toContain('boom')
  })
})

describe('container metrics page', () => {
  const response = (instances: string[]) => ({
    instances,
    series: [
      { metric: 'cpu_cores', labels: {}, points: pts([0.1, 0.2, null]) },
      { metric: 'memory_bytes', labels: {}, points: pts([100, 200, 300]) },
      { metric: 'memory_max_bytes', labels: {}, points: pts([1000, 1000, 1000]) },
      { metric: 'net_rx_bytes', labels: {}, points: pts([1, 2, 3]) },
      { metric: 'net_tx_bytes', labels: {}, points: pts([1, 2, 3]) },
      { metric: 'blk_read_bytes', labels: {}, points: pts([1, 2, 3]) },
      { metric: 'blk_write_bytes', labels: {}, points: pts([1, 2, 3]) },
    ],
  })

  it('requests the container for the cell and team, and sends instance once picked', async () => {
    containerMetrics.mockResolvedValue(response(['i-1', 'i-2']))
    const w = mount(ContainerMetricsPage, { global })
    await flushPromises()
    expect(containerMetrics).toHaveBeenCalledTimes(1)
    const [cell, team, name, params] = containerMetrics.mock.calls[0]!
    expect([cell, team, name]).toEqual(['cell-1', 'team-1', 'api'])
    expect(params).toMatchObject({ from: NOW - DAY, to: NOW, step: 300_000 })
    expect(params).not.toHaveProperty('instance')
    expect(w.findAll('[data-chart]')).toHaveLength(4)
    expect(w.findAll('[data-chart="memory"] path[data-series]')).toHaveLength(2)

    const select = w.get('select[aria-label="Instance"]')
    expect(select.findAll('option').map((o) => o.text())).toEqual(['All', 'i-1', 'i-2'])
    await select.setValue('i-2')
    await flushPromises()
    expect(containerMetrics.mock.calls.at(-1)![3]).toMatchObject({ instance: 'i-2' })
  })

  it('re-requests on range change with the instance kept', async () => {
    containerMetrics.mockResolvedValue(response(['i-1']))
    const w = mount(ContainerMetricsPage, { global })
    await flushPromises()
    await w.get('select[aria-label="Instance"]').setValue('i-1')
    await flushPromises()
    await w.get('[data-range="1h"]').trigger('click')
    await flushPromises()
    expect(containerMetrics.mock.calls.at(-1)![3]).toMatchObject({
      instance: 'i-1',
      from: NOW - HOUR,
      step: 60_000,
    })
    await nextTick()
  })

  it('says what is missing instead of rendering blank without a cell or team', async () => {
    activeCell.value = null
    const w = mount(ContainerMetricsPage, { global })
    await flushPromises()
    expect(containerMetrics).not.toHaveBeenCalled()
    expect(w.get('[data-empty]').text()).toContain('Select a cell')
    expect(w.findAll('[data-chart]')).toHaveLength(0)

    activeCell.value = 'cell-1'
    teamId.value = ''
    await flushPromises()
    expect(containerMetrics).not.toHaveBeenCalled()
    expect(w.get('[data-empty]').text()).toContain('team')

    containerMetrics.mockResolvedValue(response([]))
    teamId.value = 'team-2'
    await flushPromises()
    expect(containerMetrics.mock.calls[0]!.slice(0, 2)).toEqual(['cell-1', 'team-2'])
    expect(w.find('[data-empty]').exists()).toBe(false)
  })
})

describe('nav', () => {
  it('adds a Hosts entry linking to /hosts', () => {
    const item = [...NAV_GROUPS.flatMap((g) => g.items), ...NAV_FOOTER, ...NAV_SETTINGS].find(
      (i) => i.key === 'Hosts'
    )
    expect(item?.to).toBe('/hosts')
  })

  it('draws the Hosts icon without it living in the generated icon file', () => {
    expect(NAV_ICONS).not.toHaveProperty('Hosts')
    expect(mount(NavIcon, { props: { name: 'Hosts' } }).html()).toContain('<rect')
    expect(mount(NavIcon, { props: { name: 'Cells' } }).html()).toContain('<rect')
  })
})
