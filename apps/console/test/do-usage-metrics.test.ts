import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, ref, watchEffect } from 'vue'
import DoUsageMetrics from '~/components/DoUsageMetrics.vue'
import MetricChart from '~/components/MetricChart.vue'

enableAutoUnmount(afterEach)

vi.stubGlobal('ref', ref)
vi.stubGlobal('computed', computed)
vi.stubGlobal('watchEffect', watchEffect)

const api = vi.fn()
vi.stubGlobal('consoleApi', api)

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

const values = (over: Record<string, number | null> = {}) => ({
  instances: 2,
  storageBytes: 4096,
  doRowsRead: 100,
  doRowsWritten: 20,
  doKvRowsReadEstimated: 50,
  doKvRowsWrittenEstimated: 7,
  doDeleteAllCalls: 1,
  doRequestsHttp: 10,
  doRequestsRpc: 5,
  doRequestsAlarm: 3,
  doRequestsWsUpgrade: 2,
  doWsMessagesIn: 41,
  doActiveSeconds: 80,
  doUsageIncomplete: 0,
  ...over,
})

const slot = (startMs: number, vals: Record<string, number | null> | null = values()) => ({
  startMs,
  sampledAtMs: startMs + 60_000,
  values: vals,
  partial: false,
})

const payload = {
  period: '24h',
  sinceMs: 0,
  untilMs: 86_400_000,
  intervalMs: 3_600_000,
  points: [
    slot(1_000),
    slot(
      3_601_000,
      values({
        doRowsRead: 30,
        doRowsWritten: 0,
        doKvRowsReadEstimated: 0,
        doKvRowsWrittenEstimated: 0,
        doDeleteAllCalls: 0,
        doRequestsHttp: 0,
        doRequestsRpc: 0,
        doRequestsAlarm: 0,
        doRequestsWsUpgrade: 0,
        doWsMessagesIn: 0,
        doActiveSeconds: 0,
        doUsageIncomplete: 1,
      })
    ),
  ],
}

const mountIt = (path = '/api/v1/cells/cell-a/durable-objects/Counter/stats?workerId=w1') =>
  mount(DoUsageMetrics, { props: { path }, global: { components: { MetricChart } } })

describe('DoUsageMetrics', () => {
  it('fetches 24h history and renders usage totals, charts and the cost card', async () => {
    api.mockResolvedValue(payload)
    const w = mountIt()
    await flushPromises()

    expect(api).toHaveBeenCalledWith(expect.stringContaining('history=24h'))
    expect(w.text()).toContain('Durable Object usage')
    expect(w.text()).toContain('180 rows read')
    expect(w.text()).toContain('27 rows written')
    expect(w.text()).toContain('23 billable requests')
    expect(w.text()).toContain('10 GB-s')
    expect(w.find('[data-chart="rows"]').exists()).toBe(true)
    expect(w.find('[data-chart="requests"]').exists()).toBe(true)
    expect(w.find('[data-chart="active-gbs"]').exists()).toBe(true)
    expect(w.text()).toContain('Estimated Cloudflare cost')
    expect(w.text()).toContain('KV rows are estimates')
    expect(w.text()).toContain('$0.15 / 1M requests')
    expect(w.text()).toContain('$12.50 / 1M GB-s')
    expect(w.text()).toContain('$0.001 / 1M rows')
  })

  it('renders the calculated cost breakdown for usage beyond the free tiers', async () => {
    api.mockResolvedValue({
      ...payload,
      points: [
        slot(
          1_000,
          values({
            doRowsRead: 26_000_000_000,
            doRowsWritten: 51_000_000,
            doKvRowsReadEstimated: 0,
            doKvRowsWrittenEstimated: 0,
            doDeleteAllCalls: 0,
            doRequestsHttp: 2_000_000,
            doRequestsRpc: 0,
            doRequestsAlarm: 0,
            doRequestsWsUpgrade: 0,
            doWsMessagesIn: 0,
            doActiveSeconds: 11_200_000,
          })
        ),
      ],
    })
    const w = mountIt()
    await flushPromises()
    expect(w.text()).toContain('$14.65')
    expect(w.text()).toContain('$0.15')
    expect(w.text()).toContain('$12.50')
  })

  it('warns when any usage window reported complete=false', async () => {
    api.mockResolvedValue(payload)
    const w = mountIt()
    await flushPromises()
    expect(w.text()).toContain('complete=false')
    expect(w.text()).toContain('lower bound')
  })

  it('renders an empty state without usage data even when resource samples exist', async () => {
    api.mockResolvedValue({
      ...payload,
      points: [
        slot(
          1_000,
          values({
            doRowsRead: null,
            doRowsWritten: null,
            doKvRowsReadEstimated: null,
            doKvRowsWrittenEstimated: null,
            doDeleteAllCalls: null,
            doRequestsHttp: null,
            doRequestsRpc: null,
            doRequestsAlarm: null,
            doRequestsWsUpgrade: null,
            doWsMessagesIn: null,
            doActiveSeconds: null,
            doUsageIncomplete: null,
          })
        ),
      ],
    })
    const w = mountIt()
    await flushPromises()

    expect(w.text()).toContain('No Durable Object usage in this period')
    expect(w.find('[data-chart="rows"]').exists()).toBe(false)
    expect(w.text()).not.toContain('Estimated Cloudflare cost')
  })

  it('refetches with the new period when the dropdown changes', async () => {
    api.mockResolvedValue(payload)
    const w = mountIt()
    await flushPromises()
    api.mockClear()
    await w.get('select').setValue('7d')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(expect.stringContaining('history=7d'))
  })

  it('renders the error state instead of charts', async () => {
    api.mockRejectedValue(new Error('boom'))
    const w = mountIt()
    await flushPromises()
    expect(w.find('[role="alert"]').text()).toContain('boom')
    expect(w.find('[data-chart="rows"]').exists()).toBe(false)
  })

  it('passes null usage through to the chart so gaps break the line', async () => {
    api.mockResolvedValue({
      ...payload,
      points: [
        slot(1_000),
        slot(
          3_601_000,
          values({
            doRowsRead: null,
            doKvRowsReadEstimated: null,
            doActiveSeconds: null,
          })
        ),
      ],
    })
    const w = mountIt()
    await flushPromises()
    const rowsChart = w
      .findAllComponents(MetricChart)
      .find((c) => c.props('title') === 'Rows per interval')!
    const series = rowsChart.props('series') as {
      label: string
      points: { t: number; v: number | null }[]
    }[]
    const rowsRead = series.find((s) => s.label === 'rows read')!
    expect(rowsRead.points[0]!.v).toBe(150)
    expect(rowsRead.points[1]!.v).toBeNull()
  })
})
