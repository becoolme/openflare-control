import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import UiButton from '~/components/ui/Button.vue'
import TopBar from '~/components/shell/TopBar.vue'

/**
 * The top bar sign-out button must not report success when the sign-out
 * request fails (see useConsoleAuth.signOut): the session is still valid,
 * so the failure is surfaced and the button becomes usable again for a
 * retry instead of the browser pretending to be signed out.
 */

const signOutMock = vi.fn()
const toastErr = vi.fn()
const principal = ref<{ kind: 'admin' | 'member'; login: string } | null>({
  kind: 'admin',
  login: 'admin',
})
const stateStore = new Map<string, ReturnType<typeof ref>>()

vi.mock('vue-router', async (original) => ({
  ...(await original<typeof import('vue-router')>()),
  useRouter: () => ({ push: vi.fn() }),
}))

vi.stubGlobal('useState', (key: string, init: () => unknown) => {
  if (!stateStore.has(key)) stateStore.set(key, ref(init()))
  return stateStore.get(key)
})
vi.stubGlobal('useCellSelection', () => ({
  cells: ref([]),
  cellId: ref<string | null>(null),
  activeCell: ref(''),
  refresh: vi.fn(),
}))
vi.stubGlobal('useTeamSelection', () => ({
  teams: ref([]),
  teamId: ref<string | null>(null),
  refresh: vi.fn(),
}))
vi.stubGlobal('useConsoleAuth', () => ({
  principal,
  refresh: vi.fn(async () => {}),
  signOut: signOutMock,
}))
vi.stubGlobal('useTheme', () => ({ theme: ref('dark'), toggleTheme: vi.fn() }))
vi.stubGlobal('useToasts', () => ({ err: toastErr, ok: vi.fn() }))
vi.stubGlobal(
  'consoleApi',
  vi.fn(async () => ({ workers: [] }))
)

const mountTopBar = () =>
  mount(TopBar, {
    props: { crumbs: [] },
    global: { components: { UiButton }, stubs: { teleport: true } },
  })

beforeEach(() => {
  signOutMock.mockReset()
  toastErr.mockReset()
  principal.value = { kind: 'admin', login: 'admin' }
})

describe('ShellTopBar sign-out', () => {
  it('surfaces a failed sign-out and re-enables the button for a retry', async () => {
    signOutMock.mockResolvedValue(false)
    const bar = mountTopBar()
    await flushPromises()
    const button = bar.get('[data-test="sign-out"]')
    expect(button.text()).toContain('Sign out')

    await button.trigger('click')
    await flushPromises()

    expect(signOutMock).toHaveBeenCalledTimes(1)
    expect(toastErr).toHaveBeenCalledWith(
      'Sign-out failed. You are still signed in — check your connection and try again.'
    )
    // Still presented as signed in, and the button can be clicked again.
    expect(bar.get('[data-test="account"]').text()).toContain('admin')
    expect(button.attributes('disabled')).toBeUndefined()
    expect(button.attributes('aria-busy')).toBeUndefined()
  })

  it('stays quiet when the sign-out is confirmed', async () => {
    signOutMock.mockResolvedValue(true)
    const bar = mountTopBar()
    await flushPromises()

    await bar.get('[data-test="sign-out"]').trigger('click')
    await flushPromises()

    expect(signOutMock).toHaveBeenCalledTimes(1)
    expect(toastErr).not.toHaveBeenCalled()
  })
})
