import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import InvitePage from '~/pages/invite/[token].vue'
import ResetPasswordPage from '~/pages/reset-password/[token].vue'
import UiButton from '~/components/ui/Button.vue'

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)
vi.stubGlobal('definePageMeta', () => undefined)
const assign = vi.fn()

const INVITE_TOKEN = 'ofi_' + 'a'.repeat(64)
const RESET_TOKEN = 'ofr_' + 'b'.repeat(64)

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

async function makeRouter(path: string, routePath: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: routePath, component: { template: '<div />' } }],
  })
  await router.push(path)
  await router.isReady()
  return router
}

async function mountInvite(token = INVITE_TOKEN) {
  const router = await makeRouter(`/invite/${token}`, '/invite/:token')
  const wrapper = mount(InvitePage, {
    global: { plugins: [router], components: { UiButton } },
  })
  await flushPromises()
  return wrapper
}

async function mountReset(token = RESET_TOKEN) {
  const router = await makeRouter(`/reset-password/${token}`, '/reset-password/:token')
  const wrapper = mount(ResetPasswordPage, {
    global: { plugins: [router], components: { UiButton } },
  })
  await flushPromises()
  return wrapper
}

function inviteInspection(overrides: Record<string, unknown> = {}) {
  return {
    email: 'new@example.com',
    platformRole: 'member',
    teamId: 'team-1',
    teamName: 'Core',
    teamRole: 'viewer',
    invitedBy: 'admin',
    expiresAt: '2027-01-01T00:00:00.000Z',
    existingUser: false,
    ...overrides,
  }
}

async function fillPasswords(wrapper: ReturnType<typeof mount>, first: string, second = first) {
  await wrapper.get('input[name="new-password"]').setValue(first)
  await wrapper.get('input[name="confirm-password"]').setValue(second)
}

describe('invite acceptance page', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    assign.mockReset()
    Object.defineProperty(window.location, 'assign', {
      configurable: true,
      writable: true,
      value: assign,
    })
  })

  afterEach(() => {
    delete (window.location as { assign?: unknown }).assign
  })

  it('inspects an invite, accepts a new user and signs that user in', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/invites/inspect') return json({ data: inviteInspection() })
      if (url === '/api/v1/invites/accept')
        return json({ data: { user: { login: 'newuser' } } }, 201)
      if (url === '/api/v1/auth/sign-in') {
        expect(JSON.parse(init?.body as string)).toEqual({
          login: 'newuser',
          password: 'correct horse battery',
        })
        return json(
          {
            data: { principal: { kind: 'member', login: 'newuser' }, secondFactorRequired: false },
          },
          201
        )
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountInvite()
    expect(wrapper.text()).toContain('new@example.com')
    expect(wrapper.text()).toContain('Core')

    await wrapper.get('input[name="login"]').setValue('newuser')
    await wrapper.get('input[name="display-name"]').setValue('New User')
    await fillPasswords(wrapper, 'correct horse battery')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const acceptCall = fetchMock.mock.calls.find(([url]) => url === '/api/v1/invites/accept')
    expect(JSON.parse((acceptCall?.[1] as RequestInit).body as string)).toEqual({
      token: INVITE_TOKEN,
      login: 'newuser',
      password: 'correct horse battery',
      displayName: 'New User',
    })
    expect(assign).toHaveBeenCalledWith('/workspace')
  })

  it('shows the invalid-link state for a used, revoked or expired invite', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/invites/inspect') {
        return json({ error: { code: 'OF_INVITE_INVALID', message: 'invalid' } }, 404)
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountInvite()
    expect(wrapper.text()).toContain('This invitation is no longer valid')
    expect(wrapper.find('input[name="new-password"]').exists()).toBe(false)
  })

  it('rejects a malformed invite token locally without calling the plane', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountInvite('ofi_short')
    expect(wrapper.text()).toContain('This invitation is no longer valid')
    expect(wrapper.find('form').exists()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows an unavailable state when invite inspection cannot reach the plane', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/invites/inspect') {
        return json({ error: { code: 'PLANE_UNAVAILABLE', message: 'unavailable' } }, 503)
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountInvite()
    expect(wrapper.text()).toContain('The link cannot be checked right now')
    expect(wrapper.text()).toContain('The control plane is unavailable')
    expect(wrapper.find('form').exists()).toBe(false)
  })

  it('explains when the console refuses invite redemption on insecure HTTP', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/invites/inspect') {
        return json({ error: { code: 'OF_CONSOLE_INSECURE_ORIGIN', message: 'needs HTTPS' } }, 400)
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountInvite()
    expect(wrapper.text()).toContain('This account link needs HTTPS')
    expect(wrapper.find('form').exists()).toBe(false)
  })

  it('shows the plane password-policy error when acceptance rejects a weak password', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/invites/inspect') return json({ data: inviteInspection() })
      if (url === '/api/v1/invites/accept') {
        return json(
          { error: { code: 'OF_PASSWORD_WEAK', message: 'Use at least 12 characters' } },
          400
        )
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountInvite()
    await wrapper.get('input[name="login"]').setValue('newuser')
    await fillPasswords(wrapper, 'correct horse battery')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Use at least 12 characters')
    expect(assign).not.toHaveBeenCalled()
  })

  it('moves to the existing-user flow when the invited email is registered during acceptance', async () => {
    let inspections = 0
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/invites/inspect') {
        inspections += 1
        return json({ data: inviteInspection({ existingUser: inspections > 1 }) })
      }
      if (url === '/api/v1/invites/accept') {
        return json(
          { error: { code: 'OF_USER_EMAIL_TAKEN', message: 'That email belongs to another user' } },
          409
        )
      }
      if (url === '/api/v1/auth/session') {
        return json({
          data: { principal: { kind: 'member', login: 'member1' }, secondFactorRequired: false },
        })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountInvite()
    await wrapper.get('input[name="login"]').setValue('newuser')
    await fillPasswords(wrapper, 'correct horse battery')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(inspections).toBe(2)
    expect(wrapper.text()).toContain('Accept as member1')
    expect(wrapper.find('input[name="login"]').exists()).toBe(false)
    expect(assign).not.toHaveBeenCalled()
  })

  it('accepts a team grant as the already signed-in member', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/invites/inspect') {
        return json({ data: inviteInspection({ existingUser: true }) })
      }
      if (url === '/api/v1/auth/session') {
        return json({
          data: { principal: { kind: 'member', login: 'member1' }, secondFactorRequired: false },
        })
      }
      if (url === '/api/v1/auth/invites/accept')
        return json({ data: { teamId: 'team-1', teamRole: 'viewer' } })
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountInvite()
    expect(wrapper.text()).toContain('Accept as member1')
    await wrapper.get('button').trigger('click')
    await flushPromises()
    const acceptCall = fetchMock.mock.calls.find(([url]) => url === '/api/v1/auth/invites/accept')
    expect(JSON.parse((acceptCall?.[1] as RequestInit).body as string)).toEqual({
      token: INVITE_TOKEN,
    })
    expect(assign).toHaveBeenCalledWith('/workspace')
  })

  it('explains when the signed-in email does not match the invitation', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/invites/inspect') {
        return json({ data: inviteInspection({ existingUser: true }) })
      }
      if (url === '/api/v1/auth/session') {
        return json({
          data: { principal: { kind: 'member', login: 'member1' }, secondFactorRequired: false },
        })
      }
      if (url === '/api/v1/auth/invites/accept') {
        return json(
          {
            error: {
              code: 'OF_INVITE_EMAIL_MISMATCH',
              message: 'This invitation was sent to another email address',
            },
          },
          403
        )
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountInvite()
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('This invitation was sent to another email address.')
    expect(assign).not.toHaveBeenCalled()
  })

  it('moves to the invalid-link state when an existing-user acceptance loses the race', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/invites/inspect') {
        return json({ data: inviteInspection({ existingUser: true }) })
      }
      if (url === '/api/v1/auth/session') {
        return json({
          data: { principal: { kind: 'member', login: 'member1' }, secondFactorRequired: false },
        })
      }
      if (url === '/api/v1/auth/invites/accept') {
        return json({ error: { code: 'OF_INVITE_INVALID', message: 'invalid' } }, 404)
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountInvite()
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('This invitation is no longer valid')
    expect(wrapper.find('input[name="new-password"]').exists()).toBe(false)
    expect(assign).not.toHaveBeenCalled()
  })

  it('explains when an existing-user invitation has no team grant to add', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/invites/inspect') {
        return json({ data: inviteInspection({ existingUser: true }) })
      }
      if (url === '/api/v1/auth/session') {
        return json({
          data: { principal: { kind: 'member', login: 'member1' }, secondFactorRequired: false },
        })
      }
      if (url === '/api/v1/auth/invites/accept') {
        return json(
          {
            error: {
              code: 'OF_INVITE_NOTHING_TO_ADD',
              message: 'You already have a console user; this invitation adds nothing to it',
            },
          },
          409
        )
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountInvite()
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('This invitation adds nothing to the existing console user.')
    expect(assign).not.toHaveBeenCalled()
  })

  it('explains when the existing user session expired before acceptance', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/invites/inspect') {
        return json({ data: inviteInspection({ existingUser: true }) })
      }
      if (url === '/api/v1/auth/session') {
        return json({
          data: { principal: { kind: 'member', login: 'member1' }, secondFactorRequired: false },
        })
      }
      if (url === '/api/v1/auth/invites/accept') {
        return json({ error: { code: 'OF_SESSION_REQUIRED', message: 'sign in' } }, 401)
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountInvite()
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Your sign-in expired')
    expect(assign).not.toHaveBeenCalled()
  })
})

describe('password reset page', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    assign.mockReset()
    Object.defineProperty(window.location, 'assign', {
      configurable: true,
      writable: true,
      value: assign,
    })
  })

  afterEach(() => {
    delete (window.location as { assign?: unknown }).assign
  })

  it('completes the reset and sends the user to sign in', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/auth/password-reset/complete') {
        const body = JSON.parse(init?.body as string)
        if (body.password === 'x') {
          return json(
            { error: { code: 'OF_PASSWORD_WEAK', message: 'Use at least 12 characters' } },
            400
          )
        }
        return json({ data: { login: 'member1', sessionsRevoked: 2 } })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountReset()
    await fillPasswords(wrapper, 'correct horse battery')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    const completeCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        url === '/api/v1/auth/password-reset/complete' &&
        JSON.parse((init as RequestInit).body as string).password === 'correct horse battery'
    )
    expect(JSON.parse((completeCall?.[1] as RequestInit).body as string)).toEqual({
      token: RESET_TOKEN,
      password: 'correct horse battery',
    })
    const probeCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        url === '/api/v1/auth/password-reset/complete' &&
        JSON.parse((init as RequestInit).body as string).password === 'x'
    )
    expect(probeCall).toBeDefined()
    expect(assign).toHaveBeenCalledWith('/sign-in?passwordReset=1')
  })

  it('rejects a malformed reset token locally without calling the plane', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountReset('ofr_short')
    expect(wrapper.text()).toContain('This reset link is no longer valid')
    expect(wrapper.find('form').exists()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('inspects a spent reset link before offering the password form', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/password-reset/complete') {
        return json({ error: { code: 'OF_PASSWORD_RESET_INVALID', message: 'invalid' } }, 404)
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountReset()
    expect(wrapper.text()).toContain('This reset link is no longer valid')
    expect(wrapper.find('form').exists()).toBe(false)
  })

  it('shows an unavailable state when reset inspection cannot reach the plane', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/password-reset/complete') {
        return json({ error: { code: 'PLANE_UNAVAILABLE', message: 'unavailable' } }, 503)
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountReset()
    expect(wrapper.text()).toContain('The link cannot be checked right now')
    expect(wrapper.text()).toContain('The control plane is unavailable')
    expect(wrapper.find('form').exists()).toBe(false)
  })

  it('explains when the console refuses reset redemption on insecure HTTP', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/password-reset/complete') {
        return json({ error: { code: 'OF_CONSOLE_INSECURE_ORIGIN', message: 'needs HTTPS' } }, 400)
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountReset()
    expect(wrapper.text()).toContain('This account link needs HTTPS')
    expect(wrapper.find('form').exists()).toBe(false)
  })

  it('treats a completion-time invalid answer as the invalid-link state', async () => {
    let probeAnswered = false
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/password-reset/complete') {
        if (!probeAnswered) {
          probeAnswered = true
          return json(
            { error: { code: 'OF_PASSWORD_WEAK', message: 'Use at least 12 characters' } },
            400
          )
        }
        return json({ error: { code: 'OF_PASSWORD_RESET_INVALID', message: 'invalid' } }, 404)
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const wrapper = await mountReset()
    await fillPasswords(wrapper, 'correct horse battery')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('This reset link is no longer valid')
    expect(assign).not.toHaveBeenCalled()
  })
})
