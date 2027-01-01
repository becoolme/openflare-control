import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import QueueDetailPage from '~/pages/queues/[name].vue'
import { OpOutcomeUnknownError } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'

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

const queueRow: Record<string, unknown> = {
  queue_id: 'q1-id',
  team_id: 'team-1',
  cluster_id: 'cell-1',
  name: 'q1',
  delivery_delay_seconds: 0,
  message_retention_period_seconds: null,
  http_pull: false,
  http_max_retries: 3,
  http_dead_letter_queue: null,
  http_dead_letter_queue_id: null,
  created_at: '2026-01-01T00:00:00Z',
}

describe('queue retention editing', () => {
  const api = vi.fn()
  const wait = vi.fn()
  const ok = vi.fn()
  const err = vi.fn()
  let capable = true

  beforeEach(() => {
    capable = true
    queueRow.message_retention_period_seconds = null
    api.mockReset()
    wait.mockReset()
    ok.mockReset()
    err.mockReset()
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
      has: (key: string) => capable && key === 'queueMessageRetention',
      resolving: ref(false),
    }))
    vi.stubGlobal('useToasts', () => ({ ok, err }))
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
        } catch (e) {
          err(e instanceof Error ? e.message : String(e))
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

  const retentionForm = (wrapper: ReturnType<typeof mountPage>) =>
    wrapper.findAll('form').find((f) => f.text().includes('Message retention'))

  async function startEdit(wrapper: ReturnType<typeof mountPage>) {
    const edit = retentionForm(wrapper)!
      .findAll('button')
      .find((b) => b.text().trim() === 'Edit')
    await edit!.trigger('click')
  }

  async function saveWith(wrapper: ReturnType<typeof mountPage>, seconds: string) {
    await retentionForm(wrapper)!.find('input').setValue(seconds)
    await retentionForm(wrapper)!.trigger('submit')
    await flushPromises()
  }

  const patchCalls = () =>
    api.mock.calls.filter(
      ([url, init]) =>
        String(url).includes('/queues/q1-id') &&
        (init as { method?: string } | undefined)?.method === 'PATCH'
    )

  it('patches retention, polls the op and closes editing on DONE', async () => {
    api.mockImplementation(async (url: string, init?: { method?: string; body?: unknown }) => {
      if (url.endsWith('/queues')) return { queues: [queueRow] }
      if (url.includes('/stats')) return { backlog: 0, consumers: 0, producers: 0 }
      if (String(url).includes('/queues/q1-id') && init?.method === 'PATCH')
        return { queue: queueRow, configOp: { opId: 'ret-op' } }
      return {}
    })
    wait.mockResolvedValueOnce({ id: 'ret-op', status: 'DONE' })
    const wrapper = mountPage()
    await flushPromises()
    await startEdit(wrapper)
    await saveWith(wrapper, '604800')

    expect(patchCalls()).toHaveLength(1)
    const body = (patchCalls()[0][1] as { body: { messageRetentionPeriodSeconds?: number } }).body
    expect(body).toEqual({ messageRetentionPeriodSeconds: 604800 })
    expect(wait).toHaveBeenCalledWith('cell-1', 'ret-op', 8000)
    expect(ok).toHaveBeenCalledWith('message retention set to 604800s')
    expect(err).not.toHaveBeenCalled()
    // Editing closed: the input is gone again.
    expect(retentionForm(wrapper)!.find('input').exists()).toBe(false)
  })

  it('toasts the queued state when the op is still pending', async () => {
    api.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url.endsWith('/queues')) return { queues: [queueRow] }
      if (url.includes('/stats')) return { backlog: 0, consumers: 0, producers: 0 }
      if (String(url).includes('/queues/q1-id') && init?.method === 'PATCH')
        return { queue: queueRow, configOp: { opId: 'ret-op' } }
      return {}
    })
    wait.mockResolvedValueOnce({ id: 'ret-op', status: 'PENDING' })
    const wrapper = mountPage()
    await flushPromises()
    await startEdit(wrapper)
    await saveWith(wrapper, '3600')

    expect(ok).toHaveBeenCalledWith('message retention update queued on the cell')
    expect(err).not.toHaveBeenCalled()
  })

  it('surfaces a failed op instead of claiming success', async () => {
    api.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url.endsWith('/queues')) return { queues: [queueRow] }
      if (url.includes('/stats')) return { backlog: 0, consumers: 0, producers: 0 }
      if (String(url).includes('/queues/q1-id') && init?.method === 'PATCH')
        return { queue: queueRow, configOp: { opId: 'ret-op' } }
      return {}
    })
    wait.mockResolvedValueOnce({ id: 'ret-op', status: 'FAILED', error: 'of-sql rejected' })
    const wrapper = mountPage()
    await flushPromises()
    await startEdit(wrapper)
    await saveWith(wrapper, '3600')

    expect(ok).not.toHaveBeenCalled()
    expect(err).toHaveBeenCalledWith('Retention update failed: of-sql rejected (op ret-op)')
  })

  it('keeps the op id when polling fails unknown', async () => {
    api.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url.endsWith('/queues')) return { queues: [queueRow] }
      if (url.includes('/stats')) return { backlog: 0, consumers: 0, producers: 0 }
      if (String(url).includes('/queues/q1-id') && init?.method === 'PATCH')
        return { queue: queueRow, configOp: { opId: 'ret-op' } }
      return {}
    })
    wait.mockRejectedValueOnce(new OpOutcomeUnknownError('cell-1', 'ret-op'))
    const wrapper = mountPage()
    await flushPromises()
    await startEdit(wrapper)
    await saveWith(wrapper, '3600')

    expect(ok).not.toHaveBeenCalled()
    const message = err.mock.calls[0][0] as string
    expect(message).toContain('ret-op')
    expect(patchCalls()).toHaveLength(1)
  })

  it('treats a missing configOp as an error rather than a silent success', async () => {
    api.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url.endsWith('/queues')) return { queues: [queueRow] }
      if (url.includes('/stats')) return { backlog: 0, consumers: 0, producers: 0 }
      if (String(url).includes('/queues/q1-id') && init?.method === 'PATCH')
        return { queue: queueRow }
      return {}
    })
    const wrapper = mountPage()
    await flushPromises()
    await startEdit(wrapper)
    await saveWith(wrapper, '3600')

    expect(ok).not.toHaveBeenCalled()
    expect(err).toHaveBeenCalledWith('The plane did not return a retention operation to poll.')
    expect(wait).not.toHaveBeenCalled()
  })

  it('does not patch when the value is out of range', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await startEdit(wrapper)
    await saveWith(wrapper, '59')

    expect(patchCalls()).toHaveLength(0)
    expect(retentionForm(wrapper)!.text()).toContain('Whole seconds')
  })

  it('disables editing when the cell lacks the retention capability', async () => {
    capable = false
    const wrapper = mountPage()
    await flushPromises()

    const edit = retentionForm(wrapper)!
      .findAll('button')
      .find((b) => b.text().trim() === 'Edit')
    expect(edit!.attributes('disabled')).toBeDefined()
    await edit!.trigger('click')
    expect(retentionForm(wrapper)!.find('input').exists()).toBe(false)
  })

  it('shows the effective retention next to a differing configured default', async () => {
    api.mockImplementation(async (url: string) => {
      if (url.endsWith('/queues')) return { queues: [queueRow] }
      if (url.includes('/stats'))
        return { backlog: 0, consumers: 0, producers: 0, messageRetentionMs: 86_400_000 }
      return {}
    })
    const wrapper = mountPage()
    await flushPromises()

    const text = retentionForm(wrapper)!.text()
    expect(text).toContain('effective')
    // configured default is four days (345600 s); the effective report is one day.
    expect(text).toContain('345600')
    expect(text).toContain('86400')
  })
})
