import { flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import KvPage from '~/pages/kv/[namespace].vue'
import Dialog from '~/components/ui/Dialog.vue'
import IconButton from '~/components/ui/IconButton.vue'
import Skeleton from '~/components/ui/Skeleton.vue'
import Badge from '~/components/ui/Badge.vue'
import Banner from '~/components/ui/Banner.vue'
import Button from '~/components/ui/Button.vue'
import Icon from '~/components/ui/Icon.vue'
import Num from '~/components/ui/Num.vue'
import { useAction } from '~/composables/useAction'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'

const api = vi.fn()

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    reactive,
    ref,
    watch,
    onMounted,
    consoleApi: api,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useCopy: () => ({ copy: vi.fn() }),
    useCellSelection: () => ({ activeCell: ref('cell-1') }),
    useLazyAsyncData: () => ({
      data: ref({ metrics: { requests: 1, errors: 0, windowMs: 60000 }, logs: [] }),
      error: ref(null),
      pending: ref(false),
      refresh: vi.fn(),
    }),
    definePageMeta: () => undefined,
    useRoute: () => ({ params: { namespace: 'ns1' }, query: {} }),
    useRouter: () => ({ push: vi.fn() }),
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => vi.unstubAllGlobals())

describe('dialog dismissal while a mutation is in flight', () => {
  it('KV editor: Escape, backdrop and Cancel are inert during the write, and a failure keeps the typed input and inline error', async () => {
    let resolveWrite: (op: { status: string; error?: string }) => void = () => {}
    const writeGate = new Promise<{ status: string; error?: string }>((resolve) => {
      resolveWrite = resolve
    })
    vi.stubGlobal('waitForOp', async (_cell: string, opId: string) => {
      if (opId === 'KV_PUT') return writeGate
      return { status: 'DONE', result: { keys: [], complete: true } }
    })
    api.mockImplementation(
      async (path: string, options: { method?: string; body?: { kind?: string } } = {}) => {
        if (path.endsWith('/kv/namespaces'))
          return {
            namespaces: [{ namespaceId: 'ns1', title: 'ns1', createdAt: '2026-01-01T00:00:00Z' }],
          }
        if (options.method === 'POST') return { opId: options.body?.kind ?? 'op' }
        return {}
      }
    )
    const wrapper = mount(KvPage, {
      global: {
        components: {
          UiBadge: Badge,
          UiBanner: Banner,
          UiButton: Button,
          UiIcon: Icon,
          UiNum: Num,
          UiSelect: { template: '<select><slot /></select>' },
          UiIconButton: IconButton,
          UiSkeleton: Skeleton,
          UiDialog: Dialog,
        },
        stubs: { teleport: true },
      },
    })
    await flushPromises()
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('Add key'))!
      .trigger('click')
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(false)
    await wrapper.get('input[placeholder="key name"]').setValue('greeting')
    await wrapper.get('textarea[placeholder="value"]').setValue('hello')
    expect(dirtyGuardActive.value).toBe(true)
    const editorForm = () => wrapper.findAll('form').find((f) => f.text().includes('Write key'))!
    const submitting = editorForm().trigger('submit')
    await flushPromises()

    // The write is in flight: backdrop, Escape and Cancel must not close the
    // editor out from under it (the inline-only error would be lost).
    expect(wrapper.find('input[placeholder="key name"]').exists()).toBe(true)
    const cancel = wrapper.findAll('button').find((b) => b.text() === 'Cancel')!
    expect(cancel.attributes('disabled')).toBeDefined()
    await cancel.trigger('click')
    await flushPromises()
    expect(wrapper.find('input[placeholder="key name"]').exists()).toBe(true)
    await wrapper.get('.dlg-backdrop').trigger('click')
    await flushPromises()
    expect(wrapper.find('input[placeholder="key name"]').exists()).toBe(true)
    await wrapper.get('[role="dialog"]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.find('input[placeholder="key name"]').exists()).toBe(true)

    resolveWrite({ status: 'FAILED', error: 'write refused by cell' })
    await submitting
    await flushPromises()
    // Failure leaves the dialog open with the error visible and input intact;
    // dismissal works again once the operation has settled.
    expect(wrapper.text()).toContain('write refused by cell')
    expect((wrapper.get('input[placeholder="key name"]').element as HTMLInputElement).value).toBe(
      'greeting'
    )
    expect(
      (wrapper.get('textarea[placeholder="value"]').element as HTMLTextAreaElement).value
    ).toBe('hello')
    const settledCancel = wrapper.findAll('button').find((b) => b.text() === 'Cancel')!
    expect(settledCancel.attributes('disabled')).toBeUndefined()
    await settledCancel.trigger('click')
    await flushPromises()
    expect(wrapper.find('input[placeholder="key name"]').exists()).toBe(false)
    expect(dirtyGuardActive.value).toBe(false)
    wrapper.unmount()
  })
})
