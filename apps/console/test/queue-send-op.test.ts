import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, onBeforeUnmount, onMounted, reactive, ref, computed, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import QueueDetailPage from '~/pages/queues/[name].vue'
import { OpOutcomeUnknownError } from '~/composables/useConsoleApi'

enableAutoUnmount(afterEach)

const ButtonStub = defineComponent({
  props: { disabled: { type: Boolean, default: false } },
  setup(props, { attrs, slots }) {
    return () => h('button', { ...attrs, disabled: props.disabled }, slots.default?.())
  },
})
const SlotStub = defineComponent({
  props: ['value', 'kind', 'label', 'tone', 'open'],
  setup(_props, { slots }) {
    return () => h('div', {}, [slots.value?.(), slots.default?.(), slots.title?.()])
  },
})
const DialogStub = defineComponent({
  props: { open: { type: Boolean, default: false } },
  setup(props, { slots }) {
    return () => (props.open ? h('div', {}, [slots.title?.(), slots.default?.()]) : null)
  },
})
const SelectStub = { props: ['modelValue'], template: '<select><slot /></select>' }
const DivStub = { template: '<div><slot /></div>' }

const queueRow = {
  queue_id: 'q1-id',
  team_id: 'team-1',
  cluster_id: 'cell-1',
  name: 'q1',
  delivery_delay_seconds: 0,
  http_pull: false,
  http_max_retries: 3,
  http_dead_letter_queue: null,
  http_dead_letter_queue_id: null,
  created_at: '2026-01-01T00:00:00Z',
}

describe('queue send op-id handling', () => {
  const api = vi.fn()
  const wait = vi.fn()
  const ok = vi.fn()

  beforeEach(() => {
    api.mockReset()
    wait.mockReset()
    ok.mockReset()
    for (const [name, value] of Object.entries({
      computed,
      ref,
      reactive,
      watch,
      onMounted,
      onBeforeUnmount,
      definePageMeta: () => undefined,
    })) {
      vi.stubGlobal(name, value)
    }
    vi.stubGlobal('useRoute', () => ({ params: { name: 'q1' }, query: { id: 'q1-id' } }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('useToasts', () => ({ ok, err: vi.fn() }))
    vi.stubGlobal('useAction', () => ({
      pending: ref(false),
      error: ref<string | null>(null),
      errorDetail: ref(null),
      run: async (fn: () => Promise<unknown>, opts?: { success?: unknown }) => {
        try {
          const result = await fn()
          const msg =
            typeof opts?.success === 'function'
              ? (opts.success as (r: unknown) => string)(result)
              : opts?.success
          if (typeof msg === 'string' && msg) ok(msg)
          return result
        } catch {
          return undefined
        }
      },
    }))
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal('waitForOp', wait)
    vi.stubGlobal(
      'apiDeleteQueue',
      vi.fn(async () => undefined)
    )
    api.mockImplementation(async (url: string) => {
      if (url.endsWith('/queues')) return { queues: [queueRow] }
      if (url.includes('/stats')) return { backlog: 0, consumers: 0, producers: 0 }
      if (url.includes('/messages')) return { opId: 'op-42' }
      return {}
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  function mountPage() {
    return mount(QueueDetailPage, {
      global: {
        stubs: {
          UiButton: ButtonStub,
          UiIcon: true,
          UiIconButton: ButtonStub,
          UiBadge: SlotStub,
          UiBanner: SlotStub,
          UiDialog: DialogStub,
          UiMetricCard: SlotStub,
          UiMetricFoot: SlotStub,
          UiNum: SlotStub,
          UiSelect: SelectStub,
          UiSkeletonPage: true,
          ResourceBindingChip: true,
          ResourceMetricHistory: true,
          NuxtLink: DivStub,
          Teleport: DivStub,
        },
      },
    })
  }

  const buttonWith = (wrapper: ReturnType<typeof mountPage>, text: string) =>
    wrapper.findAll('button').find((b) => b.text().trim() === text)

  async function openSend(wrapper: ReturnType<typeof mountPage>) {
    await buttonWith(wrapper, 'Send message')!.trigger('click')
    await wrapper.find('textarea').setValue('hello')
  }

  async function publish(wrapper: ReturnType<typeof mountPage>) {
    const form = wrapper
      .findAll('form')
      .find((f) => f.findAll('button').some((b) => b.text().trim() === 'Publish'))
    await form!.trigger('submit')
  }

  it('keeps the op id and blocks resend when polling fails unknown', async () => {
    wait.mockRejectedValueOnce(new OpOutcomeUnknownError('cell-1', 'op-42'))
    const wrapper = mountPage()
    await flushPromises()
    await openSend(wrapper)

    await publish(wrapper)
    await flushPromises()

    expect(wrapper.text()).toContain('outcome unknown (op op-42)')
    expect(wrapper.text()).toContain('Do not send again')
    expect(buttonWith(wrapper, 'Publish')!.attributes('disabled')).toBeDefined()
    const post = api.mock.calls.find(([url]) => String(url).includes('/messages'))
    expect(post).toBeDefined()
    const body = (post![1] as { body: { idempotencyKey?: string } }).body
    expect(body.idempotencyKey).toBeTruthy()

    // Resolving the status closes the dialog instead of resending.
    wait.mockResolvedValueOnce({ id: 'op-42', status: 'DONE' })
    await buttonWith(wrapper, 'Check status')!.trigger('click')
    await flushPromises()
    expect(wrapper.find('textarea').exists()).toBe(false)
    expect(api.mock.calls.filter(([url]) => String(url).includes('/messages'))).toHaveLength(1)
  })

  it('sends an idempotency key and closes on DONE', async () => {
    wait.mockResolvedValueOnce({ id: 'op-42', status: 'DONE' })
    const wrapper = mountPage()
    await flushPromises()
    await openSend(wrapper)

    await publish(wrapper)
    await flushPromises()

    const post = api.mock.calls.find(([url]) => String(url).includes('/messages'))
    const body = (post![1] as { body: { idempotencyKey?: string } }).body
    expect(body.idempotencyKey).toBeTruthy()
    expect(wrapper.find('textarea').exists()).toBe(false)
    expect(ok).toHaveBeenCalledWith('message sent')
  })
})
