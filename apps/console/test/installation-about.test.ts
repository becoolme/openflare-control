import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref, watch } from 'vue'
import { it, vi, expect, afterEach } from 'vitest'
import Button from '~/components/ui/Button.vue'
import InstallationAbout from '~/components/InstallationAbout.vue'

const api = vi.fn()
const writeText = vi.fn()
vi.stubGlobal('ref', ref)
vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
vi.stubGlobal('navigator', { clipboard: { writeText }, language: 'en-US', languages: ['en-US'] })

afterEach(() => {
  api.mockReset()
  writeText.mockReset()
  vi.unstubAllGlobals()
  vi.stubGlobal('ref', ref)
  vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
  vi.stubGlobal('navigator', { clipboard: { writeText }, language: 'en-US', languages: ['en-US'] })
})

function mountAbout(principalKind: string) {
  const principal = ref({ kind: principalKind })
  vi.stubGlobal('watch', watch)
  vi.stubGlobal('computed', computed)
  vi.stubGlobal('consoleApi', api)
  vi.stubGlobal('useConsoleAuth', () => ({ principal, legacyBasicAuth: ref(false) }))
  return {
    principal,
    wrapper: mount(InstallationAbout, {
      global: { components: { UiButton: Button }, stubs: { UiIcon: true, UiSkeleton: true } },
    }),
  }
}

it('loads the identity for administrators only and copies the id', async () => {
  api.mockResolvedValue({
    id: 'inst_00000000-1111-4222-8333-444444444444',
    createdAt: '2026-01-02T03:04:05.000Z',
    version: 'v1.2.3',
  })
  const { principal, wrapper } = mountAbout('member')
  expect(api).not.toHaveBeenCalled()
  expect(wrapper.find('[data-test="installation-about"]').exists()).toBe(false)

  principal.value = { kind: 'admin' }
  await flushPromises()
  expect(api).toHaveBeenCalledTimes(1)
  expect(wrapper.get('[data-test="installation-id"]').text()).toBe(
    'inst_00000000-1111-4222-8333-444444444444'
  )
  await wrapper.get('[data-test="installation-id-copy"]').trigger('click')
  await flushPromises()
  expect(writeText).toHaveBeenCalledWith('inst_00000000-1111-4222-8333-444444444444')
  wrapper.unmount()
})

it('shows a retryable error when the first read fails', async () => {
  api.mockRejectedValueOnce(new Error('plane unreachable')).mockResolvedValue({
    id: 'inst_00000000-1111-4222-8333-444444444444',
    createdAt: '2026-01-02T03:04:05.000Z',
    version: null,
  })
  const { wrapper } = mountAbout('admin')
  await flushPromises()
  expect(wrapper.text()).toContain('plane unreachable')
  api.mockClear()
  await wrapper.get('[data-test="installation-about"] button').trigger('click')
  await flushPromises()
  expect(api).toHaveBeenCalledTimes(1)
  expect(wrapper.get('[data-test="installation-id"]').text()).toBe(
    'inst_00000000-1111-4222-8333-444444444444'
  )
  // A null release (source-tree development) renders the fallback, not "null".
  expect(wrapper.text()).toContain('\u2014')
  expect(wrapper.text()).not.toContain('null')
  wrapper.unmount()
})
