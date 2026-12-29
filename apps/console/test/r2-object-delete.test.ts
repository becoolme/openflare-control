import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ObjectsPage from '~/pages/r2/[bucket]/objects/[[...path]].vue'
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { useAction } from '~/composables/useAction'
import Button from '~/components/ui/Button.vue'
import Dialog from '~/components/ui/Dialog.vue'
import Icon from '~/components/ui/Icon.vue'
import Num from '~/components/ui/Num.vue'

enableAutoUnmount(afterEach)

const api = vi.fn()
const wait = vi.fn()
const toastOk = vi.fn()
const toastErr = vi.fn()

const IconButtonStub = defineComponent({
  inheritAttrs: false,
  props: {
    icon: { type: String, default: '' },
    label: { type: String, default: '' },
    size: { type: Number, default: 14 },
    disabled: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
  },
  setup(props, { attrs, slots }) {
    return () =>
      h(
        'button',
        { ...attrs, 'aria-label': props.label, disabled: props.disabled },
        slots.default?.()
      )
  },
})

const RowMenuStub = defineComponent({
  props: {
    actions: { type: Array as never, default: () => [] },
    x: { type: Number, default: 0 },
    y: { type: Number, default: 0 },
  },
  emits: ['pick', 'close'],
  setup(props, { emit }) {
    return () =>
      h(
        'div',
        { role: 'menu' },
        (props.actions as { key: string; label: string }[]).map((a) =>
          h('button', { key: a.key, role: 'menuitem', onClick: () => emit('pick', a.key) }, a.label)
        )
      )
  },
})

const global = {
  components: {
    UiButton: Button,
    UiDialog: Dialog,
    UiIcon: Icon,
    UiNum: Num,
    UiIconButton: IconButtonStub,
    RowMenu: RowMenuStub,
  },
  stubs: { teleport: true },
}

beforeEach(() => {
  api.mockReset()
  wait.mockReset()
  toastOk.mockReset()
  toastErr.mockReset()
  sessionStorage.clear()
  for (const [name, value] of Object.entries({
    computed,
    reactive,
    ref,
    watch,
    onMounted,
    definePageMeta: () => undefined,
    useRoute: () => ({ params: { bucket: 'files' }, query: {} }),
    useRouter: () => ({ push: vi.fn() }),
    useCellSelection: () => ({ activeCell: ref('cell-1') }),
    useAction,
    useToasts: () => ({ ok: toastOk, err: toastErr }),
    useCopy: () => ({ copy: vi.fn() }),
    consoleApi: api,
    waitForOp: wait,
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

type Wrapper = ReturnType<typeof mount>

const buttonByText = (wrapper: Wrapper, text: string) =>
  wrapper.findAll('button').find((b) => b.text() === text)!

/** The confirm button inside the alertdialog (row "Delete" buttons share the
 *  label). Always re-query: typing re-renders the dialog and replaces nodes. */
const dialogButton = (wrapper: Wrapper, text: string) =>
  wrapper
    .get('[role="alertdialog"]')
    .findAll('button')
    .find((b) => b.text() === text)!

/** A fake plane/cell behind the page's consoleApi+waitForOp globals: an
 *  in-memory object store, R2_LIST from the store, and R2_DELETE behaviour
 *  supplied per test (accept-and-delete, drop the response, refuse, …). */
function fakeBackend(
  store: Set<string>,
  onDelete: (batch: string[], callIndex: number) => void,
  onDeleteWait?: (batch: string[], opId: string, waitCountForOp: number) => void
) {
  const ops = new Map<string, { kind: string; payload: Record<string, unknown> }>()
  const deleteCalls: string[][] = []
  const deleteWaits = new Map<string, number>()
  let seq = 0
  api.mockImplementation(async (path: string, options: { method?: string; body?: never } = {}) => {
    if (path.endsWith('/r2/buckets') && !options.method)
      return { buckets: [{ bucket_name: 'files', bucket_id: 'b1' }] }
    if (options.method === 'POST' && path.endsWith('/ops')) {
      const { kind, payload } = options.body as unknown as {
        kind: string
        payload: Record<string, unknown>
      }
      const opId = `op-${++seq}`
      ops.set(opId, { kind, payload })
      if (kind === 'R2_DELETE') {
        const batch = [...(payload.keys as string[])]
        deleteCalls.push(batch)
        onDelete(batch, deleteCalls.length)
      }
      return { opId }
    }
    throw new Error(`unexpected ${path}`)
  })
  wait.mockImplementation(async (_cell: string, opId: string) => {
    const op = ops.get(opId)
    if (!op) throw new Error(`unknown op ${opId}`)
    if (op.kind === 'R2_LIST') {
      const prefix = String(op.payload.prefix ?? '')
      if (!prefix) {
        const folders = [
          ...new Set([...store].filter((k) => k.includes('/')).map((k) => k.split('/')[0]! + '/')),
        ].sort()
        const objects = [...store]
          .filter((k) => !k.includes('/'))
          .sort()
          .map((key) => ({ key, size: 1 }))
        return {
          id: opId,
          status: 'DONE',
          kind: op.kind,
          result: { objects, prefixes: folders, truncated: false, cursor: null },
        }
      }
      const objects = [...store]
        .filter((k) => k.startsWith(prefix))
        .sort()
        .map((key) => ({ key, size: 1 }))
      return {
        id: opId,
        status: 'DONE',
        kind: op.kind,
        result: { objects, truncated: false, cursor: null },
      }
    }
    if (op.kind === 'R2_DELETE' && onDeleteWait) {
      const count = (deleteWaits.get(opId) ?? 0) + 1
      deleteWaits.set(opId, count)
      onDeleteWait([...(op.payload.keys as string[])], opId, count)
    }
    return { id: opId, status: 'DONE', kind: op.kind, result: {} }
  })
  return { deleteCalls }
}

async function mountPage() {
  const wrapper = mount(ObjectsPage, { global, attachTo: document.body })
  await flushPromises()
  return wrapper
}

async function openFolderDelete(wrapper: Wrapper) {
  await wrapper.get('[aria-label="More actions for folder docs/"]').trigger('click')
  await flushPromises()
  await buttonByText(wrapper, 'Delete folder…').trigger('click')
  await flushPromises()
}

// The typed-confirmation input is named by its field caption ("Type {folder} to confirm…").
const folderTypedInput = (wrapper: Wrapper) => {
  const caption = wrapper
    .findAll('label.ui-field-label')
    .find((l) => l.text().includes('to confirm deleting the folder'))
  return wrapper.find(caption ? `input#${caption.attributes('for')}` : 'input#no-folder-confirm')
}

describe('R2 object delete confirmation', () => {
  it('a lost response after acceptance is unknown, clears the confirmation, and cannot replay stale keys', async () => {
    const store = new Set(
      Array.from({ length: 1001 }, (_, i) => `docs/f${String(i).padStart(4, '0')}.txt`)
    )
    const { deleteCalls } = fakeBackend(store, (batch, call) => {
      // The cell executes the accepted delete…
      for (const key of batch) store.delete(key)
      // …but the second batch's 202 response is dropped before the page.
      if (call === 2) throw new ConsoleApiError(0, 'request failed')
    })
    const wrapper = await mountPage()
    expect(wrapper.text()).toContain('docs/')
    await openFolderDelete(wrapper)
    expect(wrapper.text()).toContain('1,001 objects under')
    expect(wrapper.text()).toContain('cannot be undone')
    // Typed confirmation gates the destructive button: one click is not enough.
    expect(dialogButton(wrapper, 'Delete folder').attributes('disabled')).toBeDefined()
    await dialogButton(wrapper, 'Delete folder').trigger('click')
    await flushPromises()
    expect(deleteCalls).toHaveLength(0)
    await folderTypedInput(wrapper).setValue('docs')
    expect(dialogButton(wrapper, 'Delete folder').attributes('disabled')).toBeDefined()
    await folderTypedInput(wrapper).setValue('docs/')
    expect(dialogButton(wrapper, 'Delete folder').attributes('disabled')).toBeUndefined()
    await dialogButton(wrapper, 'Delete folder').trigger('click')
    await flushPromises()

    expect(deleteCalls.map((b) => b.length)).toEqual([1000, 1])
    // Both batches really landed on the cell before the response was lost.
    expect(store.size).toBe(0)
    // Confirmed vs unknown are distinguished; the page never claims the
    // unknown batch survived.
    expect(toastErr).toHaveBeenCalledWith(expect.stringContaining('1000 of 1001 confirmed deleted'))
    expect(toastErr).toHaveBeenCalledWith(expect.stringContaining('1 outcome unknown'))
    expect(toastErr).toHaveBeenCalledWith(expect.stringContaining('may have been accepted'))
    expect(toastErr.mock.calls.flat().join(' ')).not.toContain('were not deleted')
    // The armed confirmation was invalidated.
    expect(folderTypedInput(wrapper).exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Delete folder docs/?')
    // A persistent recovery banner (not just a toast) blocks further deletes.
    const banner = wrapper.get('[role="alert"]')
    expect(banner.text()).toContain('Delete outcome unresolved.')
    expect(banner.text()).toContain('1 outcome unknown')

    // A new object recreated under a just-deleted key must survive a retry
    // attempt driven by the stale dialog.
    store.add('docs/f1000.txt')
    toastErr.mockClear()
    await buttonByText(wrapper, 'Refresh').trigger('click')
    await flushPromises()
    await openFolderDelete(wrapper)
    await flushPromises()
    expect(folderTypedInput(wrapper).exists()).toBe(false)
    expect(toastErr).toHaveBeenCalledWith(expect.stringContaining('still unresolved'))
    expect(deleteCalls).toHaveLength(2)
    expect(store.has('docs/f1000.txt')).toBe(true)

    // Reconciling re-lists the folder: the fresh confirmation shows only
    // what is there now (1 object), demands fresh typing, and its delete
    // sends exactly the fresh key list — never the stale 1,001.
    await buttonByText(wrapper, 'Re-list folder and review').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('1 object under')
    expect(dialogButton(wrapper, 'Delete folder').attributes('disabled')).toBeDefined()
    await folderTypedInput(wrapper).setValue('docs/')
    await dialogButton(wrapper, 'Delete folder').trigger('click')
    await flushPromises()
    expect(deleteCalls).toHaveLength(3)
    expect(deleteCalls[2]).toEqual(['docs/f1000.txt'])
    expect(store.size).toBe(0)
    expect(toastOk).toHaveBeenCalledWith('object docs/f1000.txt deleted')
    wrapper.unmount()
  })

  it('a rejection before acceptance is reported as refused, clears the confirmation, and a fresh attempt works', async () => {
    const store = new Set(['docs/a.txt', 'docs/b.txt', 'docs/c.txt'])
    const { deleteCalls } = fakeBackend(store, (batch, call) => {
      if (call === 1) throw new ConsoleApiError(403, 'forbidden')
      for (const key of batch) store.delete(key)
    })
    const wrapper = await mountPage()
    await openFolderDelete(wrapper)
    expect(wrapper.text()).toContain('3 objects under')
    await folderTypedInput(wrapper).setValue('docs/')
    await dialogButton(wrapper, 'Delete folder').trigger('click')
    await flushPromises()

    expect(deleteCalls).toEqual([['docs/a.txt', 'docs/b.txt', 'docs/c.txt']])
    expect([...store].sort()).toEqual(['docs/a.txt', 'docs/b.txt', 'docs/c.txt'])
    expect(toastErr).toHaveBeenCalledWith(
      expect.stringContaining('0 of 3 confirmed deleted, 3 refused before acceptance')
    )
    expect(toastErr).toHaveBeenCalledWith(
      expect.stringContaining('nothing in that batch was submitted')
    )
    expect(toastErr.mock.calls.flat().join(' ')).not.toContain('outcome unknown')
    // Confirmation cleared (no stale replay) and no recovery gate: the
    // outcome is known, so a fresh attempt from a fresh scan is allowed.
    expect(folderTypedInput(wrapper).exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Delete outcome unresolved.')
    toastErr.mockClear()

    await openFolderDelete(wrapper)
    expect(wrapper.text()).toContain('3 objects under')
    expect(dialogButton(wrapper, 'Delete folder').attributes('disabled')).toBeDefined()
    await folderTypedInput(wrapper).setValue('docs/')
    await dialogButton(wrapper, 'Delete folder').trigger('click')
    await flushPromises()
    expect(deleteCalls).toHaveLength(2)
    expect(deleteCalls[1]).toEqual(['docs/a.txt', 'docs/b.txt', 'docs/c.txt'])
    expect(store.size).toBe(0)
    expect(toastOk).toHaveBeenCalledWith('3 objects deleted')
    wrapper.unmount()
  })

  it('keeps single-object deletion one-click lightweight (no typed confirmation)', async () => {
    const store = new Set(['hello.txt'])
    const { deleteCalls } = fakeBackend(store, (batch) => {
      for (const key of batch) store.delete(key)
    })
    const wrapper = await mountPage()
    await wrapper.get('[aria-label="Delete hello.txt"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('hello.txt')
    expect(folderTypedInput(wrapper).exists()).toBe(false)
    expect(dialogButton(wrapper, 'Delete').attributes('disabled')).toBeUndefined()
    await dialogButton(wrapper, 'Delete').trigger('click')
    await flushPromises()
    expect(deleteCalls).toEqual([['hello.txt']])
    expect(store.size).toBe(0)
    expect(toastOk).toHaveBeenCalledWith('object hello.txt deleted')
    wrapper.unmount()
  })

  it('a poll refusal after acceptance stays unknown with its op id, survives a remount, and resolves via Check operation', async () => {
    const store = new Set(['docs/a.txt', 'docs/b.txt'])
    const { deleteCalls } = fakeBackend(
      store,
      () => {
        // Accepted by the plane; the cell has not run it yet.
      },
      (batch, _opId, count) => {
        if (count === 1) throw new ConsoleApiError(403, 'poll refused')
        for (const key of batch) store.delete(key)
      }
    )
    const wrapper = await mountPage()
    await openFolderDelete(wrapper)
    await folderTypedInput(wrapper).setValue('docs/')
    await dialogButton(wrapper, 'Delete folder').trigger('click')
    await flushPromises()

    expect(deleteCalls).toEqual([['docs/a.txt', 'docs/b.txt']])
    // The submit POST succeeded, so a poll refusal can never be reported as
    // "refused before acceptance": the op id is kept as outcome-unknown.
    expect(toastErr).toHaveBeenCalledWith(expect.stringContaining('2 outcome unknown (op op-'))
    expect(toastErr.mock.calls.flat().join(' ')).not.toContain('refused before acceptance')
    expect(folderTypedInput(wrapper).exists()).toBe(false)
    expect(wrapper.get('[role="alert"]').text()).toContain('Delete outcome unresolved.')
    wrapper.unmount()

    // Remount (navigation back to this bucket in the same tab): the gate is
    // restored from session storage and still blocks a fresh delete.
    const remounted = await mountPage()
    expect(remounted.get('[role="alert"]').text()).toContain('Delete outcome unresolved.')
    toastErr.mockClear()
    await openFolderDelete(remounted)
    await flushPromises()
    expect(folderTypedInput(remounted).exists()).toBe(false)
    expect(toastErr).toHaveBeenCalledWith(expect.stringContaining('still unresolved'))
    expect(deleteCalls).toHaveLength(1)

    // Checking the kept op id resolves it (the cell deletes now) and lifts
    // the gate only after the listing refreshes.
    await buttonByText(remounted, 'Check operation').trigger('click')
    await flushPromises()
    expect(store.size).toBe(0)
    expect(toastOk).toHaveBeenCalledWith(
      expect.stringContaining('completed — its outcome is confirmed')
    )
    expect(remounted.find('[role="alert"]').exists()).toBe(false)
    remounted.unmount()
  })
})
