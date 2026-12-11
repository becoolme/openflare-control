import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, ref, watchEffect } from 'vue'
import DoUsageMetrics from '~/components/DoUsageMetrics.vue'

enableAutoUnmount(afterEach)

vi.stubGlobal('ref', ref)
vi.stubGlobal('computed', computed)
vi.stubGlobal('watchEffect', watchEffect)
vi.stubGlobal('useI18n', () => ({ t: (key: string) => key }))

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

const point = (over: Record<string, unknown> = {}) => ({
  startMs: 1_000,
  sampledAtMs: 2_000,
  partial: false,
  values: {
    doRequestsHttp: 2_000_000,
    doRequestsRpc: 0,
    doRequestsAlarm: 0,
    doRequestsWsUpgrade: 0,
    doWsMessagesIn: 0,
    doRowsRead: 5_000_000,
    doRowsWritten: 2_000_000,
    doKvRowsReadEstimated: 0,
    doKvRowsWrittenEstimated: 0,
    doActiveSeconds: 3_200_000,
    doUsageIncomplete: 0,
    ...(over.values as Record<string, number> | undefined),
  },
  ...over,
})

const payload = { intervalMs: 3_600_000, points: [point()] }

const mountIt = () =>
  mount(DoUsageMetrics, {
    props: { path: '/api/v1/cells/c/durable-objects/api/stats' },
    global: {
      components: {
        UiSelect: { template: '<select><slot /></select>' },
        UiButton: { template: '<button><slot /></button>' },
        UiSkeleton: { template: '<div />' },
        UiBanner: { template: '<div data-banner><slot /></div>' },
        MetricChart: { template: '<div><slot /></div>' },
      },
    },
  })

describe('DoUsageMetrics', () => {
  it('fetches the default history and renders totals, charts and the cost estimate', async () => {
    api.mockResolvedValue(payload)
    const w = mountIt()
    await flushPromises()
    expect(api).toHaveBeenCalledWith(expect.stringContaining('history=24h'))
    expect(w.text()).toContain('2M') // billable requests (formatCount)
    expect(w.text()).toContain('$1.15')
    expect(w.find('[data-chart="do-requests"]').exists()).toBe(true)
    expect(w.find('[data-chart="do-rows"]').exists()).toBe(true)
    expect(w.find('[data-chart="do-active"]').exists()).toBe(true)
  })

  it('renders the empty state when no slot was sampled', async () => {
    api.mockResolvedValue({ intervalMs: 3_600_000, points: [point({ sampledAtMs: null })] })
    const w = mountIt()
    await flushPromises()
    expect(w.text()).toContain('doUsage.empty')
    expect(w.find('[data-chart="do-requests"]').exists()).toBe(false)
  })

  it('surfaces an incomplete window as a lower-bound warning', async () => {
    api.mockResolvedValue({ intervalMs: 3_600_000, points: [point({ partial: true })] })
    const w = mountIt()
    await flushPromises()
    expect(w.text()).toContain('doUsage.incomplete')
  })

  it('renders the error state instead of charts', async () => {
    api.mockRejectedValue(new Error('boom'))
    const w = mountIt()
    await flushPromises()
    expect(w.get('[role="alert"]').text()).toContain('boom')
    expect(w.find('[data-chart="do-requests"]').exists()).toBe(false)
  })
})
