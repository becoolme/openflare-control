import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SignInPage from '~/pages/sign-in.vue'
import UiButton from '~/components/ui/Button.vue'
import UiField from '~/components/ui/Field.vue'

vi.mock('vue-router', () => ({ useRoute: () => ({ query: {} }) }))

const webauthn = vi.hoisted(() => ({
  supported: true,
  autofill: false,
  startAuthentication: vi.fn(),
  cancelCeremony: vi.fn(),
}))
vi.mock('@simplewebauthn/browser', async (original) => ({
  ...(await original<typeof import('@simplewebauthn/browser')>()),
  browserSupportsWebAuthn: () => webauthn.supported,
  browserSupportsWebAuthnAutofill: async () => webauthn.autofill,
  startAuthentication: webauthn.startAuthentication,
  WebAuthnAbortService: { cancelCeremony: webauthn.cancelCeremony },
}))

const fetchMock = vi.fn()
const assign = vi.fn()
const assertion = { id: 'cred', rawId: 'cred', type: 'public-key', response: {} }
const options = { challenge: 'abc', allowCredentials: [], userVerification: 'required' }

const response = (body: unknown, status = 200, retryAfter: string | null = null) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name: string) => (name === 'retry-after' ? retryAfter : null) },
  json: async () => body,
})

let optionsAnswer: () => ReturnType<typeof response>
let signInAnswer: () => ReturnType<typeof response>

beforeEach(() => {
  fetchMock.mockReset()
  assign.mockReset()
  webauthn.supported = true
  webauthn.autofill = false
  webauthn.startAuthentication.mockReset()
  webauthn.startAuthentication.mockResolvedValue(assertion)
  webauthn.cancelCeremony.mockReset()
  optionsAnswer = () =>
    response({ data: { options, expiresAt: new Date(Date.now() + 120_000).toISOString() } })
  signInAnswer = () =>
    response({ data: { principal: { kind: 'admin', login: 'admin' }, aal: 2 } }, 201)
  vi.stubGlobal('definePageMeta', () => undefined)
  vi.stubGlobal('fetch', fetchMock)
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true })
  vi.spyOn(window, 'location', 'get').mockReturnValue({
    ...window.location,
    origin: window.location.origin,
    assign,
    replace: vi.fn(),
  } as unknown as Location)
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/console-auth/state') return response({ data: {} })
    if (url === '/api/v1/setup') return response({ data: { required: false } })
    if (url === '/api/v1/auth/session')
      return response({ error: { code: 'OF_SESSION_REQUIRED' } }, 401)
    if (url === '/api/v1/auth/passkey/options') return optionsAnswer()
    if (url === '/api/v1/auth/passkey/sign-in') return signInAnswer()
    throw new Error('unexpected fetch ' + url)
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function mountPage() {
  const wrapper = mount(SignInPage, {
    global: {
      components: { UiButton, UiField },
      stubs: { LanguageSwitcher: true, ShellLogo: true, UiSelect: true },
    },
  })
  await flushPromises()
  return wrapper
}

const calls = (path: string) => fetchMock.mock.calls.filter(([url]) => url === path)

describe('sign-in page: passwordless passkey sign-in', () => {
  it('signs in with a passkey from the button and lands on the console', async () => {
    const wrapper = await mountPage()
    const button = wrapper.get('[data-test="passkey-sign-in"]')
    expect(button.text()).toBe('Sign in with a passkey')
    await button.trigger('click')
    await flushPromises()

    expect(webauthn.startAuthentication).toHaveBeenCalledWith({
      optionsJSON: options,
      useBrowserAutofill: false,
    })
    const [[, init]] = calls('/api/v1/auth/passkey/sign-in')
    expect(init.headers['x-openflare-console-request']).toBe('1')
    // The pending sign-in id lives in an HttpOnly cookie, never in the body.
    expect(JSON.parse(init.body)).toEqual({ response: assertion })
    expect(assign).toHaveBeenCalledWith('/')
  })

  it('sends a member to the workspace', async () => {
    signInAnswer = () => response({ data: { principal: { kind: 'member', login: 'ann' } } }, 201)
    const wrapper = await mountPage()
    await wrapper.get('[data-test="passkey-sign-in"]').trigger('click')
    await flushPromises()
    expect(assign).toHaveBeenCalledWith('/workspace')
  })

  it('explains the password fallback when no passkey was used', async () => {
    webauthn.startAuthentication.mockRejectedValue(
      Object.assign(new Error('nope'), { name: 'NotAllowedError' })
    )
    const wrapper = await mountPage()
    await wrapper.get('[data-test="passkey-sign-in"]').trigger('click')
    await flushPromises()
    const alert = wrapper.get('[role="alert"]').text()
    expect(alert).toContain('password and second factor')
    expect(calls('/api/v1/auth/passkey/sign-in')).toHaveLength(0)
    expect(assign).not.toHaveBeenCalled()
  })

  it.each([
    ['OF_PASSKEY_SIGN_IN_FAILED', 'That passkey was not accepted.'],
    ['OF_PASSKEY_SIGN_IN_EXPIRED', 'The passkey sign-in expired. Try again.'],
  ])('reports a %s refusal', async (code, text) => {
    signInAnswer = () => response({ error: { code } }, 401)
    const wrapper = await mountPage()
    await wrapper.get('[data-test="passkey-sign-in"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain(text)
    expect(assign).not.toHaveBeenCalled()
    // The password form stays usable.
    expect(wrapper.find('input[name="password"]').exists()).toBe(true)
  })

  it('reports the sign-in rate limit with its wait', async () => {
    signInAnswer = () => response({ error: { code: 'OF_RATE_LIMITED' } }, 429, '30')
    const wrapper = await mountPage()
    await wrapper.get('[data-test="passkey-sign-in"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe('Too many attempts. Try again in 30 seconds.')
  })

  it('drops the button when the plane has no passkey relying party', async () => {
    optionsAnswer = () => response({ error: { code: 'OF_PASSKEYS_UNAVAILABLE' } }, 409)
    const wrapper = await mountPage()
    await wrapper.get('[data-test="passkey-sign-in"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="passkey-sign-in"]').exists()).toBe(false)
    expect(wrapper.get('[role="alert"]').text()).toContain('Sign in with your password')
    expect(webauthn.startAuthentication).not.toHaveBeenCalled()
  })

  it('offers no passkey button where the browser cannot use passkeys', async () => {
    webauthn.supported = false
    const wrapper = await mountPage()
    expect(wrapper.find('[data-test="passkey-sign-in"]').exists()).toBe(false)
    expect(wrapper.get('input[name="login"]').attributes('autocomplete')).toBe('username')
    expect(calls('/api/v1/auth/passkey/options')).toHaveLength(0)
  })

  it('offers saved passkeys in the login autofill where supported', async () => {
    webauthn.autofill = true
    webauthn.startAuthentication.mockImplementation(() => new Promise(() => undefined))
    const wrapper = await mountPage()
    expect(wrapper.get('input[name="login"]').attributes('autocomplete')).toBe('username webauthn')
    expect(webauthn.startAuthentication).toHaveBeenCalledWith({
      optionsJSON: options,
      useBrowserAutofill: true,
    })
    wrapper.unmount()
  })

  it('quietly drops passkey sign-in when the autofill offer finds it unavailable', async () => {
    webauthn.autofill = true
    optionsAnswer = () => response({ error: { code: 'OF_PASSKEYS_UNAVAILABLE' } }, 409)
    const wrapper = await mountPage()
    expect(wrapper.find('[data-test="passkey-sign-in"]').exists()).toBe(false)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.get('input[name="login"]').attributes('autocomplete')).toBe('username')
    expect(webauthn.startAuthentication).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('signs in from the autofill offer', async () => {
    webauthn.autofill = true
    const wrapper = await mountPage()
    await flushPromises()
    expect(calls('/api/v1/auth/passkey/sign-in')).toHaveLength(1)
    expect(assign).toHaveBeenCalledWith('/')
    wrapper.unmount()
  })

  it('ends the autofill offer when the button is used', async () => {
    webauthn.autofill = true
    webauthn.startAuthentication.mockImplementationOnce(() => new Promise(() => undefined))
    const wrapper = await mountPage()
    await wrapper.get('[data-test="passkey-sign-in"]').trigger('click')
    await flushPromises()
    expect(webauthn.cancelCeremony).toHaveBeenCalled()
    expect(webauthn.startAuthentication).toHaveBeenLastCalledWith({
      optionsJSON: options,
      useBrowserAutofill: false,
    })
    expect(assign).toHaveBeenCalledWith('/')
    wrapper.unmount()
  })
})
