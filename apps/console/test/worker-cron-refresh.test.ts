import { mount, flushPromises } from '@vue/test-utils'
import { computed, defineComponent, h, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CronPage from '~/pages/workers/[name]/cron.vue'
import { translate, useI18n } from '~/composables/useI18n'
import { workerPath } from '~/utils/workerPath'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'

const ButtonStub = defineComponent({
  props: {
    disabled: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
  },
  setup(props, { attrs, slots }) {
    return () =>
      h('button', { ...attrs, disabled: props.disabled || props.loading }, slots.default?.())
  },
})
const BadgeStub = defineComponent({
  setup(_, { attrs, slots }) {
    return () => h('span', { ...attrs }, slots.default?.())
  },
})
const LinkStub = defineComponent({
  props: ['to'],
  setup(_, { slots }) {
    return () => h('a', {}, slots.default?.())
  },
})
const stubs = {
  UiButton: ButtonStub,
  UiBadge: BadgeStub,
  NuxtLink: LinkStub,
  UiErrorInline,
  UiErrorState,
}

function buttonWith(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper.findAll('button').find((b) => b.text().includes(text))
}

describe('worker cron manual run refresh', () => {
  const api = vi.fn()
  const waitForOp = vi.fn()
  let releaseOp!: (value: { status: string; result: { outcome: string } }) => void
  const detail = ref<unknown>(null)

  beforeEach(() => {
    api.mockReset()
    waitForOp.mockReset()
    detail.value = {
      worker: { workerId: 'team-1:app', teamId: 'team-1', name: 'app', activeVersionId: 'v1' },
      versions: [{ versionId: 'v1', crons: [{ scheduleId: 'nightly', expression: '0 0 * * *' }] }],
    }
    for (const [name, value] of Object.entries({
      computed,
      reactive,
      ref,
      watch,
      onMounted,
      onBeforeUnmount,
      definePageMeta: () => undefined,
    }))
      vi.stubGlobal(name, value)
    vi.stubGlobal('useRoute', () => ({ params: { name: 'app' }, query: {} }))
    vi.stubGlobal('useWorkerDetail', () => ({ detail, refresh: vi.fn(async () => {}) }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal('waitForOp', waitForOp)
    vi.stubGlobal('workerPath', workerPath)
    waitForOp.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseOp = resolve
        })
    )
    api.mockImplementation(async (url: string) => {
      if (url.includes('/cron/preview')) return { times: ['2030-01-01T00:00:00.000Z'] }
      if (url.includes('/logs')) return { logs: [] }
      if (url.includes('/cron/run')) return { opId: 'op-1' }
      return {}
    })
  })
  afterEach(() => {
    useI18n().setLocale('en')
    vi.unstubAllGlobals()
  })

  it('renders a failed manual run through the shared error state without a duplicate POST retry', async () => {
    let fail = true
    api.mockImplementation(async (url: string) => {
      if (url.includes('/cron/preview')) return { times: ['2030-01-01T00:00:00.000Z'] }
      if (url.includes('/logs')) return { logs: [] }
      if (url.includes('/cron/run')) {
        if (fail) throw new Error('cron endpoint down')
        return { opId: 'op-1' }
      }
      return {}
    })
    const wrapper = mount(CronPage, { global: { stubs } })
    await flushPromises()
    await buttonWith(wrapper, 'Run now')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('cron endpoint down')
    expect(wrapper.findAll('button').some((b) => b.text() === 'Retry')).toBe(false)
    expect(fail).toBe(true)
    wrapper.unmount()
  })

  it('refreshes last runs shortly after a manual run and cancels the timer on unmount', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = mount(CronPage, { global: { stubs } })
      await flushPromises()
      const logCalls = () => api.mock.calls.filter(([url]) => String(url).includes('/logs')).length
      expect(logCalls()).toBe(1)
      const runButton = () => buttonWith(wrapper, 'Run now')!

      await runButton().trigger('click')
      await flushPromises()
      releaseOp({ status: 'DONE', result: { outcome: 'ok' } })
      await flushPromises()
      expect(logCalls()).toBe(1)
      await vi.advanceTimersByTimeAsync(2_000)
      await flushPromises()
      expect(logCalls()).toBe(2)

      await runButton().trigger('click')
      await flushPromises()
      releaseOp({ status: 'DONE', result: { outcome: 'ok' } })
      await flushPromises()
      wrapper.unmount()
      await vi.advanceTimersByTimeAsync(2_000)
      await flushPromises()
      expect(logCalls()).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('localizes the ok outcome reported by the cell', async () => {
    useI18n().setLocale('zh-CN')
    const wrapper = mount(CronPage, { global: { stubs } })
    await flushPromises()
    await buttonWith(wrapper, translate('zh-CN', 'worker.cron.runNow'))!.trigger('click')
    await flushPromises()
    releaseOp({ status: 'DONE', result: { outcome: 'ok' } })
    await flushPromises()
    const outcome = translate('zh-CN', 'worker.cron.run.outcome.ok')
    expect(wrapper.text()).toContain(translate('zh-CN', 'worker.cron.run.executed', { outcome }))
    wrapper.unmount()
  })

  it('does not refresh when a manual run finishes after unmount', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = mount(CronPage, { global: { stubs } })
      await flushPromises()
      const logCalls = () => api.mock.calls.filter(([url]) => String(url).includes('/logs')).length
      expect(logCalls()).toBe(1)

      await buttonWith(wrapper, 'Run now')!.trigger('click')
      await flushPromises()
      wrapper.unmount()
      releaseOp({ status: 'DONE', result: { outcome: 'ok' } })
      await flushPromises()
      await vi.advanceTimersByTimeAsync(2_000)
      await flushPromises()
      expect(logCalls()).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
