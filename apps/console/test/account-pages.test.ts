import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Button from '~/components/ui/Button.vue'
import { translate } from '~/composables/useI18n'
import {
  accountError,
  checkSetupRequired,
  passwordIssue,
  setupRequired,
} from '~/utils/accountLinks'

enableAutoUnmount(afterEach)
vi.stubGlobal('definePageMeta', () => undefined)

const route = { params: { token: 'ofi_' + 'a'.repeat(64) }, query: {} as Record<string, string> }
vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-router')>()),
  useRoute: () => route,
}))

const t = (key: string, params?: Record<string, string | number>) => translate('en', key, params)

interface Call {
  path: string
  method: string
  headers: Record<string, string>
  body: unknown
}
let calls: Call[] = []
let replies: Record<string, { status: number; body: unknown; headers?: Record<string, string> }>
const assign = vi.fn()
const replace = vi.fn()

beforeEach(() => {
  calls = []
  replies = {}
  assign.mockReset()
  replace.mockReset()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      calls.push({
        path,
        method: init?.method ?? 'GET',
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      const reply = replies[`${init?.method ?? 'GET'} ${path}`] ?? { status: 404, body: {} }
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'content-type': 'application/json', ...reply.headers },
      })
    })
  )
  vi.stubGlobal('location', { ...window.location, assign, replace })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.stubGlobal('definePageMeta', () => undefined)
})

const mountPage = async (page: Promise<{ default: unknown }>, attach = false) => {
  const wrapper = mount((await page).default as never, {
    ...(attach ? { attachTo: document.body } : {}),
    global: { components: { UiButton: Button } },
  })
  await flushPromises()
  return wrapper
}

describe('account link helpers', () => {
  it('checks the password length and confirmation before asking the plane', () => {
    expect(passwordIssue('short', 'short', t)).toBe('Use at least 12 characters.')
    expect(passwordIssue('long-enough-pw', 'other-password', t)).toBe('The passwords do not match.')
    expect(passwordIssue('long-enough-pw', 'long-enough-pw', t)).toBeNull()
  })

  it('explains failures by code, rate limit and reachability', () => {
    expect(accountError({ ok: false, status: 0 }, t)).toContain('console')
    expect(accountError({ ok: false, status: 429, retryAfter: '30' }, t)).toBe(
      'Too many attempts. Try again in 30 seconds.'
    )
    expect(accountError({ ok: false, status: 401, code: 'OF_SETUP_TOKEN_INVALID' }, t)).toBe(
      'That setup token is not valid.'
    )
    expect(
      accountError(
        { ok: false, status: 400, code: 'OF_PASSWORD_WEAK', message: 'Use at least 12 characters' },
        t
      )
    ).toBe('Use at least 12 characters.')
    expect(
      accountError(
        {
          ok: false,
          status: 400,
          code: 'OF_PASSWORD_WEAK',
          message: 'The password must not contain the login',
        },
        t
      )
    ).toBe('The password must not contain the login.')
    // Unknown plane copy is never echoed into the page.
    expect(
      accountError(
        { ok: false, status: 400, code: 'OF_PASSWORD_WEAK', message: 'Some new upstream rule' },
        t
      )
    ).toBe('Choose a stronger password.')
    expect(accountError({ ok: false, status: 400, code: 'OF_CONSOLE_INSECURE_ORIGIN' }, t)).toBe(
      'Account links need HTTPS. Open the console over https://, or on localhost for development.'
    )
    expect(accountError({ ok: false, status: 400, code: 'OF_X' }, t)).toBe(
      'Check the fields and try again.'
    )
    expect(accountError({ ok: false, status: 503 }, t)).toContain('unreachable')
  })

  it('reads whether setup is required and preserves check failures', async () => {
    replies['GET /api/v1/setup'] = { status: 200, body: { data: { required: true } } }
    expect(await setupRequired()).toBe(true)
    expect((await checkSetupRequired()).state).toBe('required')
    replies['GET /api/v1/setup'] = { status: 200, body: { data: { required: false } } }
    expect(await setupRequired()).toBe(false)
    expect((await checkSetupRequired()).state).toBe('closed')
    replies['GET /api/v1/setup'] = { status: 502, body: {} }
    expect(await setupRequired()).toBe(false)
    expect(await checkSetupRequired()).toMatchObject({ state: 'error', status: 502 })
    replies['GET /api/v1/setup'] = {
      status: 429,
      body: { error: { message: 'slow down' } },
      headers: { 'retry-after': '30' },
    }
    expect(await checkSetupRequired()).toMatchObject({
      state: 'error',
      status: 429,
      message: 'slow down',
      retryAfterSeconds: 30,
    })
  })
})

describe('setup page', () => {
  it('shows a visible checking state while the setup check runs', async () => {
    replies['GET /api/v1/setup'] = { status: 200, body: { data: { required: true } } }
    const wrapper = mount((await import('~/pages/setup.vue')).default as never, {
      global: { components: { UiButton: Button } },
    })
    const checking = wrapper.find('[data-test="setup-checking"]')
    expect(checking.exists()).toBe(true)
    expect(checking.attributes('role')).toBe('status')
    expect(checking.text()).toContain('Checking')
    await flushPromises()
    expect(wrapper.find('[data-test="setup-checking"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="setup-token"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('says setup is done when the plane has closed it', async () => {
    replies['GET /api/v1/setup'] = { status: 200, body: { data: { required: false } } }
    const wrapper = await mountPage(import('~/pages/setup.vue'))
    expect(wrapper.find('[data-test="setup-closed"]').exists()).toBe(true)
  })

  it('shows a setup-state check failure and retries it', async () => {
    replies['GET /api/v1/setup'] = { status: 503, body: {} }
    const wrapper = await mountPage(import('~/pages/setup.vue'))
    const failure = wrapper.get('[data-test="setup-check-error"]')
    expect(failure.text()).toContain('control plane is unreachable')
    expect(wrapper.find('[data-test="setup-closed"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="setup-token"]').exists()).toBe(false)
    const before = calls.filter((c) => c.path === '/api/v1/setup').length

    replies['GET /api/v1/setup'] = { status: 200, body: { data: { required: true } } }
    await wrapper.get('[data-test="setup-check-retry"]').trigger('click')
    await flushPromises()
    expect(calls.filter((c) => c.path === '/api/v1/setup')).toHaveLength(before + 1)
    expect(wrapper.find('[data-test="setup-check-error"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="setup-token"]').exists()).toBe(true)
  })

  it('verifies the token, completes setup and signs in as admin', async () => {
    replies['GET /api/v1/setup'] = { status: 200, body: { data: { required: true } } }
    replies['POST /api/v1/setup/verify'] = { status: 200, body: { data: { valid: true } } }
    replies['POST /api/v1/setup/complete'] = { status: 201, body: { data: { user: {} } } }
    replies['POST /api/v1/auth/sign-in'] = {
      status: 201,
      body: { data: { principal: { kind: 'admin' }, secondFactorRequired: false } },
    }
    const wrapper = await mountPage(import('~/pages/setup.vue'))
    await wrapper.find('input[name="token"]').setValue('  setup-token-value  ')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(calls.at(-1)).toMatchObject({
      path: '/api/v1/setup/verify',
      method: 'POST',
      body: { token: 'setup-token-value' },
      headers: { 'x-openflare-console-request': '1' },
    })
    await wrapper.find('input[name="email"]').setValue('owner@example.com')
    await wrapper.find('input[name="password"]').setValue('correct horse battery')
    await wrapper.find('input[name="confirm"]').setValue('correct horse battery')
    await wrapper.find('input[name="withTeam"]').setValue(true)
    await wrapper.find('input[name="teamName"]').setValue('Acme')
    await wrapper.find('input[name="teamId"]').setValue('acme')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    const complete = calls.find((c) => c.path === '/api/v1/setup/complete')
    expect(complete?.body).toEqual({
      token: 'setup-token-value',
      email: 'owner@example.com',
      password: 'correct horse battery',
      team: { teamId: 'acme', name: 'Acme' },
    })
    expect(calls.at(-1)).toMatchObject({
      path: '/api/v1/auth/sign-in',
      body: { login: 'admin', password: 'correct horse battery' },
    })
    expect(assign).toHaveBeenCalledWith('/')
  })

  it('shows a rejected token and keeps the token step', async () => {
    replies['GET /api/v1/setup'] = { status: 200, body: { data: { required: true } } }
    replies['POST /api/v1/setup/verify'] = {
      status: 401,
      body: { error: { code: 'OF_SETUP_TOKEN_INVALID' } },
    }
    const wrapper = await mountPage(import('~/pages/setup.vue'))
    await wrapper.find('input[name="token"]').setValue('wrong')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').text()).toBe('That setup token is not valid.')
    expect(wrapper.find('[data-test="setup-token"]').exists()).toBe(true)
  })

  it('refuses a short password without calling the plane', async () => {
    replies['GET /api/v1/setup'] = { status: 200, body: { data: { required: true } } }
    replies['POST /api/v1/setup/verify'] = { status: 200, body: { data: { valid: true } } }
    const wrapper = await mountPage(import('~/pages/setup.vue'))
    await wrapper.find('input[name="token"]').setValue('t')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    await wrapper.find('input[name="email"]').setValue('owner@example.com')
    await wrapper.find('input[name="password"]').setValue('short')
    await wrapper.find('input[name="confirm"]').setValue('short')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').text()).toBe('Use at least 12 characters.')
    const input = wrapper.get('#setup-password')
    expect(input.attributes('aria-invalid')).toBe('true')
    expect(input.attributes('aria-describedby')).toBe('setup-password-error setup-password-hint')
    expect(wrapper.get('#setup-confirm').attributes('aria-invalid')).toBeUndefined()
    expect(calls.some((c) => c.path === '/api/v1/setup/complete')).toBe(false)
  })

  it('marks both password controls on a mismatch and focuses the first one', async () => {
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus')
    replies['GET /api/v1/setup'] = { status: 200, body: { data: { required: true } } }
    replies['POST /api/v1/setup/verify'] = { status: 200, body: { data: { valid: true } } }
    const wrapper = await mountPage(import('~/pages/setup.vue'), true)
    await wrapper.find('input[name="token"]').setValue('t')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    await wrapper.find('input[name="email"]').setValue('owner@example.com')
    await wrapper.find('input[name="password"]').setValue('Xq9$mzL!vT4^wry')
    await wrapper.find('input[name="confirm"]').setValue('Xq9$mzL!vT4^wrx')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    for (const [id, describedBy] of [
      ['#setup-password', 'setup-password-error setup-password-hint'],
      ['#setup-confirm', 'setup-confirm-error'],
    ]) {
      expect(wrapper.get(id).attributes('aria-invalid')).toBe('true')
      expect(wrapper.get(id).attributes('aria-describedby')).toBe(describedBy)
    }
    expect(wrapper.get('#setup-password-error').text()).toBe('The passwords do not match.')
    expect(focusSpy).toHaveBeenCalled()
    expect(calls.some((c) => c.path === '/api/v1/setup/complete')).toBe(false)
    focusSpy.mockRestore()
    document.body.innerHTML = ''
  })

  it('puts a plane password-policy failure on the password control', async () => {
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus')
    replies['GET /api/v1/setup'] = { status: 200, body: { data: { required: true } } }
    replies['POST /api/v1/setup/verify'] = { status: 200, body: { data: { valid: true } } }
    replies['POST /api/v1/setup/complete'] = {
      status: 400,
      body: {
        error: {
          code: 'OF_PASSWORD_WEAK',
          message: 'The password must not contain the login',
        },
      },
    }
    const wrapper = await mountPage(import('~/pages/setup.vue'), true)
    await wrapper.find('input[name="token"]').setValue('t')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    await wrapper.find('input[name="email"]').setValue('owner@example.com')
    await wrapper.find('input[name="password"]').setValue('Xq9$mzL!vT4^wry')
    await wrapper.find('input[name="confirm"]').setValue('Xq9$mzL!vT4^wry')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const input = wrapper.get('#setup-password')
    expect(input.attributes('aria-invalid')).toBe('true')
    expect(input.attributes('aria-describedby')).toBe('setup-password-error setup-password-hint')
    expect(wrapper.get('#setup-password-error').text()).toBe(
      'The password must not contain the login.'
    )
    expect(focusSpy).toHaveBeenCalled()
    focusSpy.mockRestore()
    document.body.innerHTML = ''
  })
})

describe('invite page', () => {
  const info = {
    email: 'new@example.com',
    platformRole: 'member',
    teamId: 'acme',
    teamName: 'Acme',
    teamRole: 'developer',
    invitedBy: 'admin',
    expiresAt: null,
    existingUser: false,
  }

  it('shows a visible checking state while the invite loads', async () => {
    replies['POST /api/v1/invites/inspect'] = { status: 200, body: { data: info } }
    const wrapper = mount((await import('~/pages/invite/[token].vue')).default as never, {
      global: { components: { UiButton: Button } },
    })
    const checking = wrapper.find('[data-test="invite-checking"]')
    expect(checking.exists()).toBe(true)
    expect(checking.attributes('role')).toBe('status')
    expect(checking.text()).toContain('Checking')
    await flushPromises()
    expect(wrapper.find('[data-test="invite-checking"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="invite-summary"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('creates the account and signs the new member in', async () => {
    replies['POST /api/v1/invites/inspect'] = { status: 200, body: { data: info } }
    replies['POST /api/v1/invites/accept'] = { status: 201, body: { data: { user: {} } } }
    replies['POST /api/v1/auth/sign-in'] = {
      status: 201,
      body: { data: { principal: { kind: 'user' }, secondFactorRequired: false } },
    }
    const wrapper = await mountPage(import('~/pages/invite/[token].vue'))
    expect(calls[0]).toMatchObject({
      path: '/api/v1/invites/inspect',
      body: { token: route.params.token },
    })
    expect(wrapper.find('[data-test="invite-summary"]').text()).toContain('Acme (developer)')
    await wrapper.find('input[name="login"]').setValue('newbie')
    await wrapper.find('input[name="password"]').setValue('a long new password')
    await wrapper.find('input[name="confirm"]').setValue('a long new password')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(calls.find((c) => c.path === '/api/v1/invites/accept')?.body).toEqual({
      token: route.params.token,
      login: 'newbie',
      password: 'a long new password',
    })
    expect(assign).toHaveBeenCalledWith('/workspace')
  })

  it('says an unknown or used link is invalid', async () => {
    replies['POST /api/v1/invites/inspect'] = {
      status: 404,
      body: { error: { code: 'OF_INVITE_INVALID' } },
    }
    const wrapper = await mountPage(import('~/pages/invite/[token].vue'))
    expect(wrapper.find('[data-test="invite-invalid"]').text()).toContain('not valid')
  })

  it('sends an existing user to sign in in another tab, never copying the token', async () => {
    replies['POST /api/v1/invites/inspect'] = {
      status: 200,
      body: { data: { ...info, existingUser: true } },
    }
    replies['GET /api/v1/auth/session'] = { status: 401, body: {} }
    const wrapper = await mountPage(import('~/pages/invite/[token].vue'))
    const link = wrapper.find('[data-test="invite-existing"] a')
    expect(link.attributes('href')).toBe('/sign-in')
    expect(link.attributes('target')).toBe('_blank')
    expect(link.attributes('rel')).toContain('noopener')
    expect(wrapper.html()).not.toContain(route.params.token)

    // Signed in in the other tab: coming back checks the session again.
    replies['GET /api/v1/auth/session'] = {
      status: 200,
      body: { data: { principal: { login: 'alice' }, secondFactorRequired: false } },
    }
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(wrapper.text()).toContain('as alice')
    expect(wrapper.find('[data-test="invite-recheck"]').exists()).toBe(false)
  })

  it('checks the session again on request', async () => {
    replies['POST /api/v1/invites/inspect'] = {
      status: 200,
      body: { data: { ...info, existingUser: true } },
    }
    replies['GET /api/v1/auth/session'] = { status: 401, body: {} }
    const wrapper = await mountPage(import('~/pages/invite/[token].vue'))
    replies['GET /api/v1/auth/session'] = {
      status: 200,
      body: { data: { principal: { login: 'alice' }, secondFactorRequired: false } },
    }
    await wrapper.find('[data-test="invite-recheck"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('as alice')
  })

  it('accepts as the signed-in user', async () => {
    replies['POST /api/v1/invites/inspect'] = {
      status: 200,
      body: { data: { ...info, existingUser: true } },
    }
    replies['GET /api/v1/auth/session'] = {
      status: 200,
      body: { data: { principal: { login: 'alice' }, secondFactorRequired: false } },
    }
    replies['POST /api/v1/auth/invites/accept'] = {
      status: 200,
      body: { data: { teamId: 'acme', teamRole: 'developer' } },
    }
    const wrapper = await mountPage(import('~/pages/invite/[token].vue'))
    expect(wrapper.text()).toContain('as alice')
    await wrapper.find('[data-test="invite-existing"] button').trigger('click')
    await flushPromises()
    expect(calls.at(-1)).toMatchObject({
      path: '/api/v1/auth/invites/accept',
      body: { token: route.params.token },
    })
    expect(wrapper.find('[data-test="invite-done"]').exists()).toBe(true)
  })
})

describe('password reset pages', () => {
  it('asks for a link and never says whether the email has an account', async () => {
    replies['POST /api/v1/auth/password-reset'] = {
      status: 202,
      body: { data: { accepted: true } },
    }
    replies['GET /api/v1/setup'] = {
      status: 200,
      body: { data: { required: false, emailDelivery: true } },
    }
    const wrapper = await mountPage(import('~/pages/forgot-password.vue'))
    await wrapper.find('input[name="email"]').setValue(' someone@example.com ')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(calls.find((call) => call.method === 'POST')).toMatchObject({
      path: '/api/v1/auth/password-reset',
      body: { email: 'someone@example.com' },
    })
    expect(wrapper.find('[data-test="forgot-sent"]').text()).toContain('If that email')
  })

  it('says up front when this install cannot email a link', async () => {
    replies['GET /api/v1/setup'] = {
      status: 200,
      body: { data: { required: false, emailDelivery: false } },
    }
    const wrapper = await mountPage(import('~/pages/forgot-password.vue'))
    expect(wrapper.find('form').exists()).toBe(false)
    expect(wrapper.get('[data-test="forgot-no-email"]').text()).toContain('cannot send email')
    expect(wrapper.find('a[href="/sign-in"]').exists()).toBe(true)
    expect(calls.some((call) => call.method === 'POST')).toBe(false)
  })

  it('keeps the form when the plane does not say, and tells after submit', async () => {
    replies['POST /api/v1/auth/password-reset'] = {
      status: 202,
      body: { data: { accepted: true, emailDelivery: false } },
    }
    const wrapper = await mountPage(import('~/pages/forgot-password.vue'))
    await wrapper.find('input[name="email"]').setValue('someone@example.com')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[data-test="forgot-sent"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="forgot-no-email"]').exists()).toBe(true)
  })

  it('sets the new password from the link', async () => {
    route.params.token = 'ofr_' + 'b'.repeat(64)
    replies['POST /api/v1/auth/password-reset/complete'] = {
      status: 200,
      body: { data: { login: 'alice', sessionsRevoked: 2 } },
    }
    const wrapper = await mountPage(import('~/pages/reset-password/[token].vue'))
    await wrapper.find('input[name="password"]').setValue('a fresh password')
    await wrapper.find('input[name="confirm"]').setValue('a fresh password')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(calls[0]).toMatchObject({
      path: '/api/v1/auth/password-reset/complete',
      body: { token: route.params.token, password: 'a fresh password' },
    })
    expect(wrapper.find('[data-test="reset-done"]').text()).toContain('alice')
  })

  it('explains an expired link', async () => {
    replies['POST /api/v1/auth/password-reset/complete'] = {
      status: 404,
      body: { error: { code: 'OF_PASSWORD_RESET_INVALID' } },
    }
    const wrapper = await mountPage(import('~/pages/reset-password/[token].vue'))
    await wrapper.find('input[name="password"]').setValue('a fresh password')
    await wrapper.find('input[name="confirm"]').setValue('a fresh password')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').text()).toContain('Ask for a new one')
  })
})

describe('sign-in page', () => {
  it('goes to setup on a fresh installation', async () => {
    replies['GET /console-auth/state'] = { status: 200, body: { data: { legacyBasicAuth: false } } }
    replies['GET /api/v1/setup'] = { status: 200, body: { data: { required: true } } }
    await mountPage(import('~/pages/sign-in.vue'))
    expect(replace).toHaveBeenCalledWith('/setup')
  })

  it('shows a visible checking state while the session check runs', async () => {
    replies['GET /console-auth/state'] = { status: 200, body: { data: { legacyBasicAuth: false } } }
    replies['GET /api/v1/setup'] = { status: 200, body: { data: { required: false } } }
    replies['GET /api/v1/auth/session'] = { status: 401, body: {} }
    const wrapper = mount((await import('~/pages/sign-in.vue')).default as never, {
      global: { components: { UiButton: Button } },
    })
    const checking = wrapper.find('[data-test="signin-checking"]')
    expect(checking.exists()).toBe(true)
    expect(checking.attributes('role')).toBe('status')
    expect(checking.text()).toContain('Checking')
    await flushPromises()
    expect(wrapper.find('[data-test="signin-checking"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('links to the forgotten-password page', async () => {
    replies['GET /console-auth/state'] = { status: 200, body: { data: { legacyBasicAuth: false } } }
    replies['GET /api/v1/setup'] = { status: 200, body: { data: { required: false } } }
    replies['GET /api/v1/auth/session'] = { status: 401, body: {} }
    const wrapper = await mountPage(import('~/pages/sign-in.vue'))
    expect(replace).not.toHaveBeenCalled()
    expect(wrapper.find('a[href="/forgot-password"]').exists()).toBe(true)
  })
})
