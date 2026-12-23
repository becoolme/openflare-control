import { flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import I18nText from '~/components/I18nText.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import { requestStepUp, useStepUp, type StepUpChallenge } from '~/composables/useStepUp'
import { translate, useI18n } from '~/composables/useI18n'

const api = vi.fn()

vi.mock('~/composables/useConsoleApi', async (original) => ({
  ...(await original<typeof import('~/composables/useConsoleApi')>()),
  consoleApi: (...args: unknown[]) => api(...args),
}))
vi.mock('~/utils/passkeys', async (original) => ({
  ...(await original<typeof import('~/utils/passkeys')>()),
  passkeySupport: () => ({ ok: true }),
}))
vi.mock('~/composables/useConsoleAuth', async (original) => ({
  ...(await original<typeof import('~/composables/useConsoleAuth')>()),
  useConsoleAuth: () => ({
    principal: ref({ kind: 'member', login: 'alice' }),
    legacyBasicAuth: ref(false),
    enrollmentRequired: ref(false),
    loaded: ref(true),
    refresh: async () => {},
    signOut: async () => {},
  }),
}))

const StepUpDialog = (await import('~/components/StepUpDialog.vue')).default
const SecuritySessions = (await import('~/components/SecuritySessions.vue')).default

const global = {
  components: { I18nText, UiBadge, UiButton },
  stubs: { teleport: true, UiIcon: true, UiSkeleton: true },
}

const challenge: StepUpChallenge = {
  action: 'workers.delete',
  label: 'Delete a worker',
  methods: ['passkey', 'totp', 'recovery'],
  mode: 'always',
  resource: '/api/v1/cells/c1/teams/t1/workers/app',
  message: "Confirm it's you to delete a worker",
}

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    onMounted,
    consoleApi: api,
    useConsoleAuth: () => ({ legacyBasicAuth: ref(false), refresh: vi.fn() }),
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  const { current, cancel } = useStepUp()
  while (current.value) cancel()
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
})

describe('security copy localization', () => {
  it('renders the step-up dialog in Simplified Chinese', async () => {
    useI18n().setLocale('zh-CN')
    const dialog = mount(StepUpDialog, { global })
    void requestStepUp(challenge)
    await flushPromises()
    const text = dialog.text()
    expect(text).toContain(translate('zh-CN', 'stepUpDialog.title'))
    expect(text).toContain(
      translate('zh-CN', 'stepUpDialog.needsConfirmation', { action: '' }).replace(/[\u3002.]$/, '')
    )
    expect(dialog.get('[data-test="step-up-action"]').text()).toBe('Delete a worker')
    expect(dialog.get('[data-test="step-up-method-totp"]').text()).toBe(
      translate('zh-CN', 'twoFactor.authenticatorApp')
    )
    expect(dialog.get('[data-test="step-up-method-recovery"]').text()).toBe(
      translate('zh-CN', 'signIn.recoveryCode')
    )
    expect(dialog.get('[data-test="step-up-cancel"]').text()).toBe(
      translate('zh-CN', 'common.cancel')
    )
    expect(text).not.toContain("Confirm it's you")
  })

  it('renders the sessions table in Simplified Chinese and back in English', async () => {
    api.mockResolvedValue([
      {
        id: 's1',
        current: true,
        aal: 2,
        userAgent: null,
        ip: '1.2.3.4',
        createdAt: null,
        lastSeenAt: null,
        expiresAt: null,
        idleExpiresAt: null,
      },
    ])
    useI18n().setLocale('zh-CN')
    const wrapper = mount(SecuritySessions, { global })
    await flushPromises()
    const headers = wrapper.findAll('th').map((th) => th.text())
    expect(headers.slice(0, 4)).toEqual([
      translate('zh-CN', 'sessions.col.client'),
      translate('zh-CN', 'sessions.col.address'),
      translate('zh-CN', 'sessions.col.signedIn'),
      translate('zh-CN', 'sessions.col.lastActive'),
    ])
    expect(wrapper.text()).toContain(translate('zh-CN', 'sessions.title'))
    expect(wrapper.text()).toContain(translate('zh-CN', 'sessions.thisBrowser'))
    expect(wrapper.text()).toContain(translate('zh-CN', 'sessions.unknownClient'))
    expect(wrapper.get('[data-test="revoke-others"]').text()).toBe(
      translate('zh-CN', 'sessions.signOutOthers')
    )

    useI18n().setLocale('en')
    await flushPromises()
    expect(wrapper.get('[data-test="revoke-others"]').text()).toBe('Sign out other sessions')
  })
})
