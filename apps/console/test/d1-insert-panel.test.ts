import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import D1InsertPanel from '~/components/D1InsertPanel.vue'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'
import UiButton from '~/components/ui/Button.vue'
import UiIconButton from '~/components/ui/IconButton.vue'
import type { D1Column } from '~/utils/d1Insert'

const mocks = vi.hoisted(() => ({ runD1Query: vi.fn() }))
vi.mock('../app/utils/d1', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../app/utils/d1')>()),
  runD1Query: mocks.runD1Query,
}))

const column = (partial: Partial<D1Column> & Pick<D1Column, 'name'>): D1Column => ({
  cid: 0,
  type: 'TEXT',
  notnull: 0,
  dflt_value: null,
  pk: 0,
  ...partial,
})
const columns = [
  column({ cid: 0, name: 'id', type: 'INTEGER', pk: 1 }),
  column({ cid: 1, name: 'name', type: 'TEXT', notnull: 1 }),
]

beforeEach(() => {
  mocks.runD1Query.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    onBeforeUnmount,
    ref,
    watch,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
  }))
    vi.stubGlobal(name, value)
})

describe('D1InsertPanel busy state', () => {
  it('disables row editing while an insert is in flight, then clears the submitted value', async () => {
    let finishInsert!: () => void
    mocks.runD1Query.mockImplementation(
      async () =>
        await new Promise((resolve) => {
          finishInsert = () => resolve({ status: 'DONE' })
        })
    )
    const wrapper = mount(D1InsertPanel, {
      props: {
        cell: 'cell-1',
        database: 'db-1',
        table: 'users',
        columns,
        foreignKeys: [],
        createSql: 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)',
        tableType: 'table',
        canWrite: true,
      },
      global: { components: { UiButton, UiIconButton } },
    })
    expect(dirtyGuardActive.value).toBe(false)
    const nameInput = wrapper.get<HTMLInputElement>('#d1i-1')
    await nameInput.setValue('ada')
    expect(dirtyGuardActive.value).toBe(true)
    await nameInput.setValue('')
    expect(dirtyGuardActive.value).toBe(false)
    await nameInput.setValue('ada')
    expect(dirtyGuardActive.value).toBe(true)
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(mocks.runD1Query).toHaveBeenCalledTimes(1)
    expect((wrapper.get('#d1i-1').element as HTMLInputElement).disabled).toBe(true)
    expect(
      (wrapper.get('button[aria-label="name value"]').element as HTMLButtonElement).disabled
    ).toBe(true)
    expect(
      (
        wrapper.findAll('button').find((button) => button.text() === 'Paste CSV / JSON')!
          .element as HTMLButtonElement
      ).disabled
    ).toBe(true)

    finishInsert()
    await flushPromises()
    expect((wrapper.get('#d1i-1').element as HTMLInputElement).disabled).toBe(false)
    expect((wrapper.get('#d1i-1').element as HTMLInputElement).value).toBe('')
    expect(wrapper.text()).toContain('1 row inserted')
    expect(dirtyGuardActive.value).toBe(false)
  })
})
describe('D1InsertPanel keyboard and row identity', () => {
  const props = {
    cell: 'cell-1',
    database: 'db-1',
    table: 'users',
    columns,
    foreignKeys: [],
    createSql: 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)',
    tableType: 'table',
    canWrite: true,
  }

  it('renders View rows as a button and emits viewRows', async () => {
    mocks.runD1Query.mockResolvedValue({ status: 'DONE' })
    const wrapper = mount(D1InsertPanel, {
      props,
      global: { components: { UiButton, UiIconButton } },
    })
    await wrapper.get('#d1i-1').setValue('ada')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    const viewRows = wrapper.findAll('button').find((button) => button.text() === 'View rows')!
    expect(viewRows.attributes('type')).toBe('button')
    await viewRows.trigger('click')
    expect(wrapper.emitted('viewRows')).toBeTruthy()
    wrapper.unmount()
  })

  it('keeps focus on the moved grid row after removing an earlier row', async () => {
    const wrapper = mount(D1InsertPanel, {
      attachTo: document.body,
      props,
      global: { components: { UiButton, UiIconButton } },
    })
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Multiple rows')!
      .trigger('click')
    const rows = wrapper.findAll('tbody tr')
    const secondInput = rows[1]!.get('input.d1i-ginput').element as HTMLInputElement
    await rows[1]!.get('input.d1i-ginput').setValue('second')
    secondInput.focus()
    expect(document.activeElement).toBe(secondInput)
    await wrapper.get('button[aria-label="Remove row 1"]').trigger('click')
    await flushPromises()
    expect(secondInput.isConnected).toBe(true)
    expect(document.activeElement).toBe(secondInput)
    expect(secondInput.value).toBe('second')
    wrapper.unmount()
  })
})
