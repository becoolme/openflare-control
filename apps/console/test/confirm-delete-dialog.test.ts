import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ConfirmDeleteDialog from '~/components/ConfirmDeleteDialog.vue'
import Button from '~/components/ui/Button.vue'
import Dialog from '~/components/ui/Dialog.vue'
import { en } from '~/locales/en'

const translate = (key: string, params: Record<string, unknown> = {}) => {
  let text = String(en[key as keyof typeof en] ?? key)
  for (const [name, value] of Object.entries(params))
    text = text.replaceAll(`{${name}}`, String(value))
  return text
}

function mountDialog(props: Record<string, unknown> = {}) {
  return mount(ConfirmDeleteDialog, {
    props: {
      open: true,
      name: 'shop-db',
      title: 'Delete shop-db?',
      body: 'The database is permanently removed. This cannot be undone.',
      ...props,
    },
    global: {
      components: { UiButton: Button, UiDialog: Dialog },
      stubs: { teleport: true },
    },
  })
}

const confirmButton = (wrapper: ReturnType<typeof mountDialog>) => wrapper.find('button.btn-d')

beforeEach(() => {
  vi.stubGlobal('useI18n', () => ({ t: translate, locale: { value: 'en' } }))
})

describe('ConfirmDeleteDialog', () => {
  it('requires the exact resource name before emitting confirm', async () => {
    const wrapper = mountDialog()
    expect(wrapper.text()).toContain('The database is permanently removed. This cannot be undone.')
    expect(confirmButton(wrapper).attributes('disabled')).toBeDefined()

    await wrapper.find('input').setValue('shop-d')
    expect(confirmButton(wrapper).attributes('disabled')).toBeDefined()
    await wrapper.find('form').trigger('submit')
    expect(wrapper.emitted('confirm')).toBeUndefined()

    await wrapper.find('input').setValue('shop-db')
    expect(confirmButton(wrapper).attributes('disabled')).toBeUndefined()
    await wrapper.find('form').trigger('submit')
    expect(wrapper.emitted('confirm')).toHaveLength(1)
  })

  it('resets typed confirmation when the dialog is reopened', async () => {
    const wrapper = mountDialog({ open: false })
    await wrapper.setProps({ open: true })
    await wrapper.find('input').setValue('shop-db')
    expect(confirmButton(wrapper).attributes('disabled')).toBeUndefined()
    await wrapper.setProps({ open: false })
    await wrapper.setProps({ open: true })
    expect((wrapper.find('input').element as HTMLInputElement).value).toBe('')
    expect(confirmButton(wrapper).attributes('disabled')).toBeDefined()
  })

  it('keeps deletion disabled while references load and while references exist', async () => {
    const wrapper = mountDialog({ references: null })
    expect(wrapper.text()).toContain('Checking references')
    await wrapper.find('input').setValue('shop-db')
    expect(confirmButton(wrapper).attributes('disabled')).toBeDefined()

    await wrapper.setProps({
      references: [
        { key: 'worker-1', label: 'api', to: '/workers/api', detail: 'active version · env.DB' },
      ],
    })
    expect(wrapper.text()).toContain('cannot be deleted while these references exist')
    expect(wrapper.text()).toContain('api')
    expect(wrapper.find('a[href="/workers/api"]').exists()).toBe(true)
    expect(confirmButton(wrapper).attributes('disabled')).toBeDefined()

    await wrapper.setProps({ references: [] })
    expect(wrapper.text()).toContain('No references found')
    expect(confirmButton(wrapper).attributes('disabled')).toBeUndefined()
  })

  it('treats an unknown reference answer as a warning, not as empty', async () => {
    const wrapper = mountDialog({ references: null, referencesError: 'request failed' })
    expect(wrapper.text()).not.toContain('No references found')
    expect(wrapper.text()).toContain('References could not be loaded')
    await wrapper.find('input').setValue('shop-db')
    expect(confirmButton(wrapper).attributes('disabled')).toBeUndefined()
  })

  it('shows mutation errors inside the dialog and stays inert while pending', async () => {
    const wrapper = mountDialog()
    await wrapper.setProps({ error: 'resource is referenced', pending: true })
    expect(wrapper.text()).toContain('resource is referenced')
    await wrapper.find('input').setValue('shop-db')
    expect(confirmButton(wrapper).attributes('disabled')).toBeDefined()
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.emitted('confirm')).toBeUndefined()
  })

  it('hides an error that was already set before the dialog opened', async () => {
    const wrapper = mountDialog({ open: false, error: 'unrelated earlier failure' })
    await wrapper.setProps({ open: true })
    expect(wrapper.text()).not.toContain('unrelated earlier failure')

    // A failure of this delete is a fresh transition while the dialog is
    // open (useAction clears the error before each attempt) and does show.
    await wrapper.setProps({ error: null })
    await wrapper.setProps({ error: 'delete is refused' })
    expect(wrapper.text()).toContain('delete is refused')

    // Closing and reopening without a new attempt hides the leftover error.
    await wrapper.setProps({ open: false })
    await wrapper.setProps({ open: true })
    expect(wrapper.text()).not.toContain('delete is refused')
  })

  it('never confirms on an empty typed value when the name is empty', async () => {
    const wrapper = mountDialog({ name: '' })
    expect(confirmButton(wrapper).attributes('disabled')).toBeDefined()
    await wrapper.find('form').trigger('submit')
    expect(wrapper.emitted('confirm')).toBeUndefined()
  })
})
