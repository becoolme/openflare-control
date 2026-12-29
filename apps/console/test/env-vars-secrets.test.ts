import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, ref } from 'vue'
import EnvVarsSecrets from '~/components/EnvVarsSecrets.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import { useAction } from '~/composables/useAction'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'

const api = vi.fn()

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    consoleApi: api,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useCopy: () => ({ copy: vi.fn() }),
    useCellSelection: () => ({ activeCell: ref('cell-1') }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => {
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

function dialogElement() {
  return document.body.querySelector<HTMLElement>('[role="dialog"]')
}
function dialogButton(text: string) {
  return Array.from(dialogElement()?.querySelectorAll('button') ?? []).find(
    (button) => button.textContent?.trim() === text
  )
}
function alertDialogElement() {
  return document.body.querySelector<HTMLElement>('[role="alertdialog"]')
}
function alertDialogButton(text: string) {
  return Array.from(alertDialogElement()?.querySelectorAll('button') ?? []).find(
    (button) => button.textContent?.trim() === text
  )
}

function deferredApi() {
  let resolveApi!: (value: { revision: number }) => void
  const pending = new Promise<{ revision: number }>((resolve) => {
    resolveApi = resolve
  })
  api.mockImplementation(() => pending)
  return () => resolveApi({ revision: 1 })
}

function buttonByText(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper.findAll('button').find((button) => button.text() === text)!
}

function dispatchKeydown(
  element: Element,
  init: KeyboardEventInit & { key: string; keyCode?: number }
) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  // Some DOM implementations ignore isComposing/keyCode in the init dict.
  if (init.isComposing && !event.isComposing)
    Object.defineProperty(event, 'isComposing', { value: true })
  if (init.keyCode !== undefined && event.keyCode !== init.keyCode)
    Object.defineProperty(event, 'keyCode', { value: init.keyCode })
  element.dispatchEvent(event)
  return event
}

// Add-form inputs are named by a UiField caption; inline-edit cells by aria-label.
function inputByLabel(wrapper: ReturnType<typeof mount>, label: string) {
  const caption = wrapper.findAll('label').find((l) => l.text() === label)
  return caption
    ? wrapper.get(`input[id="${caption.attributes('for')}"]`)
    : wrapper.get(`input[aria-label="${label}"]`)
}

// A detached mount does not submit a form when its submit button is
// clicked, so dispatch the submit event the button would have produced.
async function submitFormContaining(wrapper: ReturnType<typeof mount>, label: string) {
  const form = inputByLabel(wrapper, label).element.closest('form')!
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await nextTick()
}

async function openPaste(wrapper: ReturnType<typeof mount>) {
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Paste .env')!
    .trigger('click')
  await nextTick()
  const textarea = dialogElement()!.querySelector('textarea')!
  textarea.value = 'A=1\nB=2'
  textarea.dispatchEvent(new Event('input'))
  await nextTick()
}

describe('EnvVarsSecrets worker variable guidance', () => {
  it('renders the runtime title, description and CLI deploy notice supplied by the worker page', () => {
    const wrapper = mount(EnvVarsSecrets, {
      props: {
        path: '/api/v1/x',
        vars: [],
        secretKeys: [],
        title: 'Runtime variables',
        varsHint: 'Available to the Worker as env at runtime.',
        varsNotice:
          'The next CLI deploy replaces plain variables with the vars in the project config (keep_vars is ignored); secrets are kept.',
      },
      global: { components: { UiBanner, UiButton, UiIcon } },
    })

    expect(wrapper.text()).toContain('Runtime variables')
    expect(wrapper.text()).toContain('Available to the Worker as env at runtime.')
    expect(wrapper.get('.vars-notice').text()).toContain(
      'The next CLI deploy replaces plain variables with the vars in the project config (keep_vars is ignored); secrets are kept.'
    )
    expect(wrapper.text()).not.toContain('Environment variables')
    wrapper.unmount()
  })
})

describe('EnvVarsSecrets dirty state', () => {
  it('tracks inline variable input and reverted edits', async () => {
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [{ key: 'TOKEN', value: 'one' }], secretKeys: [] },
      global: { components: { UiButton, UiIcon } },
    })
    await flushPromises()
    expect(dirtyGuardActive.value).toBe(false)

    await inputByLabel(wrapper, 'Variable value').setValue('draft')
    expect(dirtyGuardActive.value).toBe(true)
    await inputByLabel(wrapper, 'Variable value').setValue('')
    expect(dirtyGuardActive.value).toBe(false)

    await buttonByText(wrapper, 'Edit').trigger('click')
    expect(dirtyGuardActive.value).toBe(false)
    await inputByLabel(wrapper, 'New value for TOKEN').setValue('two')
    expect(dirtyGuardActive.value).toBe(true)
    await inputByLabel(wrapper, 'New value for TOKEN').setValue('one')
    expect(dirtyGuardActive.value).toBe(false)
    wrapper.unmount()
    expect(dirtyGuardActive.value).toBe(false)
  })
})

describe('EnvVarsSecrets paste dialog', () => {
  it('confirms in an alert dialog before discarding pasted entries on Cancel', async () => {
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [], secretKeys: [] },
      global: { components: { UiButton, UiIcon } },
    })
    await flushPromises()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Paste .env')!
      .trigger('click')
    await nextTick()
    expect(dialogElement()).toBeTruthy()

    const textarea = dialogElement()!.querySelector('textarea')!
    textarea.value = 'TOKEN=secret'
    textarea.dispatchEvent(new Event('input'))
    await nextTick()
    dialogButton('Cancel')!.click()
    await nextTick()
    expect(alertDialogElement()?.textContent).toContain('Discard unsaved changes?')
    expect(alertDialogElement()?.textContent).toContain('pasted entries have not been saved')
    expect(dialogElement()).toBeTruthy()
    expect(dialogElement()!.querySelector('textarea')!.value).toBe('TOKEN=secret')

    alertDialogButton('Cancel')!.click()
    await nextTick()
    expect(alertDialogElement()).toBeNull()
    expect(dialogElement()!.querySelector('textarea')!.value).toBe('TOKEN=secret')

    dialogButton('Cancel')!.click()
    await nextTick()
    expect(alertDialogElement()).toBeTruthy()
    alertDialogButton('Discard entries')!.click()
    await nextTick()
    expect(alertDialogElement()).toBeNull()
    expect(dialogElement()).toBeNull()
    wrapper.unmount()
  })

  it('saves pasted entries with one batch request, not one per key', async () => {
    api.mockResolvedValue({ revision: 7 })
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [], secretKeys: [] },
      global: { components: { UiButton, UiIcon } },
    })
    await flushPromises()
    await openPaste(wrapper)
    dialogButton('Save entries')!.click()
    await flushPromises()
    await nextTick()
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith('/api/v1/x/vars', {
      method: 'PUT',
      body: {
        entries: [
          { key: 'A', value: '1' },
          { key: 'B', value: '2' },
        ],
      },
    })
    expect(dialogElement()).toBeNull()
    expect(wrapper.emitted('changed')).toHaveLength(1)
    wrapper.unmount()
  })

  it('keeps the pasted text for retry when the batch request fails', async () => {
    api.mockRejectedValue(new Error('boom'))
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [], secretKeys: [] },
      global: { components: { UiButton, UiIcon } },
    })
    await flushPromises()
    await openPaste(wrapper)
    dialogButton('Save entries')!.click()
    await flushPromises()
    await nextTick()
    expect(api).toHaveBeenCalledTimes(1)
    expect(dialogElement()).toBeTruthy()
    expect(dialogElement()!.querySelector('textarea')!.value).toBe('A=1\nB=2')
    expect(dialogElement()!.textContent).toContain('Failed: A, B')
    expect(wrapper.emitted('changed')).toBeUndefined()
    wrapper.unmount()
  })
})

describe('EnvVarsSecrets composing Enter and in-flight drafts', () => {
  it('ignores Enter while composing in the var editor, then saves on ordinary Enter', async () => {
    api.mockResolvedValue({ revision: 2 })
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [{ key: 'REGION', value: 'eu' }], secretKeys: [] },
      global: { components: { UiButton, UiIcon } },
    })
    await flushPromises()
    await buttonByText(wrapper, 'Edit').trigger('click')
    await nextTick()
    const input = inputByLabel(wrapper, 'New value for REGION')
    await input.setValue('partial')

    const composingEnter = dispatchKeydown(input.element, {
      key: 'Enter',
      isComposing: true,
    })
    await flushPromises()
    await nextTick()
    expect(api).not.toHaveBeenCalled()
    expect(composingEnter.defaultPrevented).toBe(false)
    expect(wrapper.find('input[aria-label="New value for REGION"]').exists()).toBe(true)
    expect((inputByLabel(wrapper, 'New value for REGION').element as HTMLInputElement).value).toBe(
      'partial'
    )

    // Escape while composing cancels the candidate, not the edit.
    dispatchKeydown(inputByLabel(wrapper, 'New value for REGION').element, {
      key: 'Escape',
      isComposing: true,
    })
    await nextTick()
    expect(wrapper.find('input[aria-label="New value for REGION"]').exists()).toBe(true)

    const enter = dispatchKeydown(inputByLabel(wrapper, 'New value for REGION').element, {
      key: 'Enter',
    })
    await flushPromises()
    await nextTick()
    expect(enter.defaultPrevented).toBe(true)
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith('/api/v1/x/vars/REGION', {
      method: 'PUT',
      body: { value: 'partial' },
    })
    expect(wrapper.find('input[aria-label="New value for REGION"]').exists()).toBe(false)

    // A keyCode-only Enter (virtual keyboards send key "Unidentified") saves.
    await buttonByText(wrapper, 'Edit').trigger('click')
    await nextTick()
    await inputByLabel(wrapper, 'New value for REGION').setValue('again')
    dispatchKeydown(inputByLabel(wrapper, 'New value for REGION').element, {
      key: 'Unidentified',
      keyCode: 13,
    })
    await flushPromises()
    await nextTick()
    expect(api).toHaveBeenCalledTimes(2)
    expect(api).toHaveBeenLastCalledWith('/api/v1/x/vars/REGION', {
      method: 'PUT',
      body: { value: 'again' },
    })
    expect(wrapper.find('input[aria-label="New value for REGION"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('ignores Enter while composing in the secret editor, then saves on ordinary Enter', async () => {
    api.mockResolvedValue({ revision: 2 })
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [], secretKeys: ['API_SECRET'] },
      global: { components: { UiButton, UiIcon } },
    })
    await flushPromises()
    await buttonByText(wrapper, 'Replace').trigger('click')
    await nextTick()
    const input = inputByLabel(wrapper, 'New value for secret API_SECRET')
    await input.setValue('partial-secret')

    const composingEnter = dispatchKeydown(input.element, {
      key: 'Enter',
      isComposing: true,
    })
    await flushPromises()
    await nextTick()
    expect(api).not.toHaveBeenCalled()
    expect(composingEnter.defaultPrevented).toBe(false)
    expect(
      (inputByLabel(wrapper, 'New value for secret API_SECRET').element as HTMLInputElement).value
    ).toBe('partial-secret')

    // Escape while composing cancels the candidate, not the edit.
    dispatchKeydown(inputByLabel(wrapper, 'New value for secret API_SECRET').element, {
      key: 'Escape',
      isComposing: true,
    })
    await nextTick()
    expect(wrapper.find('input[aria-label="New value for secret API_SECRET"]').exists()).toBe(true)

    dispatchKeydown(inputByLabel(wrapper, 'New value for secret API_SECRET').element, {
      key: 'Enter',
    })
    await flushPromises()
    await nextTick()
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith('/api/v1/x/secrets/API_SECRET', {
      method: 'PUT',
      body: { value: 'partial-secret' },
    })
    expect(wrapper.find('input[aria-label="New value for secret API_SECRET"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('preserves a newer var draft typed while the add request is in flight', async () => {
    const resolveApi = deferredApi()
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [], secretKeys: [] },
      global: { components: { UiButton, UiIcon } },
    })
    await flushPromises()
    await inputByLabel(wrapper, 'Variable name').setValue('FIRST')
    await inputByLabel(wrapper, 'Variable value').setValue('val')
    await submitFormContaining(wrapper, 'Variable name')
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith('/api/v1/x/vars/FIRST', {
      method: 'PUT',
      body: { value: 'val' },
    })

    await inputByLabel(wrapper, 'Variable name').setValue('SECOND')
    await inputByLabel(wrapper, 'Variable value').setValue('draft')
    resolveApi()
    await flushPromises()
    await nextTick()
    expect((inputByLabel(wrapper, 'Variable name').element as HTMLInputElement).value).toBe(
      'SECOND'
    )
    expect((inputByLabel(wrapper, 'Variable value').element as HTMLInputElement).value).toBe(
      'draft'
    )
    expect(api).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('changed')).toHaveLength(1)
    wrapper.unmount()
  })

  it('preserves a newer secret draft typed while the add request is in flight', async () => {
    const resolveApi = deferredApi()
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [], secretKeys: [] },
      global: { components: { UiButton, UiIcon } },
    })
    await flushPromises()
    await inputByLabel(wrapper, 'Secret name').setValue('FIRST_SECRET')
    await inputByLabel(wrapper, 'Secret value').setValue('first-value')
    await submitFormContaining(wrapper, 'Secret name')
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith('/api/v1/x/secrets/FIRST_SECRET', {
      method: 'PUT',
      body: { value: 'first-value' },
    })

    await inputByLabel(wrapper, 'Secret name').setValue('SECOND_SECRET')
    await inputByLabel(wrapper, 'Secret value').setValue('draft-value')
    resolveApi()
    await flushPromises()
    await nextTick()
    expect((inputByLabel(wrapper, 'Secret name').element as HTMLInputElement).value).toBe(
      'SECOND_SECRET'
    )
    expect((inputByLabel(wrapper, 'Secret value').element as HTMLInputElement).value).toBe(
      'draft-value'
    )
    expect(api).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('changed')).toHaveLength(1)
    wrapper.unmount()
  })

  it('preserves the mount-as-file choice changed while the secret add is in flight', async () => {
    const resolveApi = deferredApi()
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [], secretKeys: [], fileSecrets: true },
      global: { components: { UiButton, UiIcon } },
    })
    await flushPromises()
    await inputByLabel(wrapper, 'Secret name').setValue('FILE_SECRET')
    await inputByLabel(wrapper, 'Secret value').setValue('file-value')
    const mountAsFile = wrapper.get('input[aria-label="Mount as file"]')
    await mountAsFile.setValue(true)
    await submitFormContaining(wrapper, 'Secret name')
    await nextTick()
    expect(api).toHaveBeenCalledWith('/api/v1/x/secrets/FILE_SECRET', {
      method: 'PUT',
      body: { value: 'file-value', asFile: true },
    })

    // Untick while pending: the success must not reset the newer choice,
    // and must not clear the (unchanged) key/value either.
    await mountAsFile.setValue(false)
    resolveApi()
    await flushPromises()
    await nextTick()
    expect((inputByLabel(wrapper, 'Secret name').element as HTMLInputElement).value).toBe(
      'FILE_SECRET'
    )
    expect((mountAsFile.element as HTMLInputElement).checked).toBe(false)
    expect(wrapper.emitted('changed')).toHaveLength(1)
    wrapper.unmount()
  })

  it('clears the add drafts on success when they were not edited in flight', async () => {
    api.mockResolvedValue({ revision: 3 })
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [], secretKeys: [] },
      global: { components: { UiButton, UiIcon } },
    })
    await flushPromises()
    await inputByLabel(wrapper, 'Variable name').setValue('ONLY')
    await inputByLabel(wrapper, 'Variable value').setValue('one')
    await submitFormContaining(wrapper, 'Variable name')
    await flushPromises()
    await nextTick()
    expect((inputByLabel(wrapper, 'Variable name').element as HTMLInputElement).value).toBe('')
    expect((inputByLabel(wrapper, 'Variable value').element as HTMLInputElement).value).toBe('')

    await inputByLabel(wrapper, 'Secret name').setValue('ONLY_SECRET')
    await inputByLabel(wrapper, 'Secret value').setValue('hidden')
    await submitFormContaining(wrapper, 'Secret name')
    await flushPromises()
    await nextTick()
    expect((inputByLabel(wrapper, 'Secret name').element as HTMLInputElement).value).toBe('')
    expect((inputByLabel(wrapper, 'Secret value').element as HTMLInputElement).value).toBe('')
    wrapper.unmount()
  })

  it('keeps the var editor open with a newer draft when a save resolves late', async () => {
    const resolveApi = deferredApi()
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [{ key: 'REGION', value: 'eu' }], secretKeys: [] },
      global: { components: { UiButton, UiIcon } },
    })
    await flushPromises()
    await buttonByText(wrapper, 'Edit').trigger('click')
    await nextTick()
    await inputByLabel(wrapper, 'New value for REGION').setValue('us-east')
    await buttonByText(wrapper, 'Save').trigger('click')
    await nextTick()
    expect(api).toHaveBeenCalledWith('/api/v1/x/vars/REGION', {
      method: 'PUT',
      body: { value: 'us-east' },
    })

    await inputByLabel(wrapper, 'New value for REGION').setValue('eu-west-draft')
    resolveApi()
    await flushPromises()
    await nextTick()
    expect((inputByLabel(wrapper, 'New value for REGION').element as HTMLInputElement).value).toBe(
      'eu-west-draft'
    )
    expect(wrapper.emitted('changed')).toHaveLength(1)
    wrapper.unmount()
  })

  it('keeps the secret editor open with a newer draft when a save resolves late', async () => {
    const resolveApi = deferredApi()
    const wrapper = mount(EnvVarsSecrets, {
      props: { path: '/api/v1/x', vars: [], secretKeys: ['API_SECRET'] },
      global: { components: { UiButton, UiIcon } },
    })
    await flushPromises()
    await buttonByText(wrapper, 'Replace').trigger('click')
    await nextTick()
    await inputByLabel(wrapper, 'New value for secret API_SECRET').setValue('rotated-1')
    await buttonByText(wrapper, 'Save').trigger('click')
    await nextTick()
    expect(api).toHaveBeenCalledWith('/api/v1/x/secrets/API_SECRET', {
      method: 'PUT',
      body: { value: 'rotated-1' },
    })

    await inputByLabel(wrapper, 'New value for secret API_SECRET').setValue('rotated-2-draft')
    resolveApi()
    await flushPromises()
    await nextTick()
    expect(
      (inputByLabel(wrapper, 'New value for secret API_SECRET').element as HTMLInputElement).value
    ).toBe('rotated-2-draft')
    expect(wrapper.emitted('changed')).toHaveLength(1)
    wrapper.unmount()
  })
})
