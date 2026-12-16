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
  await wrapper.get('input[type="text"]').setValue('new@example.org')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api).toHaveBeenLastCalledWith('/api/v1/system/settings', {
    method: 'PUT',
    body: { group: 'smtp', revision: 4, changes: { from: 'new@example.org' } },
  })
  wrapper.unmount()
})
