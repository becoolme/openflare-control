import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, ref, watchEffect } from 'vue'
import WorkerTrafficSeries from '~/components/WorkerTrafficSeries.vue'
import { useI18n } from '~/composables/useI18n'
import { formatCount } from '~/utils/format'
import { translate } from '~/composables/useI18n'

enableAutoUnmount(afterEach)

vi.stubGlobal('ref', ref)
vi.stubGlobal('computed', computed)
vi.stubGlobal('watchEffect', watchEffect)
vi.stubGlobal('useI18n', useI18n)

const api = vi.fn()
vi.stubGlobal('consoleApi', api)

vi.stubGlobal('useLazyAsyncData', (key: () => string, fn: () => Promise<unknown>) => {
  const data = ref<unknown>(null)
  const pending = ref(false)
  const error = ref<Error | null>(null)
  const run = async () => {
    pending.value = true
    try {
      data.value = await fn()
      error.value = null
    } catch (e) {
      error.value = e as Error
    } finally {
      pending.value = false
    }
  }
  watchEffect(() => {
    void key()
    void run()
  })
  return { data, pending, error, refresh: run }
})

const point = (startMs: number, over: Record<string, unknown> = {}) => ({
  startMs,
  requests: 10,
  errors: 0,
  responseBytes: 100,
  cronInvocations: 0,
  subrequests: {},
  cpuMs: null,
  coldStarts: null,
  ...over,
})

describe('WorkerTrafficSeries', () => {
  it('renders measured per-worker CPU and cold starts and marks unreported buckets', async () => {
    api.mockResolvedValue({
      source: 'meter',
      stepMs: 60_000,
      points: [
        point(60_000, { cpuMs: 150, coldStarts: 3 }),
        point(120_000),
        point(180_000, { cpuMs: 0, coldStarts: 0 }),
      ],
    })
    const wrapper = mount(WorkerTrafficSeries, {
      props: { cell: 'cell-1', team: 'team-1', worker: 'api' },
      global: { mocks: { formatCount } },
    })
    await flushPromises()

    expect(api).toHaveBeenCalledWith(expect.stringContaining('/usage/series?windowMs=86400000'))
    const rows = wrapper.findAll('tbody tr')
    expect(rows).toHaveLength(3)
    expect(wrapper.text()).toContain('Start (UTC)')
    const cells = (row: (typeof rows)[number]) => row.findAll('td').map((td) => td.text())
    expect(cells(rows[0]!)[0]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
    expect(cells(rows[0]!)[6]).toBe('150 ms')
    expect(cells(rows[0]!)[7]).toBe('3')
    expect(cells(rows[1]!)[6]).toBe('—')
    expect(cells(rows[1]!)[7]).toBe('—')
    expect(cells(rows[2]!)[6]).toBe('0 ms')
    expect(cells(rows[2]!)[7]).toBe('0')
  })

  it('labels UTC headers and uses localized duration units', async () => {
    const { useI18n } = await import('~/composables/useI18n')
    api.mockResolvedValue({
      source: 'meter',
      stepMs: 60_000,
      points: [point(60_000, { cpuMs: 150 })],
    })
    const wrapper = mount(WorkerTrafficSeries, {
      props: { cell: 'cell-1', team: 'team-1', worker: 'api' },
      global: { mocks: { formatCount } },
    })
    await flushPromises()
    useI18n().setLocale('zh-CN')
    await flushPromises()
    expect(wrapper.text()).toContain(translate('zh-CN', 'workerTraffic.start'))
    expect(wrapper.text()).toContain('150 \u6beb\u79d2')
    useI18n().setLocale('en')
  })
})
