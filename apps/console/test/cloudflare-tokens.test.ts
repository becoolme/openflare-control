import { mount, flushPromises } from '@vue/test-utils'
import { ref, watch, computed } from 'vue'
import { it, expect, vi, afterEach } from 'vitest'
import CloudflareTokens from '~/components/CloudflareTokens.vue'
import Button from '~/components/ui/Button.vue'

afterEach(() => vi.unstubAllGlobals())
it('offers automatic DNS without a token, posts once and clears the secret across teams', async () => {
  for (const [k, v] of Object.entries({ ref, watch, computed })) vi.stubGlobal(k, v)
  vi.stubGlobal('useConsoleAuth', () => ({
    principal: ref({ kind: 'admin' }),
    legacyBasicAuth: ref(false),
  }))
  vi.stubGlobal('useAction', () => ({
    pending: ref(false),
    error: ref(null),
    run: (fn: () => unknown) => fn(),
  }))
  const api = vi
    .fn()
    .mockResolvedValueOnce({ tokens: [] })
    .mockResolvedValueOnce({ id: 'id' })
    .mockResolvedValueOnce({ tokens: [{ name: 'primary', id: 'id' }] })
    .mockResolvedValue({ tokens: [] })
  vi.stubGlobal('consoleApi', api)
  const w = mount(CloudflareTokens, {
    props: { team: 'alpha' },
    global: { components: { UiButton: Button } },
  })
  await flushPromises()
  expect(w.text()).toContain('Connect Cloudflare')
  await w.get('button.lnk').trigger('click')
  await w.get('input:not([type=password])').setValue('primary')
  await w.get('input[type=password]').setValue('secret-test-key')
  await w.get('form').trigger('submit')
  await flushPromises()
  expect(api).toHaveBeenNthCalledWith(2, '/api/v1/teams/alpha/cloudflare-tokens', {
    method: 'POST',
    body: { name: 'primary', token: 'secret-test-key' },
  })
  expect(w.text()).toContain('primary')
  expect((w.get('input[type=password]').element as HTMLInputElement).value).toBe('')
  await w.setProps({ team: 'beta' })
  await flushPromises()
  expect(w.text()).not.toContain('primary')
  expect(api).toHaveBeenLastCalledWith('/api/v1/teams/beta/cloudflare-tokens')
  w.unmount()
})

it('treats a half-entered token as context-sensitive unsaved work', async () => {
  const { contextDirtyGuardActive, dirtyGuardActive } = await import('~/composables/useDirtyGuard')
  for (const [k, v] of Object.entries({ ref, watch, computed })) vi.stubGlobal(k, v)
  vi.stubGlobal('useConsoleAuth', () => ({
    principal: ref({ kind: 'admin' }),
    legacyBasicAuth: ref(false),
  }))
  vi.stubGlobal('useAction', () => ({
    pending: ref(false),
    error: ref(null),
    run: (fn: () => unknown) => fn(),
  }))
  vi.stubGlobal('consoleApi', vi.fn().mockResolvedValue({ tokens: [] }))
  const w = mount(CloudflareTokens, {
    props: { team: 'alpha', manage: true },
    global: { components: { UiButton: Button } },
  })
  await flushPromises()
  expect(dirtyGuardActive.value).toBe(false)
  await w.get('input:not([type=password])').setValue('primary')
  expect(dirtyGuardActive.value).toBe(true)
  // A team switch remounts this form keyed by team, so the input really is
  // discarded by a context switch and must be part of that guard too.
  expect(contextDirtyGuardActive.value).toBe(true)
  w.unmount()
  expect(dirtyGuardActive.value).toBe(false)
})

it('states what stops working before disconnecting a Cloudflare token', async () => {
  for (const [k, v] of Object.entries({ ref, watch, computed })) vi.stubGlobal(k, v)
  vi.stubGlobal('useConsoleAuth', () => ({
    principal: ref({ kind: 'admin' }),
    legacyBasicAuth: ref(false),
  }))
  vi.stubGlobal('useAction', () => ({
    pending: ref(false),
    error: ref(null),
    run: (fn: () => unknown) => fn(),
  }))
  const api = vi
    .fn()
    .mockResolvedValueOnce({ tokens: [{ id: 't1', name: 'primary' }] })
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ tokens: [] })
  vi.stubGlobal('consoleApi', api)
  const w = mount(CloudflareTokens, {
    props: { team: 'alpha', manage: true },
    global: { components: { UiButton: Button } },
  })
  await flushPromises()

  const button = (text: string) => w.findAll('button').find((b) => b.text() === text)!
  await button('Disconnect').trigger('click')
  expect(api).toHaveBeenCalledTimes(1)
  expect(w.text()).toContain(
    'Disconnect primary? Automatic Cloudflare DNS record creation stops for this team'
  )
  expect(w.text()).toContain('Existing DNS records in Cloudflare are kept.')

  await button('Cancel').trigger('click')
  expect(w.text()).not.toContain('Automatic Cloudflare DNS record creation stops')
  expect(api).toHaveBeenCalledTimes(1)

  await button('Disconnect').trigger('click')
  await button('Confirm disconnect').trigger('click')
  await flushPromises()
  expect(api).toHaveBeenNthCalledWith(2, '/api/v1/teams/alpha/cloudflare-tokens/t1', {
    method: 'DELETE',
  })
  expect(w.text()).not.toContain('primary')
  w.unmount()
})
