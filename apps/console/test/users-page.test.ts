import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import UsersPage from '~/pages/users.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'

const { apiMock, toastOk, toastErr } = vi.hoisted(() => ({
  apiMock: vi.fn(),
  toastOk: vi.fn(),
  toastErr: vi.fn(),
}))

vi.mock('~/composables/useConsoleApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/composables/useConsoleApi')>()
  return { ...actual, consoleApi: apiMock }
})

vi.stubGlobal('definePageMeta', () => undefined)
vi.stubGlobal('ref', ref)
vi.stubGlobal('useToasts', () => ({ ok: toastOk, err: toastErr }))

const user = {
  login: 'member1',
  email: 'member@example.com',
  displayName: 'Member One',
  role: 'member',
  disabled: false,
  disabledAt: null,
  hasPassword: true,
  hasSecondFactor: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'admin',
  lastSignInAt: '2026-01-02T00:00:00.000Z',
  passwordUpdatedAt: null,
}

const invite = {
  id: 'inv_' + 'a'.repeat(24),
  email: 'new@example.com',
  platformRole: 'member',
  teamId: 'team-1',
  teamRole: 'viewer',
  status: 'pending',
  createdBy: 'admin',
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2027-01-01T00:00:00.000Z',
  acceptedBy: null,
  acceptedAt: null,
  revokedAt: null,
}

function inviteResult() {
  return {
    invite,
    token: 'ofi_' + 'c'.repeat(64),
    url: null,
    path: `/invite/${'ofi_' + 'c'.repeat(64)}`,
    emailSent: false,
  }
}

function resetResult() {
  return {
    login: 'member1',
    token: 'ofr_' + 'd'.repeat(64),
    url: null,
    path: `/reset-password/${'ofr_' + 'd'.repeat(64)}`,
    expiresAt: '2027-01-01T00:00:00.000Z',
  }
}

function installApi() {
  apiMock.mockImplementation(async (path: string, options: Record<string, unknown> = {}) => {
    if (path === '/api/v1/users' && !options.method) return { users: [user] }
    if (path === '/api/v1/invites' && !options.method) {
      return {
        invites: [
          invite,
          { ...invite, id: 'inv_' + 'b'.repeat(24), status: 'revoked', email: 'old@example.com' },
        ],
      }
    }
    if (path === '/api/v1/teams' && !options.method) {
      return { teams: [{ teamId: 'team-1', name: 'Core' }] }
    }
    if (path === '/api/v1/invites' && options.method === 'POST') return inviteResult()
    if (path === `/api/v1/invites/${invite.id}` && options.method === 'DELETE') {
      return { invite: { ...invite, status: 'revoked' } }
    }
    if (path === '/api/v1/users/member1/password-reset-link' && options.method === 'POST') {
      return resetResult()
    }
    throw new Error(`unexpected consoleApi: ${options.method ?? 'GET'} ${path}`)
  })
}

function storageValues(storage: Storage) {
  const values: string[] = []
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (key) values.push(key, storage.getItem(key) ?? '')
  }
  return values.join('\n')
}

async function mountPage() {
  const wrapper = mount(UsersPage, {
    global: {
      components: { UiBadge, UiButton, UiErrorState, UiErrorInline },
      stubs: { teleport: true },
    },
  })
  await flushPromises()
  return wrapper
}

describe('users administration page', () => {
  beforeEach(() => {
    apiMock.mockReset()
    toastOk.mockReset()
    toastErr.mockReset()
    installApi()
  })

  it('lists users and only the open invitations', async () => {
    const wrapper = await mountPage()
    expect(wrapper.text()).toContain('member1')
    expect(wrapper.text()).toContain('member@example.com')
    expect(wrapper.text()).toContain('new@example.com')
    expect(wrapper.text()).not.toContain('old@example.com')
    expect(wrapper.text()).toContain('Core · viewer')
    expect(wrapper.text()).toContain('1 open')
  })

  it('creates an invite and shows the returned link once without persisting it', async () => {
    const wrapper = await mountPage()
    await wrapper.get('[data-test="create-invite"]').trigger('click')
    await flushPromises()
    await wrapper.get('input[type="email"]').setValue('new@example.com')
    const selects = wrapper.findAll('select')
    await selects[1]!.setValue('team-1')
    await flushPromises()
    await wrapper.findAll('select')[2]!.setValue('deployer')
    await wrapper.get('form.dlg-body').trigger('submit')
    await flushPromises()

    const createCall = apiMock.mock.calls.find(
      ([path, options]) =>
        path === '/api/v1/invites' && ((options ?? {}) as { method?: string }).method === 'POST'
    )
    expect((createCall?.[1] as { body: unknown }).body).toEqual({
      email: 'new@example.com',
      platformRole: 'member',
      teamId: 'team-1',
      teamRole: 'deployer',
    })
    const secretInput = wrapper.get('[data-test="one-time-link"] input.users-link-input')
    const value = (secretInput.element as HTMLInputElement).value
    expect(value).toContain('/invite/ofi_')
    expect(value).toContain('c'.repeat(64))
    expect(toastOk).not.toHaveBeenCalled()
    // The secret lives only in the dialog input and the in-memory response;
    // no copy or success toast repeats it.
    for (const call of [...toastOk.mock.calls, ...toastErr.mock.calls]) {
      expect(String(call[0])).not.toContain('ofi_')
    }
    const stored = `${storageValues(localStorage)}${storageValues(sessionStorage)}`
    expect(stored).not.toContain('ofi_')
  })

  it('revokes an open invite through the admin API after a confirmation', async () => {
    const wrapper = await mountPage()
    const inviteSection = wrapper.get('[data-test="open-invites"]')
    const isDelete = () =>
      apiMock.mock.calls.some(
        ([path, options]) =>
          path === `/api/v1/invites/${invite.id}` &&
          ((options ?? {}) as { method?: string }).method === 'DELETE'
      )
    await inviteSection.get('[data-test="revoke-invite"]').trigger('click')
    await flushPromises()
    // The first press only arms the confirmation.
    expect(isDelete()).toBe(false)
    await inviteSection.get('[data-test="confirm-revoke-invite"]').trigger('click')
    await flushPromises()
    expect(
      apiMock.mock.calls.some(
        ([path, options]) =>
          path === `/api/v1/invites/${invite.id}` &&
          ((options ?? {}) as { method?: string }).method === 'DELETE'
      )
    ).toBe(true)
    expect(toastOk).toHaveBeenCalledWith('Invitation revoked')
  })

  it('issues a password-reset link for a user and presents it once', async () => {
    const wrapper = await mountPage()
    const usersSection = wrapper.get('[data-test="users-table"]')
    await usersSection.get('button').trigger('click')
    await flushPromises()
    expect(
      apiMock.mock.calls.some(
        ([path, options]) =>
          path === '/api/v1/users/member1/password-reset-link' &&
          ((options ?? {}) as { method?: string }).method === 'POST'
      )
    ).toBe(true)
    const value = (
      wrapper.get('[data-test="one-time-link"] input.users-link-input').element as HTMLInputElement
    ).value
    expect(value).toContain('/reset-password/ofr_')
    expect(value).toContain('d'.repeat(64))
  })

  it('keeps an invite creation failure inline in the dialog', async () => {
    apiMock.mockImplementation(async (path: string, options: Record<string, unknown> = {}) => {
      if (path === '/api/v1/users') return { users: [user] }
      if (path === '/api/v1/invites' && !options.method) return { invites: [] }
      if (path === '/api/v1/teams') return { teams: [] }
      if (path === '/api/v1/invites') throw new Error('That email belongs to another user')
      throw new Error(`unexpected consoleApi: ${path}`)
    })
    const wrapper = await mountPage()
    await wrapper.get('[data-test="create-invite"]').trigger('click')
    await wrapper.get('input[type="email"]').setValue('taken@example.com')
    await wrapper.get('form.dlg-body').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('That email belongs to another user')
    expect(wrapper.find('[data-test="one-time-link"]').exists()).toBe(false)
  })
})
