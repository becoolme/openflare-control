import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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

const kvComponents = {
  UiBadge: Badge,
  UiBanner: Banner,
  UiButton: Button,
  UiIcon: Icon,
  UiNum: Num,
  UiSelect: { template: '<select><slot /></select>' },
  UiIconButton: IconButton,
  UiSkeleton: Skeleton,
  UiDialog: Dialog,
}

function mountKv() {
  return mount(KvPage, {
    global: { components: kvComponents, stubs: { teleport: true } },
  })
}

const kvButton = (wrapper: ReturnType<typeof mount>, text: string) =>
  wrapper.findAll('button').find((b) => b.text() === text)

const bulkDeleteOps = () =>
  api.mock.calls.filter(
    ([, o]) => (o as { body?: { kind?: string } } | undefined)?.body?.kind === 'KV_BULK_DELETE'
  )

async function selectBulkFile(
  wrapper: ReturnType<typeof mount>,
  file: { name: string; text: () => Promise<string> }
) {
  const input = wrapper.get('input[type="file"]')
  Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
  await input.trigger('change')
}

describe('KV bulk delete replacement file reads', () => {
  beforeEach(() => {
    vi.stubGlobal('waitForOp', async (_cell: string, opId: string) =>
      opId === 'KV_LIST'
        ? { status: 'DONE', result: { keys: [], complete: true } }
        : { status: 'DONE', result: { deleted: 1 } }
    )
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
  })

  async function openBulkDelete(wrapper: ReturnType<typeof mount>) {
    await kvButton(wrapper, 'Bulk delete')!.trigger('click')
    await flushPromises()
  }
  const bulkForm = (wrapper: ReturnType<typeof mount>) =>
    wrapper.findAll('form').find((f) => f.text().includes('Keys to delete (JSON)'))!

  it('holds preview and submit while a replacement file is read, then requires a fresh preview for the new keys', async () => {
    let resolveReplacement: (text: string) => void = () => {}
    const replacement = new Promise<string>((resolve) => {
      resolveReplacement = resolve
    })
    const wrapper = mountKv()
    await flushPromises()
    await openBulkDelete(wrapper)
    await wrapper.get('textarea').setValue('["old"]')
    await bulkForm(wrapper).trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Delete 1 key?')
    expect(bulkDeleteOps()).toHaveLength(0)

    await selectBulkFile(wrapper, { name: 'new.json', text: () => replacement })
    await flushPromises()
    // The old confirmation is disarmed and the form cannot preview or submit
    // until the replacement read settles.
    expect(wrapper.text()).not.toContain('Delete 1 key?')
    expect(wrapper.get('textarea').attributes('disabled')).toBeDefined()
    expect(kvButton(wrapper, 'Delete keys')!.attributes('disabled')).toBeDefined()
    await bulkForm(wrapper).trigger('submit')
    await flushPromises()
    expect(wrapper.text()).not.toContain('Delete 1 key?')
    expect(bulkDeleteOps()).toHaveLength(0)

    resolveReplacement('["new"]')
    await flushPromises()
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('["new"]')
    // A programmatic content change must not inherit the old confirmation,
    // even though both lists have one key.
    expect(wrapper.text()).not.toContain('Delete 1 key?')
    expect(kvButton(wrapper, 'Confirm delete')).toBeUndefined()
    expect(kvButton(wrapper, 'Delete keys')!.attributes('disabled')).toBeUndefined()
    expect(bulkDeleteOps()).toHaveLength(0)

    await bulkForm(wrapper).trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Delete 1 key?')
    expect(bulkDeleteOps()).toHaveLength(0)
    const confirmDelete = kvButton(wrapper, 'Confirm delete')!
    expect(confirmDelete.attributes('disabled')).toBeUndefined()
    await bulkForm(wrapper).trigger('submit')
    await flushPromises()
    expect(bulkDeleteOps()).toHaveLength(1)
    expect(
      (bulkDeleteOps()[0]![1] as { body: { payload: { keys: string[] } } }).body.payload.keys
    ).toEqual(['new'])
    wrapper.unmount()
  })

  it('clears an armed confirmation when the replacement file fails to read', async () => {
    const wrapper = mountKv()
    await flushPromises()
    await openBulkDelete(wrapper)
    await wrapper.get('textarea').setValue('["old"]')
    await bulkForm(wrapper).trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Delete 1 key?')

    await selectBulkFile(wrapper, {
      name: 'broken.json',
      text: () => Promise.reject(new Error('read failed')),
    })
    await flushPromises()
    expect(wrapper.text()).toContain('Could not read the selected file.')
    expect(wrapper.text()).not.toContain('Delete 1 key?')
    expect(kvButton(wrapper, 'Confirm delete')).toBeUndefined()
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('["old"]')
    expect(bulkDeleteOps()).toHaveLength(0)
    // The old text is still shown, but it needs a new preview before confirming.
    await bulkForm(wrapper).trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Delete 1 key?')
    expect(bulkDeleteOps()).toHaveLength(0)
    wrapper.unmount()
  })

  it('ignores late successful and failed reads after a newer selection', async () => {
    let resolveSlow: (text: string) => void = () => {}
    let rejectSlow: (error: Error) => void = () => {}
    const slowSuccess = new Promise<string>((resolve) => {
      resolveSlow = resolve
    })
    const slowFailure = new Promise<string>((_resolve, reject) => {
      rejectSlow = reject
    })
    const wrapper = mountKv()
    await flushPromises()
    await openBulkDelete(wrapper)
    await selectBulkFile(wrapper, { name: 'stale-ok.json', text: () => slowSuccess })
    await selectBulkFile(wrapper, { name: 'stale-err.json', text: () => slowFailure })
    await selectBulkFile(wrapper, {
      name: 'final.json',
      text: () => Promise.resolve('["final"]'),
    })
    await flushPromises()
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('["final"]')

    resolveSlow('["stale"]')
    rejectSlow(new Error('late read failed'))
    await flushPromises()
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('["final"]')
    expect(wrapper.text()).not.toContain('Could not read the selected file.')
    expect(wrapper.text()).not.toContain('Delete 1 key?')
    expect(kvButton(wrapper, 'Confirm delete')).toBeUndefined()
    expect(bulkDeleteOps()).toHaveLength(0)
    wrapper.unmount()
  })

  it('ignores a late read after the dialog is closed and reopened', async () => {
    let resolveRead: (text: string) => void = () => {}
    const read = new Promise<string>((resolve) => {
      resolveRead = resolve
    })
    const wrapper = mountKv()
    await flushPromises()
    await openBulkDelete(wrapper)
    await selectBulkFile(wrapper, { name: 'late.json', text: () => read })
    await kvButton(wrapper, 'Cancel')!.trigger('click')
    await flushPromises()
    expect(wrapper.find('textarea').exists()).toBe(false)
    await openBulkDelete(wrapper)
    resolveRead('["late"]')
    await flushPromises()
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('')
    expect(bulkDeleteOps()).toHaveLength(0)
    wrapper.unmount()
  })

  it('ignores a late read after switching cell scope', async () => {
    const activeCell = ref('cell-1')
    vi.stubGlobal('useCellSelection', () => ({ activeCell }))
    let resolveRead: (text: string) => void = () => {}
    const read = new Promise<string>((resolve) => {
      resolveRead = resolve
    })
    const wrapper = mountKv()
    await flushPromises()
    await openBulkDelete(wrapper)
    await selectBulkFile(wrapper, { name: 'late.json', text: () => read })
    activeCell.value = 'cell-2'
    await flushPromises()
    expect(wrapper.find('textarea').exists()).toBe(false)
    await openBulkDelete(wrapper)
    resolveRead('["late"]')
    await flushPromises()
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('')
    expect(bulkDeleteOps()).toHaveLength(0)
    wrapper.unmount()
  })
})

interface AcceptedBulkPutCase {
  name: string
  entry: unknown
  normalized: Record<string, unknown>
}
interface RejectedBulkPutCase {
  name: string
  index: number
  entry: unknown
  mentions: string[]
}
const bulkPutCases = JSON.parse(
  readFileSync(join(process.cwd(), '../plane/test-fixtures/kv-bulk-put-cases.json'), 'utf8')
) as { accepted: AcceptedBulkPutCase[]; rejected: RejectedBulkPutCase[] }

describe('KV bulk write option validation', () => {
  beforeEach(() => {
    vi.stubGlobal('waitForOp', async (_cell: string, opId: string) =>
      opId === 'KV_LIST'
        ? { status: 'DONE', result: { keys: [], complete: true } }
        : { status: 'DONE', result: { stored: 1 } }
    )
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
  })

  const bulkPutOps = () =>
    api.mock.calls.filter(
      ([, o]) => (o as { body?: { kind?: string } } | undefined)?.body?.kind === 'KV_BULK_PUT'
    )
  const postedEntries = () =>
    (bulkPutOps()[0]![1] as { body: { payload: { entries: unknown } } }).body.payload.entries
  const openBulkWrite = async (wrapper: ReturnType<typeof mount>) => {
    await kvButton(wrapper, 'Bulk write')!.trigger('click')
    await flushPromises()
  }
  const bulkWriteForm = (wrapper: ReturnType<typeof mount>) =>
    wrapper.findAll('form').find((f) => f.text().includes('Entries (JSON)'))!

  it('normalizes supported TTL options in bulk write JSON before posting', async () => {
    const wrapper = mountKv()
    await flushPromises()
    await openBulkWrite(wrapper)
    await wrapper
      .get('textarea')
      .setValue(JSON.stringify(bulkPutCases.accepted.map((testCase) => testCase.entry)))
    await bulkWriteForm(wrapper).trigger('submit')
    await flushPromises()
    expect(bulkPutOps()).toHaveLength(1)
    expect(postedEntries()).toEqual(bulkPutCases.accepted.map((testCase) => testCase.normalized))
    wrapper.unmount()
  })

  it('normalizes supported TTL options from an imported bulk write file', async () => {
    const wrapper = mountKv()
    await flushPromises()
    await openBulkWrite(wrapper)
    await selectBulkFile(wrapper, {
      name: 'keys.json',
      text: () =>
        Promise.resolve(JSON.stringify(bulkPutCases.accepted.map((testCase) => testCase.entry))),
    })
    await flushPromises()
    await bulkWriteForm(wrapper).trigger('submit')
    await flushPromises()
    expect(bulkPutOps()).toHaveLength(1)
    expect(postedEntries()).toEqual(bulkPutCases.accepted.map((testCase) => testCase.normalized))
    wrapper.unmount()
  })

  for (const testCase of bulkPutCases.rejected) {
    it(`rejects unsupported bulk write options before posting: ${testCase.name}`, async () => {
      const wrapper = mountKv()
      await flushPromises()
      await openBulkWrite(wrapper)
      const entries =
        testCase.index === 0 ? [testCase.entry] : [{ key: 'good', value: 'v' }, testCase.entry]
      const text = JSON.stringify(entries)
      await wrapper.get('textarea').setValue(text)
      await bulkWriteForm(wrapper).trigger('submit')
      await flushPromises()
      expect(bulkPutOps()).toHaveLength(0)
      expect(bulkWriteForm(wrapper).text()).toContain(`Entry ${testCase.index}`)
      const message = bulkWriteForm(wrapper).text().toLowerCase()
      for (const mention of testCase.mentions) {
        expect(message).toContain(mention.toLowerCase())
      }
      expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe(text)
      wrapper.unmount()
    })
  }
})
