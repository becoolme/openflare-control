import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import {
  computed,
  defineComponent,
  h,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
} from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import QueueDetailPage from '~/pages/queues/[name].vue'
import { OpOutcomeUnknownError } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { zhCN } from '~/locales/zh-CN'

enableAutoUnmount(afterEach)
afterEach(() => useI18n().setLocale('en'))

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
    queueRow.http_pull = false
    queueRow.delivery_delay_seconds = 0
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
    vi.stubGlobal('useCellCapabilities', () => ({
      has: () => true,
      resolving: ref(false),
    }))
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

  it('renders zh-CN send and delete confirmations while preserving the draft body', async () => {
    const { setLocale } = useI18n()
    queueRow.delivery_delay_seconds = 90
    const wrapper = mountPage()
    await flushPromises()
    await openSend(wrapper)

    setLocale('zh-CN')
    await nextTick()

    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('hello')
    const zhTime = `90 ${zhCN['queueDetail.time.second']} (1 ${zhCN['queueDetail.time.minute']} 30 ${zhCN['queueDetail.time.second']})`
    expect(wrapper.text()).toContain(zhTime)
    expect(wrapper.text()).not.toContain('90 s (1 min 30 s)')
    expect(buttonWith(wrapper, zhCN['queueDetail.send.publish'])).toBeTruthy()
    await buttonWith(wrapper, zhCN['common.cancel'])!.trigger('click')
    await nextTick()
    await buttonWith(wrapper, zhCN['queueDetail.deleteQueue'])!.trigger('click')
    await nextTick()

    expect(
      wrapper.find(`input[aria-label="${zhCN['queueDetail.confirmQueueName']}"]`).exists()
    ).toBe(true)
    expect(wrapper.text()).toContain(zhCN['queueDetail.deleteBody'])
  })

  it('keeps hiding pulled messages apart from the pull form', async () => {
    queueRow.http_pull = true
    api.mockImplementation(async (url: string) => {
      if (url.endsWith('/queues')) return { queues: [queueRow] }
      if (url.includes('/stats')) return { backlog: 0, consumers: 0, producers: 0 }
      if (url.includes('/messages/pull')) return { opId: 'pull-op' }
      return {}
    })
    wait.mockResolvedValueOnce({
      id: 'pull-op',
      status: 'DONE',
      result: {
        messages: [
          {
            id: 'm1',
            body: 'hello',
            lease_id: 'lease-1',
            attempts: 1,
            metadata: { 'CF-Content-Type': 'text' },
          },
        ],
      },
    })
    const wrapper = mountPage()
    await flushPromises()
    const pullForm = wrapper
      .findAll('form')
      .find((form) =>
        form.findAll('button').some((button) => button.text().trim() === 'Pull messages')
      )!
    expect(pullForm.findAll('button').map((button) => button.text().trim())).toEqual([
      'Pull messages',
    ])

    await pullForm.trigger('submit')
    await flushPromises()

    expect(wrapper.text()).toContain('Pulled messages (1)')
    expect(pullForm.findAll('button').map((button) => button.text().trim())).toEqual([
      'Pull messages',
    ])
    const hide = buttonWith(wrapper, 'Hide pulled messages')!
    expect(hide).toBeTruthy()
    await hide.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Hidden — unacknowledged messages return to the queue')
  })

  it('re-renders pulled body labels in zh-CN instead of keeping the English cache', async () => {
    queueRow.http_pull = true
    api.mockImplementation(async (url: string) => {
      if (url.endsWith('/queues')) return { queues: [queueRow] }
      if (url.includes('/stats')) return { backlog: 0, consumers: 0, producers: 0 }
      if (url.includes('/messages/pull')) return { opId: 'pull-op' }
      return {}
    })
    wait.mockResolvedValueOnce({
      id: 'pull-op',
      status: 'DONE',
      result: {
        messages: [
          {
            id: 'm1',
            body: btoa('AB\u0000'),
            lease_id: 'lease-1',
            attempts: 1,
            metadata: { 'CF-Content-Type': 'bytes' },
          },
        ],
      },
    })
    const { setLocale } = useI18n()
    const wrapper = mountPage()
    await flushPromises()

    const pullForm = wrapper
      .findAll('form')
      .find((form) =>
        form.findAll('button').some((button) => button.text().trim() === 'Pull messages')
      )
    await pullForm!.trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('bytes · 3 B · hex')

    setLocale('zh-CN')
    await nextTick()

    const zhLabel = zhCN['queueDetail.body.binaryHex']
      .replace('{type}', 'bytes')
      .replace('{count}', '3')
    expect(wrapper.text()).toContain(zhLabel)
    expect(wrapper.text()).not.toContain('bytes · 3 B · hex')
  })
})
