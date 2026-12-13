import { flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, ref, watch } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import Workspace from '~/pages/workspace.vue'

/**
 * The member workspace has its own sign-out button and no toast host, so a
 * failed sign-out (see useConsoleAuth.signOut) must be shown inline: the
 * session is still valid, the account stays presented as signed in, and the
 * button becomes usable again for a retry.
 */

const signOutMock = vi.fn()
const principal = ref<{ kind: 'admin' | 'member'; login: string } | null>({
  kind: 'member',
  login: 'member-1',
})

// The page uses Nuxt auto-imports for the Vue APIs as well.
vi.stubGlobal('ref', ref)
vi.stubGlobal('computed', computed)
vi.stubGlobal('onMounted', onMounted)
vi.stubGlobal('watch', watch)
vi.stubGlobal('definePageMeta', () => {})
vi.stubGlobal('useConsoleAuth', () => ({
  principal,
  refresh: vi.fn(async () => {}),
  signOut: signOutMock,
}))
vi.stubGlobal('useLazyAsyncData', () => ({
  data: ref({ workers: [], teams: [] }),
  error: ref(null),
  pending: ref(false),
  refresh: vi.fn(),
}))
vi.stubGlobal(
  'consoleApi',
  vi.fn(async () => ({ workers: [], teams: [] }))
)

const mountWorkspace = () => mount(Workspace, { global: { components: { UiBanner, UiButton } } })

beforeEach(() => {
  signOutMock.mockReset()
  principal.value = { kind: 'member', login: 'member-1' }
})

describe('member workspace sign-out', () => {
  it('shows the still-signed-in warning and re-enables the button after a failed sign-out', async () => {
    signOutMock.mockResolvedValue(false)
    const page = mountWorkspace()
    await flushPromises()
    const button = page.get('[data-test="sign-out"]')
    expect(page.find('[role="alert"]').exists()).toBe(false)

    await button.trigger('click')
    await flushPromises()

    expect(signOutMock).toHaveBeenCalledTimes(1)
    const alert = page.get('[role="alert"]')
    expect(alert.text()).toContain(
      'Sign-out failed. You are still signed in — check your connection and try again.'
    )
    expect(principal.value).not.toBeNull()
    expect(button.attributes('disabled')).toBeUndefined()
  })

  it('shows no warning when the sign-out is confirmed', async () => {
    signOutMock.mockResolvedValue(true)
    const page = mountWorkspace()
    await flushPromises()

    await page.get('[data-test="sign-out"]').trigger('click')
    await flushPromises()

    expect(signOutMock).toHaveBeenCalledTimes(1)
    expect(page.find('[role="alert"]').exists()).toBe(false)
  })
})
