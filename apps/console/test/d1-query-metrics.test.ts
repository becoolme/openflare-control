import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, ref, watchEffect } from 'vue'
import D1QueryMetrics from '~/components/D1QueryMetrics.vue'
import MetricChart from '~/components/MetricChart.vue'
import { useI18n } from '~/composables/useI18n'

enableAutoUnmount(afterEach)
afterEach(() => useI18n().setLocale('en'))

const global = { components: { MetricChart } }

vi.stubGlobal('ref', ref)
vi.stubGlobal('computed', computed)
vi.stubGlobal('watchEffect', watchEffect)

const api = vi.fn()
vi.stubGlobal('consoleApi', api)

// Enough of the Nuxt composable for the component: run the fetcher, re-run
// when the reactive key changes (period switch), expose reactive state.
vi.stubGlobal('useLazyAsyncData', (key: () => string, fn: () => Promise<unknown>) => {
  const data = ref<unknown>(null)
  const status = ref<'idle' | 'pending' | 'success' | 'error'>('idle')
  const error = ref<Error | null>(null)
  const run = async () => {
    status.value = 'pending'
    try {
      data.value = await fn()
      status.value = 'success'
      error.value = null
    } catch (e) {
      error.value = e as Error
      status.value = 'error'
    }
  }
  watchEffect(() => {
    void key()
    void run()
  })
  return { data, status, error, refresh: run }
})

const slot = (startMs: number, over: Record<string, unknown> = {}) => ({
  startMs,
  sampledAtMs: startMs + 60_000,
  reads: 10,
  writes: 2,
  rowsRead: 40,
  rowsWritten: 3,
  errors: { constraint: 1, syntax: 0, timeout: 0, busy: 0, other: 0 },
  latencyCount: 12,
  meanMs: 4.2,
  p50Ms: 1,
  p99Ms: 50,
  largestBoundMs: 5000,
  ...over,
})

const payload = {
  stepMs: 3_600_000,
  points: [slot(1_000), slot(3_601_000, { reads: 30, writes: 0, rowsRead: 90, rowsWritten: 0 })],
}

const mountIt = (path = '/api/teams/t/d1/databases/db1/stats') =>
  mount(D1QueryMetrics, { props: { path }, global })

describe('D1QueryMetrics', () => {
  it('fetches the 24h query history by default and renders totals', async () => {
    api.mockResolvedValue(payload)
    const w = mountIt()
    await flushPromises()
    expect(api).toHaveBeenCalledWith(expect.stringContaining('queryHistory=24h'))
    expect(api).toHaveBeenCalledWith(expect.stringContaining('/d1/databases/db1/stats?'))
    const sum = w.get('.dq-sum')
    expect(sum.text()).toContain('40 reads') // 10 + 30
    expect(sum.text()).toContain('2 writes')
    expect(sum.text()).toContain('130 rows read') // 40 + 90
    expect(sum.text()).toContain('3 rows written')
    expect(sum.text()).toContain('2 errors') // one per slot
    expect(sum.text()).toContain('2 constraint')
  })

  it('localizes the error-class breakdown', async () => {
    useI18n().setLocale('zh-CN')
    api.mockResolvedValue(payload)
    const w = mountIt()
    await flushPromises()
    expect(w.get('.dq-sum').text()).toContain('2 \u7ea6\u675f')
  })

  it('renders the three charts only when slots were sampled', async () => {
    api.mockResolvedValue(payload)
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-chart="queries"]').exists()).toBe(true)
    expect(w.find('[data-chart="rows"]').exists()).toBe(true)
    expect(w.find('[data-chart="latency"]').exists()).toBe(true)
  })

  it('unsampled slots contribute nothing and can yield the empty state', async () => {
    api.mockResolvedValue({
      stepMs: 3_600_000,
      points: [{ ...slot(1_000), sampledAtMs: null, reads: null }],
    })
    const w = mountIt()
    await flushPromises()
    expect(w.text()).toContain('No query counters in this period')
    expect(w.find('[data-chart="queries"]').exists()).toBe(false)
  })

  it('renders the error state instead of charts', async () => {
    api.mockRejectedValue(new Error('boom'))
    const w = mountIt()
    await flushPromises()
    expect(w.find('[role="alert"]').text()).toContain('boom')
    expect(w.find('[data-chart="queries"]').exists()).toBe(false)
  })

  it('refetches with the new period when the dropdown changes', async () => {
    api.mockResolvedValue(payload)
    const w = mountIt()
    await flushPromises()
    api.mockClear()
    const select = w.get('select')
    await select.setValue('7d')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(expect.stringContaining('queryHistory=7d'))
  })

  it('passes nulls through to the chart so gaps break the line', async () => {
    api.mockResolvedValue({
      stepMs: 3_600_000,
      points: [slot(1_000), slot(3_601_000, { sampledAtMs: null, reads: null, p50Ms: null })],
    })
    const w = mountIt()
    await flushPromises()
    const charts = w.findAllComponents(MetricChart)
    const queries = charts.find((c) => c.props('title') === 'Queries per interval')!
    const series = queries.props('series') as {
      label: string
      points: { t: number; v: number | null }[]
    }[]
    const reads = series.find((s) => s.label === 'reads')!
    expect(reads.points[1]!.v).toBeNull()
    expect(reads.points[0]!.v).toBe(10)
  })
})
