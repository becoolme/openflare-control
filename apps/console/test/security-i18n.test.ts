import { flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import I18nText from '~/components/I18nText.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import { requestStepUp, useStepUp, type StepUpChallenge } from '~/composables/useStepUp'
import { useI18n } from '~/composables/useI18n'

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
    expect(text).toContain('确认是你本人')
    expect(text).toContain('需要第二验证因素确认')
    expect(dialog.get('[data-test="step-up-action"]').text()).toBe('Delete a worker')
    expect(dialog.get('[data-test="step-up-method-totp"]').text()).toBe('身份验证器应用')
    expect(dialog.get('[data-test="step-up-method-recovery"]').text()).toBe('恢复码')
    expect(dialog.get('[data-test="step-up-cancel"]').text()).toBe('取消')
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
    expect(headers.slice(0, 4)).toEqual(['客户端', '地址', '登录时间', '最近活动'])
    expect(wrapper.text()).toContain('登录会话')
    expect(wrapper.text()).toContain('当前浏览器')
    expect(wrapper.text()).toContain('未知客户端')
    expect(wrapper.get('[data-test="revoke-others"]').text()).toBe('登出其他会话')

    useI18n().setLocale('en')
    await flushPromises()
    expect(wrapper.get('[data-test="revoke-others"]').text()).toBe('Sign out other sessions')
  })
})
