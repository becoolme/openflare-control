import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import UsersPage from '~/pages/users.vue'
import RowMenu from '~/components/RowMenu.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiDialog from '~/components/ui/Dialog.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import UiIconButton from '~/components/ui/IconButton.vue'
import UiSelect from '~/components/ui/Select.vue'
import { useConsoleAuth } from '~/composables/useConsoleAuth'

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
  role: 'member' as 'owner' | 'admin' | 'member',
  disabled: false,
  disabledAt: null,
  hasPassword: true,
  hasSecondFactor: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'admin',
  lastSignInAt: '2026-01-02T00:00:00.000Z',
  passwordUpdatedAt: null,
}

const owner = {
  ...user,
  login: 'owner1',
  email: 'owner1@example.com',
  displayName: 'Owner One',
  role: 'owner' as const,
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

let currentUsers: (typeof user)[] = []
let failUsers = false
let failInvites = false
let failTeams = false

function inviteResult() {
  return {
    invite,
    token: 'ofi_' + 'c'.repeat(64),
    url: null,
    path: `/invite/${'ofi_' + 'c'.repeat(64)}`,
    emailSent: false,
  }
}

function resetResult(login: string) {
  return {
    login,
    token: 'ofr_' + 'd'.repeat(64),
    url: null,
    path: `/reset-password/${'ofr_' + 'd'.repeat(64)}`,
    expiresAt: '2027-01-01T00:00:00.000Z',
  }
}

function installApi() {
  apiMock.mockImplementation(async (path: string, options: Record<string, unknown> = {}) => {
    const method = (options.method as string | undefined) ?? 'GET'
    const body = (options.body ?? {}) as Record<string, unknown>
    if (path === '/api/v1/users' && method === 'GET') {
      if (failUsers) throw new Error('users backend down')
      return { users: currentUsers.map((entry) => ({ ...entry })) }
    }
    if (path === '/api/v1/invites' && method === 'GET') {
      if (failInvites) throw new Error('invites backend down')
      return {
        invites: [
          invite,
          {
            ...invite,
            id: 'inv_' + 'b'.repeat(24),
            status: 'revoked',
            email: 'old@example.com',
          },
        ],
      }
    }
    if (path === '/api/v1/teams' && method === 'GET') {
      if (failTeams) throw new Error('teams backend down')
      return { teams: [{ teamId: 'team-1', name: 'Core' }] }
    }
    if (path === '/api/v1/invites' && method === 'POST') return inviteResult()
    if (path === `/api/v1/invites/${invite.id}` && method === 'DELETE') {
      return { invite: { ...invite, status: 'revoked' } }
    }
    const renameMatch = path.match(/^\/api\/v1\/users\/([^/]+)\/rename$/)
    if (renameMatch && method === 'POST') {
      const login = decodeURIComponent(renameMatch[1]!)
      const next = String(body.login)
      const target = currentUsers.find((entry) => entry.login === login)
      if (!target) throw new Error('User not found')
      target.login = next
      return { user: { ...target }, sessionsRevoked: 1, sessionContinues: false }
    }
    const mfaMatch = path.match(/^\/api\/v1\/members\/([^/]+)\/mfa$/)
    if (mfaMatch && method === 'DELETE') {
      const target = currentUsers.find((entry) => entry.login === mfaMatch[1])!
      target.hasSecondFactor = false
      return { login: target.login, totpRemoved: true, sessionsRevoked: 1 }
    }
    if (path.endsWith('/password-reset-link') && method === 'POST') {
      const match = path.match(/^\/api\/v1\/users\/([^/]+)\/password-reset-link$/)
      return resetResult(decodeURIComponent(match![1]!))
    }
    const userMatch = path.match(/^\/api\/v1\/users\/([^/]+)$/)
    if (userMatch && method === 'PATCH') return patchUser(path, body)
    throw new Error(`unexpected consoleApi: ${method} ${path}`)
  })
}

function patchUser(path: string, body: Record<string, unknown>) {
  const login = decodeURIComponent(path.split('/').pop()!)
  const target = currentUsers.find((entry) => entry.login === login)
  if (!target) throw new Error('User not found')
  if (body.role !== undefined) target.role = body.role as typeof target.role
  if (body.disabled !== undefined) target.disabled = Boolean(body.disabled)
  if (body.email !== undefined) target.email = body.email as string | null
  if (body.displayName !== undefined) target.displayName = body.displayName as string | null
  return { ...target }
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
      components: {
        RowMenu,
        UiBadge,
        UiButton,
        UiDialog,
        UiErrorState,
        UiErrorInline,
        UiIconButton,
        UiSelect,
      },
      stubs: { teleport: true },
    },
  })
  await flushPromises()
  return wrapper
}

function userRow(wrapper: ReturnType<typeof mount>, login: string) {
  const row = wrapper
    .findAll('[data-test="users-table"] tbody tr')
    .find((candidate) => candidate.text().includes(login))
  if (!row) throw new Error(`No row for ${login}`)
  return row
}

async function chooseUserAction(wrapper: ReturnType<typeof mount>, login: string, label: string) {
  await userRow(wrapper, login).get('[data-test="user-actions"]').trigger('click')
  await flushPromises()
  const item = wrapper.findAll('[role="menuitem"]').find((candidate) => candidate.text() === label)
  if (!item) throw new Error(`No menu item labelled ${label}`)
  await item.trigger('click')
  await flushPromises()
}

function apiCalls(method: string, path: string | RegExp) {
  return apiMock.mock.calls.filter(([callPath, options]) => {
    if (((options ?? {}) as { method?: string }).method !== method) return false
    return typeof path === 'string' ? callPath === path : path.test(callPath)
  })
}

describe('users administration page', () => {
  beforeEach(() => {
    apiMock.mockReset()
    toastOk.mockReset()
    toastErr.mockReset()
    currentUsers = [{ ...user }]
    failUsers = false
    failInvites = false
    failTeams = false
    useConsoleAuth().principal.value = null
    useConsoleAuth().legacyBasicAuth.value = false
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

    const createCall = apiCalls('POST', '/api/v1/invites')[0]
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
    const isDelete = () => apiCalls('DELETE', `/api/v1/invites/${invite.id}`).length > 0
    await inviteSection.get('[data-test="revoke-invite"]').trigger('click')
    await flushPromises()
    // The first press only arms the confirmation.
    expect(isDelete()).toBe(false)
    await inviteSection.get('[data-test="confirm-revoke-invite"]').trigger('click')
    await flushPromises()
    expect(isDelete()).toBe(true)
    expect(toastOk).toHaveBeenCalledWith('Invitation revoked')
  })

  it('confirms a password reset and explains its effect before issuing the link', async () => {
    const wrapper = await mountPage()
    await chooseUserAction(wrapper, 'member1', 'Reset link')
    expect(apiCalls('POST', '/api/v1/users/member1/password-reset-link')).toHaveLength(0)
    const confirm = wrapper.get('[data-test="reset-confirm"]')
    expect(confirm.text()).toContain('does not change the password or sign anyone out')
    expect(confirm.text()).toContain('current password and existing sessions keep working')
    expect(confirm.text()).toContain('old password stops working')
    expect(confirm.text()).toContain('existing sessions end')
    expect(confirm.text()).toContain('Two-factor authentication and recovery codes stay in place')
    await wrapper.get('[data-test="confirm-reset"]').trigger('click')
    await flushPromises()
    expect(apiCalls('POST', '/api/v1/users/member1/password-reset-link')).toHaveLength(1)
    const value = (
      wrapper.get('[data-test="one-time-link"] input.users-link-input').element as HTMLInputElement
    ).value
    expect(value).toContain('/reset-password/ofr_')
    expect(value).toContain('d'.repeat(64))
    const stored = `${storageValues(localStorage)}${storageValues(sessionStorage)}`
    expect(stored).not.toContain('ofr_')
  })

  it("resets a member's second factors after a confirmation", async () => {
    currentUsers.find((entry) => entry.login === 'member1')!.hasSecondFactor = true
    const wrapper = await mountPage()
    await chooseUserAction(wrapper, 'member1', 'Reset two-factor')
    const reset = () => apiCalls('DELETE', '/api/v1/members/member1/mfa')
    expect(reset()).toHaveLength(0)
    const confirm = wrapper.get('[data-test="mfa-reset-confirm"]')
    expect(confirm.text()).toContain('every passkey and the recovery codes')
    expect(confirm.text()).toContain('sessions end')
    await wrapper.get('[data-test="confirm-mfa-reset"]').trigger('click')
    await flushPromises()
    expect(reset()).toHaveLength(1)
    expect(toastOk).toHaveBeenCalledWith('Two-factor authentication reset for member1')
    expect(wrapper.find('[data-test="mfa-reset-confirm"]').exists()).toBe(false)
  })

  it('offers no second-factor reset to a member without one', async () => {
    const wrapper = await mountPage()
    await expect(chooseUserAction(wrapper, 'member1', 'Reset two-factor')).rejects.toThrow()
  })

  it('changes a user role through the row menu', async () => {
    const wrapper = await mountPage()
    await chooseUserAction(wrapper, 'member1', 'Change role')
    await wrapper.get('[data-test="role-select"]').setValue('admin')
    await wrapper.get('[data-test="role-dialog"]').trigger('submit')
    await flushPromises()
    const call = apiCalls('PATCH', '/api/v1/users/member1')[0]
    expect((call?.[1] as { body: unknown }).body).toEqual({ role: 'admin' })
    expect(toastOk).toHaveBeenCalledWith('member1 is now Admin')
    expect(userRow(wrapper, 'member1').text()).toContain('Admin')
    expect(wrapper.find('[data-test="role-dialog"]').exists()).toBe(false)
  })

  it('warns before demoting yourself and blocks removing the last owner', async () => {
    currentUsers = [{ ...owner }, { ...user, login: 'owner2', role: 'owner' }]
    useConsoleAuth().principal.value = { kind: 'admin', login: 'owner1' }
    const wrapper = await mountPage()
    await chooseUserAction(wrapper, 'owner1', 'Change role')
    await wrapper.get('[data-test="role-select"]').setValue('admin')
    expect(wrapper.text()).toContain('You are changing your own role')
    expect(wrapper.get('[data-test="submit-role"]').attributes('disabled')).toBeUndefined()
    await wrapper.get('[data-test="role-dialog"]').trigger('submit')
    await flushPromises()
    expect(apiCalls('PATCH', '/api/v1/users/owner1')).toHaveLength(1)

    currentUsers = [{ ...owner }, { ...user }]
    const lastOwnerWrapper = await mountPage()
    await chooseUserAction(lastOwnerWrapper, 'owner1', 'Change role')
    await lastOwnerWrapper.get('[data-test="role-select"]').setValue('member')
    expect(lastOwnerWrapper.text()).toContain('must keep at least one enabled owner')
    expect(lastOwnerWrapper.get('[data-test="submit-role"]').attributes('disabled')).toBeDefined()
    await lastOwnerWrapper.get('[data-test="role-dialog"]').trigger('submit')
    await flushPromises()
    expect(apiCalls('PATCH', '/api/v1/users/owner1')).toHaveLength(1)
  })

  it('confirms disabling and enabling a user and blocks self-disable and last-owner disable', async () => {
    const wrapper = await mountPage()
    await chooseUserAction(wrapper, 'member1', 'Disable account')
    const statusDialog = wrapper.get('[data-test="status-dialog"]')
    expect(statusDialog.text()).toContain('ends their sessions and sign-in immediately')
    await wrapper.get('[data-test="confirm-status"]').trigger('click')
    await flushPromises()
    expect((apiCalls('PATCH', '/api/v1/users/member1')[0]?.[1] as { body: unknown }).body).toEqual({
      disabled: true,
    })
    expect(toastOk).toHaveBeenCalledWith('member1 disabled')
    expect(userRow(wrapper, 'member1').text()).toContain('Disabled')

    await chooseUserAction(wrapper, 'member1', 'Enable account')
    await wrapper.get('[data-test="confirm-status"]').trigger('click')
    await flushPromises()
    expect((apiCalls('PATCH', '/api/v1/users/member1')[1]?.[1] as { body: unknown }).body).toEqual({
      disabled: false,
    })
    expect(toastOk).toHaveBeenCalledWith('member1 enabled')

    useConsoleAuth().principal.value = { kind: 'admin', login: 'owner1' }
    currentUsers = [{ ...owner }, { ...user, login: 'owner2', role: 'owner' }]
    const selfWrapper = await mountPage()
    await chooseUserAction(selfWrapper, 'owner1', 'Disable account')
    expect(selfWrapper.text()).toContain('You cannot disable your own account')
    expect(selfWrapper.get('[data-test="confirm-status"]').attributes('disabled')).toBeDefined()

    currentUsers = [{ ...owner }, { ...user }]
    useConsoleAuth().principal.value = null
    const lastOwnerWrapper = await mountPage()
    await chooseUserAction(lastOwnerWrapper, 'owner1', 'Disable account')
    expect(lastOwnerWrapper.text()).toContain('This is the only enabled owner')
    expect(
      lastOwnerWrapper.get('[data-test="confirm-status"]').attributes('disabled')
    ).toBeDefined()

    useConsoleAuth().legacyBasicAuth.value = true
    currentUsers = [
      { ...owner, login: 'admin', email: 'admin@example.com', displayName: 'Admin' },
      { ...user, login: 'owner2', role: 'owner' },
    ]
    const legacyWrapper = await mountPage()
    await chooseUserAction(legacyWrapper, 'admin', 'Disable account')
    expect(legacyWrapper.text()).toContain('You cannot disable your own account')
    expect(legacyWrapper.get('[data-test="confirm-status"]').attributes('disabled')).toBeDefined()
  })

  it('edits email and display name, validating email and clearing blank fields', async () => {
    const wrapper = await mountPage()
    await chooseUserAction(wrapper, 'member1', 'Edit email or display name')
    const email = wrapper.get('[data-test="details-email"]')
    const displayName = wrapper.get('[data-test="details-display-name"]')
    await email.setValue('not-an-email')
    expect(wrapper.text()).toContain('Enter a valid email address')
    expect(wrapper.get('[data-test="save-details"]').attributes('disabled')).toBeDefined()
    await email.setValue('member2@example.com')
    await displayName.setValue('Member Two')
    await wrapper.get('[data-test="details-dialog"]').trigger('submit')
    await flushPromises()
    expect((apiCalls('PATCH', '/api/v1/users/member1')[0]?.[1] as { body: unknown }).body).toEqual({
      email: 'member2@example.com',
      displayName: 'Member Two',
    })
    expect(toastOk).toHaveBeenCalledWith('Details updated for member1')
    expect(userRow(wrapper, 'member1').text()).toContain('member2@example.com')
    expect(userRow(wrapper, 'member1').text()).toContain('Member Two')

    await chooseUserAction(wrapper, 'member1', 'Edit email or display name')
    await wrapper.get('[data-test="details-email"]').setValue('')
    await wrapper.get('[data-test="details-display-name"]').setValue('')
    await wrapper.get('[data-test="details-dialog"]').trigger('submit')
    await flushPromises()
    expect((apiCalls('PATCH', '/api/v1/users/member1')[1]?.[1] as { body: unknown }).body).toEqual({
      email: null,
      displayName: null,
    })
  })

  it('renames a user after validating the new login', async () => {
    const wrapper = await mountPage()
    await chooseUserAction(wrapper, 'member1', 'Rename')
    const input = wrapper.get('[data-test="rename-input"]')
    await input.setValue('Bad Login')
    expect(wrapper.text()).toContain('Use lowercase letters, digits, underscore or dash')
    expect(wrapper.get('[data-test="submit-rename"]').attributes('disabled')).toBeDefined()
    await input.setValue('member2')
    expect(wrapper.get('[data-test="submit-rename"]').attributes('disabled')).toBeUndefined()
    await wrapper.get('[data-test="rename-dialog"]').trigger('submit')
    await flushPromises()
    const call = apiCalls('POST', '/api/v1/users/member1/rename')[0]
    expect((call?.[1] as { body: unknown }).body).toEqual({ login: 'member2' })
    expect(toastOk).toHaveBeenCalledWith('member1 renamed to member2')
    expect(userRow(wrapper, 'member2').text()).toContain('member2')
    expect(wrapper.text()).not.toContain('member1')
  })

  it('shows shared load errors and retries each failed read', async () => {
    failUsers = true
    failInvites = true
    failTeams = true
    const wrapper = await mountPage()
    expect(wrapper.findAll('.error-state')).toHaveLength(3)
    expect(wrapper.text()).toContain('users backend down')
    expect(wrapper.text()).toContain('invites backend down')
    expect(wrapper.text()).toContain('teams backend down')
    expect(wrapper.find('[data-test="users-table"] table').exists()).toBe(false)

    failUsers = false
    failInvites = false
    failTeams = false
    for (let i = 0; i < 3; i++) {
      await wrapper
        .findAll('.error-state button')
        .find((b) => b.text() === 'Retry')!
        .trigger('click')
      await flushPromises()
    }
    expect(wrapper.findAll('.error-state')).toHaveLength(0)
    expect(wrapper.text()).toContain('member1')
    expect(wrapper.text()).toContain('new@example.com')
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
