import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, onMounted, reactive, ref, watch, watchEffect } from 'vue'
import CachePurges from '~/components/CachePurges.vue'
import CronTriggers from '~/components/CronTriggers.vue'
import WorkerQueueConsumers from '~/components/WorkerQueueConsumers.vue'
import WorkerTrafficSeries from '~/components/WorkerTrafficSeries.vue'
import { useAction } from '~/composables/useAction'
import { translate, useI18n } from '~/composables/useI18n'

enableAutoUnmount(afterEach)

const api = vi.fn()
const ButtonStub = { template: '<button v-bind="$attrs"><slot /></button>' }
const SelectStub = { template: '<select v-bind="$attrs"><slot /></select>' }
const zh = (key: string, params?: Record<string, string | number>) =>
  translate('zh-CN', key, params)

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    reactive,
    ref,
    watch,
    watchEffect,
    onMounted,
    consoleApi: api,
    useAction,
    useI18n,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useId: () => 'test-id',
    waitForOp: vi.fn(),
    formatCount: (n: number) => String(n),
  }))
    vi.stubGlobal(name, value)
  useI18n().setLocale('zh-CN')
})

afterEach(() => {
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
})

const stubs = { UiButton: ButtonStub, UiSelect: SelectStub }

describe('workers batch B localization', () => {
  it('renders cron triggers copy and validation in Simplified Chinese', async () => {
    const wrapper = mount(CronTriggers, {
      props: { triggers: [], disabled: false },
      global: { components: stubs, stubs: { UiIcon: true, UiSkeleton: true, UiBadge: true } },
    })
    expect(wrapper.text()).toContain(zh('cronTriggers.title'))
    expect(wrapper.text()).toContain(zh('cronTriggers.empty'))
    const [idInput, expressionInput] = wrapper.findAll('input')
    expect(idInput!.attributes('aria-label')).toBe(zh('cronTriggers.scheduleId'))
    await idInput!.setValue('bad id!')
    await expressionInput!.setValue('*/5 * * * *')
    await wrapper
      .findAll('button')
      .find((b) => b.text() === zh('cronTriggers.add'))!
      .trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain(zh('cronTriggers.invalidId'))
    expect(wrapper.text()).not.toContain('Invalid schedule ID')
  })

  it('renders queue consumer load failures in Simplified Chinese', async () => {
    api.mockRejectedValueOnce(new Error('down'))
    const wrapper = mount(WorkerQueueConsumers, {
      props: { cell: 'c', team: 't', consumers: [], disabled: false },
      global: { components: stubs, stubs: { UiIcon: true, UiSkeleton: true, UiBadge: true } },
    })
    ;(wrapper.get('details').element as HTMLDetailsElement).open = true
    await wrapper.get('details').trigger('toggle')
    await flushPromises()
    expect(wrapper.text()).toContain(zh('queueConsumers.title'))
    expect(wrapper.text()).toContain(zh('queueConsumers.loadFailed', { error: 'down' }))
    expect(wrapper.text()).toContain(zh('queueConsumers.empty'))
  })

  it('renders the cache purge panel in Simplified Chinese', async () => {
    api.mockResolvedValue({ purges: [] })
    const wrapper = mount(CachePurges, {
      props: { cell: 'c', team: 'team-1' },
      global: { components: stubs, stubs: { UiIcon: true, UiSkeleton: true, UiBadge: true } },
    })
    await flushPromises()
    expect(wrapper.text()).toContain(zh('cachePurges.title'))
    expect(wrapper.text()).toContain(zh('cachePurges.empty'))
    expect(wrapper.get('input').attributes('aria-label')).toBe(zh('cachePurges.tagsAria'))
    expect(wrapper.text()).not.toContain('Workers Cache')
  })

  it('renders worker metrics chrome in Simplified Chinese', async () => {
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref({ source: 'meter', stepMs: 60_000, points: [] }),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }))
    const wrapper = mount(WorkerTrafficSeries, {
      props: { cell: 'c', team: 't', worker: 'w' },
      global: { components: stubs, stubs: { UiIcon: true, UiSkeleton: true, UiBadge: true } },
    })
    expect(wrapper.text()).toContain(zh('workerTraffic.title'))
    expect(wrapper.text()).toContain(zh('workerTraffic.window24h'))
    expect(wrapper.text()).toContain(zh('workerTraffic.noMeter'))
    expect(wrapper.text()).not.toContain('Worker metrics')
  })
})
