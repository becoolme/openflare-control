import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref, watch } from 'vue'
import { it, vi, expect, afterEach } from 'vitest'
import RuntimeSettings from '~/components/RuntimeSettings.vue'
import { useAction } from '~/composables/useAction'
import { useI18n } from '~/composables/useI18n'
import { zhCN } from '~/locales/zh-CN'

afterEach(() => {
  vi.unstubAllGlobals()
  useI18n().setLocale('en')
})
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
  expect(port.attributes('aria-describedby')).toBe('runtime-setting-smtp-port-hint')
  expect(wrapper.get('#runtime-setting-smtp-port-hint').text()).toContain('SMTP server port')
  expect(wrapper.get('#runtime-setting-smtp-port-hint').text()).toContain('Allowed range: 1–65535')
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
  expect(wrapper.get('.rs-unit').text()).toBe('seconds')
  expect(wrapper.get('.ui-field-hint').text()).toContain('inactivity')
  expect(wrapper.get('.ui-field-hint').text()).toContain('Allowed range: 300–2592000 seconds')
  expect(wrapper.get('input').attributes('aria-describedby')).toBe(
    'runtime-setting-sessions-idle-hint'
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

  expect(wrapper.find('.ui-field-hint').exists()).toBe(false)
  expect(wrapper.text()).not.toContain('runtimeSettings.help.smtp.futureField')
  expect(wrapper.get('input').attributes('aria-describedby')).toBeUndefined()
  wrapper.unmount()
})

it('renders server labels from the catalog while saving the raw option value', async () => {
  useI18n().setLocale('zh-CN')
  const principal = ref({ kind: 'admin' as const })
  const api = vi.fn().mockResolvedValue({
    groups: [
      {
        id: 'privacy',
        title: 'Log privacy',
        revision: 2,
        fields: [
          {
            key: 'clientIpMode',
            label: 'Client IP',
            kind: 'select',
            value: 'full',
            options: ['full', 'truncate', 'off'],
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

  expect(wrapper.get('[role="tab"]').text()).toBe(zhCN['runtimeSettings.group.privacy'])
  expect(wrapper.get('label[for="runtime-setting-privacy-clientIpMode"]').text()).toContain(
    zhCN['runtimeSettings.field.privacy.clientIpMode']
  )
  const mode = wrapper.get('#runtime-setting-privacy-clientIpMode')
  expect(mode.findAll('option').map((option) => option.text())).toEqual([
    zhCN['runtimeSettings.option.privacy.clientIpMode.full'],
    zhCN['runtimeSettings.option.privacy.clientIpMode.truncate'],
    zhCN['runtimeSettings.option.privacy.clientIpMode.off'],
  ])
  await mode.setValue('truncate')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api).toHaveBeenLastCalledWith('/api/v1/system/settings', {
    method: 'PUT',
    body: { group: 'privacy', revision: 2, changes: { clientIpMode: 'truncate' } },
  })
  wrapper.unmount()
})

it('shows only the fields of the chosen mail sending method', async () => {
  useI18n().setLocale('en')
  const principal = ref({ kind: 'admin' as const })
  const api = vi.fn().mockResolvedValue({
    groups: [
      {
        id: 'smtp',
        title: 'Outgoing mail',
        revision: 1,
        fields: [
          { key: 'enabled', label: 'Enable outgoing mail', kind: 'checkbox', value: true },
          {
            key: 'provider',
            label: 'Sending method',
            kind: 'select',
            value: 'smtp',
            options: ['smtp', 'cloudflare'],
          },
          { key: 'from', label: 'From', kind: 'text', value: 'ops@example.com' },
          { key: 'host', label: 'Host', kind: 'text', value: 'mail.example.com' },
          { key: 'pass', label: 'Password', kind: 'password', configured: true },
          { key: 'accountId', label: 'Cloudflare account ID', kind: 'text', value: '' },
          { key: 'apiToken', label: 'Cloudflare API token', kind: 'password', configured: false },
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

  const shown = () => wrapper.findAll('[data-setting]').map((row) => row.attributes('data-setting'))
  expect(shown()).toEqual(['enabled', 'provider', 'from', 'host', 'pass'])
  const provider = wrapper.get('#runtime-setting-smtp-provider')
  expect(provider.findAll('option').map((option) => option.text())).toEqual([
    'SMTP relay',
    'Cloudflare Email Sending (API)',
  ])
  await provider.setValue('cloudflare')
  expect(shown()).toEqual(['enabled', 'provider', 'from', 'accountId', 'apiToken'])
  await wrapper.get('#runtime-setting-smtp-accountId').setValue('f'.repeat(32))
  await wrapper.get('#runtime-setting-smtp-apiToken').setValue('cf-token')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api).toHaveBeenLastCalledWith('/api/v1/system/settings', {
    method: 'PUT',
    body: {
      group: 'smtp',
      revision: 1,
      changes: { provider: 'cloudflare', accountId: 'f'.repeat(32), apiToken: 'cf-token' },
    },
  })
  wrapper.unmount()
})
