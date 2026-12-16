import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, ref } from 'vue'
import EnvVarsSecrets from '~/components/EnvVarsSecrets.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import { useAction } from '~/composables/useAction'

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

describe('EnvVarsSecrets paste dialog', () => {
  it('confirms before discarding pasted entries on Cancel', async () => {
    const confirmDialog = vi.fn().mockReturnValue(false)
    Object.defineProperty(window, 'confirm', {
      configurable: true,
      writable: true,
      value: confirmDialog,
    })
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
    expect(confirmDialog).toHaveBeenCalledWith('Discard the pasted entries?')
    expect(dialogElement()).toBeTruthy()
    expect(dialogElement()!.querySelector('textarea')!.value).toBe('TOKEN=secret')

    confirmDialog.mockReturnValue(true)
    dialogButton('Cancel')!.click()
    await nextTick()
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
