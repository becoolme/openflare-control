import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref, watch } from 'vue'
import { it, vi, expect, afterEach } from 'vitest'
import RuntimeSettings from '~/components/RuntimeSettings.vue'
import { useAction } from '~/composables/useAction'

afterEach(() => vi.unstubAllGlobals())
it('loads only for administrators and saves a revision without resending a stored password', async () => {
  const principal = ref({ kind: 'member' })
  const api = vi.fn().mockResolvedValue({
    groups: [
      {
        id: 'smtp',
        title: 'Outgoing mail',
        revision: 4,
        fields: [
          { key: 'from', label: 'From', kind: 'text', value: 'old@example.org' },
          { key: 'port', label: 'Port', kind: 'number', value: 587, min: 1, max: 65535, step: 1 },
          { key: 'pass', label: 'Password', kind: 'password', configured: true },
        ],
      },
    ],
  })
  for (const [key, value] of Object.entries({
    ref,
    watch,
    computed,
    useAction,
    consoleApi: api,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useConsoleAuth: () => ({ principal, legacyBasicAuth: ref(false) }),
  }))
    vi.stubGlobal(key, value)
  const wrapper = mount(RuntimeSettings, { global: { stubs: { UiButton: true } } })
  expect(api).not.toHaveBeenCalled()
  principal.value = { kind: 'admin' }
  await flushPromises()
  const port = wrapper.get('input[type="number"]')
  expect(port.attributes('aria-describedby')).toBe('runtime-setting-smtp-port-help')
  expect(wrapper.get('#runtime-setting-smtp-port-help').text()).toContain('SMTP server port')
  expect(wrapper.get('#runtime-setting-smtp-port-help').text()).toContain('Allowed range: 1–65535')
  await wrapper.get('input[type="text"]').setValue('new@example.org')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api).toHaveBeenLastCalledWith('/api/v1/system/settings', {
    method: 'PUT',
    body: { group: 'smtp', revision: 4, changes: { from: 'new@example.org' } },
  })
  wrapper.unmount()
})

it('separates a trailing unit from the server label and links it to the field help', async () => {
  const principal = ref({ kind: 'admin' as const })
  const api = vi.fn().mockResolvedValue({
    groups: [
      {
        id: 'sessions',
        title: 'Console sessions',
        revision: 1,
        fields: [
          {
            key: 'idle',
            label: 'Idle timeout (seconds)',
            kind: 'number',
            value: 300,
            min: 300,
            max: 2592000,
            step: 1,
          },
        ],
      },
    ],
  })
  for (const [key, value] of Object.entries({
    ref,
    watch,
    computed,
    useAction,
    consoleApi: api,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useConsoleAuth: () => ({ principal, legacyBasicAuth: ref(false) }),
  }))
    vi.stubGlobal(key, value)
  const wrapper = mount(RuntimeSettings, { global: { stubs: { UiButton: true } } })
  await flushPromises()

  expect(wrapper.text()).toContain('Idle timeout')
  expect(wrapper.get('.setting-unit').text()).toBe('seconds')
  expect(wrapper.get('.setting-help').text()).toContain('inactivity')
  expect(wrapper.get('.setting-help').text()).toContain('Allowed range: 300–2592000 seconds')
  expect(wrapper.get('input').attributes('aria-describedby')).toBe(
    'runtime-setting-sessions-idle-help'
  )
  wrapper.unmount()
})

it('omits help for a server field the console does not know yet', async () => {
  const principal = ref({ kind: 'admin' as const })
  const api = vi.fn().mockResolvedValue({
    groups: [
      {
        id: 'smtp',
        title: 'Outgoing mail',
        revision: 1,
        fields: [{ key: 'futureField', label: 'Future field', kind: 'text', value: '' }],
      },
    ],
  })
  for (const [key, value] of Object.entries({
    ref,
    watch,
    computed,
    useAction,
    consoleApi: api,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useConsoleAuth: () => ({ principal, legacyBasicAuth: ref(false) }),
  }))
    vi.stubGlobal(key, value)
  const wrapper = mount(RuntimeSettings, { global: { stubs: { UiButton: true } } })
  await flushPromises()

  expect(wrapper.find('.setting-help').exists()).toBe(false)
  expect(wrapper.text()).not.toContain('runtimeSettings.help.smtp.futureField')
  expect(wrapper.get('input').attributes('aria-describedby')).toBeUndefined()
  wrapper.unmount()
})
