import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiField from '~/components/ui/Field.vue'
import UiFormActions from '~/components/ui/FormActions.vue'
import UiFormGrid from '~/components/ui/FormGrid.vue'

// Nuxt auto-imports that useAction relies on.
vi.stubGlobal('ref', ref)
vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))

const api = vi.fn()
const enrollmentRequired = ref(false)
const principal = ref<{ kind: 'admin' | 'member'; login: string } | null>(null)

vi.mock('~/composables/useConsoleApi', async (original) => ({
  ...(await original<typeof import('~/composables/useConsoleApi')>()),
  consoleApi: (...args: unknown[]) => api(...args),
}))
vi.mock('~/composables/useConsoleAuth', async (original) => ({
  ...(await original<typeof import('~/composables/useConsoleAuth')>()),
  useConsoleAuth: () => ({
    principal,
    enrollmentRequired,
    legacyBasicAuth: ref(false),
    refresh: async () => {},
  }),
}))

const { ConsoleApiError } = await import('~/composables/useConsoleApi')
const SecurityProfile = (await import('~/components/SecurityProfile.vue')).default
const SecurityMemberKeyPolicy = (await import('~/components/SecurityMemberKeyPolicy.vue')).default

const global = {
  components: {
    UiBadge,
    UiButton,
    UiErrorInline,
    UiErrorState,
    UiField,
    UiFormActions,
    UiFormGrid,
  },
  stubs: { UiIcon: true, UiSkeleton: true },
}
const calls = (method: string) =>
  api.mock.calls.filter(([, options]) => (options?.method ?? 'GET') === method)

beforeEach(() => {
  api.mockReset()
  enrollmentRequired.value = false
  principal.value = { kind: 'admin', login: 'admin' }
})

describe('SecurityProfile', () => {
  const profile = {
    login: 'sam',
    email: 'sam@example.com',
    displayName: 'Sam',
    hasPassword: true,
  }
  async function mountProfile(over: Partial<typeof profile> = {}) {
    api.mockImplementation(
      async (path: string, options: { method?: string; body?: Record<string, unknown> } = {}) => {
        if (path === '/api/v1/auth/password') return { changed: true, sessionsRevoked: 2 }
        const { currentPassword: _proof, ...changes } = options.body ?? {}
        return { ...profile, ...over, ...changes }
      }
    )
    const wrapper = mount(SecurityProfile, { global, attachTo: document.body })
    await flushPromises()
    return wrapper
  }

  it('saves a new display name without asking for the password', async () => {
    const wrapper = await mountProfile()
    expect(wrapper.get('[data-test="profile-save"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[name="profile-display-name"]').setValue('Samantha')
    expect(wrapper.find('[name="profile-current-password"]').exists()).toBe(false)
    await wrapper.get('[data-test="profile-form"]').trigger('submit')
    await flushPromises()
    expect(calls('PATCH')).toEqual([
      ['/api/v1/auth/profile', { method: 'PATCH', body: { displayName: 'Samantha' } }],
    ])
    expect(wrapper.get('[data-test="profile-save"]').attributes('disabled')).toBeDefined()
    wrapper.unmount()
  })

  it('needs the current password to change the email', async () => {
    const wrapper = await mountProfile()
    await wrapper.get('[name="profile-email"]').setValue('new@example.com')
    await wrapper.get('[data-test="profile-form"]').trigger('submit')
    expect(calls('PATCH')).toHaveLength(0)
    await wrapper.get('[name="profile-current-password"]').setValue('old secret')
    await wrapper.get('[data-test="profile-form"]').trigger('submit')
    await flushPromises()
    expect(calls('PATCH')[0]![1].body).toEqual({
      email: 'new@example.com',
      currentPassword: 'old secret',
    })
    wrapper.unmount()
  })

  it('changes the password and clears the fields', async () => {
    const wrapper = await mountProfile()
    const form = wrapper.get('[data-test="password-form"]')
    await wrapper.get('[name="current-password"]').setValue('old secret')
    await wrapper.get('[name="new-password"]').setValue('orbit-lantern-quartz-82')
    await wrapper.get('[name="confirm-password"]').setValue('different')
    await form.trigger('submit')
    expect(calls('POST')).toHaveLength(0)
    await wrapper.get('[name="confirm-password"]').setValue('orbit-lantern-quartz-82')
    await form.trigger('submit')
    await flushPromises()
    expect(calls('POST')).toEqual([
      [
        '/api/v1/auth/password',
        {
          method: 'POST',
          body: { currentPassword: 'old secret', newPassword: 'orbit-lantern-quartz-82' },
        },
      ],
    ])
    expect((wrapper.get('[name="new-password"]').element as HTMLInputElement).value).toBe('')
    expect(wrapper.emitted('passwordChanged')).toHaveLength(1)
    wrapper.unmount()
  })

  it('asks for the sign-in credential when the account has no password', async () => {
    const wrapper = await mountProfile({ hasPassword: false })
    expect(wrapper.text()).toContain('Set a password')
    expect(wrapper.text()).toContain('Current credential')
    wrapper.unmount()
  })

  it('says what a new password does to API keys, by role', async () => {
    const admin = await mountProfile()
    expect(admin.text()).toContain('API keys you created are revoked')
    admin.unmount()
    principal.value = { kind: 'member', login: 'sam' }
    const member = await mountProfile()
    expect(member.text()).toContain('Your API keys keep working')
    member.unmount()
  })

  it('waits until a required second factor is set up', async () => {
    enrollmentRequired.value = true
    const wrapper = await mountProfile()
    expect(api).not.toHaveBeenCalled()
    expect(wrapper.find('[data-test="security-profile"]').exists()).toBe(false)
    enrollmentRequired.value = false
    await flushPromises()
    expect(wrapper.find('[data-test="profile-form"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('stays hidden when the session has no user record', async () => {
    api.mockRejectedValue(new ConsoleApiError(404, 'User not found', 'OF_USER_NOT_FOUND'))
    const wrapper = mount(SecurityProfile, { global })
    await flushPromises()
    expect(wrapper.find('[data-test="security-profile"]').exists()).toBe(false)
  })
})

describe('SecurityMemberKeyPolicy', () => {
  const policy = {
    enabled: true,
    maxExpiryDays: 90,
    maxKeysPerMember: 10,
    updatedAt: null,
    updatedBy: null,
  }
  const key = {
    id: 'key_1',
    login: 'sam',
    label: 'ci',
    prefix: 'ofp_abc',
    scopes: ['*'],
    teams: null,
    expiresAt: '2027-01-01T00:00:00.000Z',
    revokedAt: null as string | null,
    lastUsedAt: null,
  }
  async function mountPolicy() {
    let current = { ...key }
    api.mockImplementation(
      async (path: string, options: { method?: string; body?: Record<string, unknown> } = {}) => {
        if (path.endsWith('/policy')) return { policy: { ...policy, ...options.body } }
        if (options.method === 'DELETE') {
          current = { ...current, revokedAt: '2026-12-29T00:00:00.000Z' }
          return { revoked: true }
        }
        return { keys: [current] }
      }
    )
    const wrapper = mount(SecurityMemberKeyPolicy, { global, attachTo: document.body })
    await flushPromises()
    return wrapper
  }

  it('saves only the changed limits and rejects values out of range', async () => {
    const wrapper = await mountPolicy()
    const save = () => wrapper.get('[data-test="member-keys-save"]')
    expect(save().attributes('disabled')).toBeDefined()
    await wrapper.get('[name="member-keys-max-expiry"]').setValue('4000')
    expect(save().attributes('disabled')).toBeDefined()
    await wrapper.get('[name="member-keys-max-expiry"]').setValue('30')
    await wrapper.get('[data-test="member-keys-enabled"]').setValue(false)
    expect(wrapper.text()).toContain('Existing member keys stop working')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(calls('PUT')).toEqual([
      [
        '/api/v1/member-api-keys/policy',
        { method: 'PUT', body: { enabled: false, maxExpiryDays: 30 } },
      ],
    ])
    wrapper.unmount()
  })

  it("revokes a member's key in two steps", async () => {
    const wrapper = await mountPolicy()
    await wrapper.get('[data-test="revoke-key"]').trigger('click')
    await flushPromises()
    expect(calls('DELETE')).toHaveLength(0)
    expect(document.activeElement?.getAttribute('data-test')).toBe('confirm-revoke-key')
    await wrapper.get('[data-test="confirm-revoke-key"]').trigger('click')
    await flushPromises()
    expect(calls('DELETE')[0]![0]).toBe('/api/v1/member-api-keys/key_1')
    expect(wrapper.text()).toContain('revoked')
    expect(wrapper.find('[data-test="revoke-key"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('reloads the list when the key was already revoked elsewhere', async () => {
    const wrapper = await mountPolicy()
    api.mockImplementation(async (_path: string, options: { method?: string } = {}) => {
      if (options.method === 'DELETE')
        throw new ConsoleApiError(404, 'Member API key not found or already revoked')
      return { keys: [{ ...key, revokedAt: '2026-12-29T00:00:00.000Z' }] }
    })
    await wrapper.get('[data-test="revoke-key"]').trigger('click')
    await wrapper.get('[data-test="confirm-revoke-key"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="revoke-key"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('is hidden from members and asks the plane for nothing', async () => {
    principal.value = { kind: 'member', login: 'sam' }
    const wrapper = await mountPolicy()
    expect(wrapper.find('[data-test="member-key-policy"]').exists()).toBe(false)
    expect(api).not.toHaveBeenCalled()
  })
})
