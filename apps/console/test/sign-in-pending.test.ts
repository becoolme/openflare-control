import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SignInPage from '~/pages/sign-in.vue'
import UiButton from '~/components/ui/Button.vue'

vi.mock('vue-router', () => ({ useRoute: () => ({ query: {} }) }))

const fetchMock = vi.fn()
let verifyGate: Promise<unknown> | null = null
let signOutGate: Promise<unknown> | null = null

const response = (body: unknown, ok = true, status = 200) => ({
  ok,
  status,
  headers: { get: () => null },
  json: async () => body,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

beforeEach(() => {
  fetchMock.mockReset()
  verifyGate = null
  signOutGate = null
  vi.stubGlobal('definePageMeta', () => undefined)
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/console-auth/state') return response({ data: {} })
    if (url === '/api/v1/setup') return response({ data: { required: false } })
    if (url === '/api/v1/auth/session')
      return response({
        data: {
          secondFactorRequired: true,
          secondFactorMethods: ['totp', 'recovery'],
          principal: { kind: 'admin', login: 'admin' },
        },
      })
    if (url === '/api/v1/auth/verify') {
      if (verifyGate) return verifyGate
      return response({ data: {} })
    }
    if (url === '/api/v1/auth/sign-out') {
      if (signOutGate) return signOutGate
      return response({ data: { signedOut: true } })
    }
    throw new Error('unexpected fetch ' + url)
  })
})
afterEach(() => vi.unstubAllGlobals())

function mountPage() {
  return mount(SignInPage, {
    global: {
      components: { UiButton },
      stubs: { LanguageSwitcher: true, ShellLogo: true, UiSelect: true },
    },
  })
}

async function mountSecondStep() {
  const wrapper = mountPage()
  await flushPromises()
  expect(wrapper.find('[data-test="second-factor"]').exists()).toBe(true)
  return wrapper
}

const signOutCalls = () =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes('/auth/sign-out')).length

describe('sign-in second-factor pending guards', () => {
  it('keeps method switching and Start over inert while verification is pending', async () => {
    const wrapper = await mountSecondStep()
    await wrapper.get('input[name="code"]').setValue('123456')
    const switchButton = wrapper.get('[data-test="switch-method-recovery"]')
    const startOverButton = wrapper.findAll('button').find((b) => b.text() === 'Start over')!
    expect(switchButton.attributes('disabled')).toBeUndefined()
    expect(startOverButton.attributes('disabled')).toBeUndefined()

    const gate = deferred<unknown>()
    verifyGate = gate.promise
    const verifying = wrapper.get('[data-test="second-factor"]').trigger('submit')
    await flushPromises()
    expect(switchButton.attributes('disabled')).toBeDefined()
    expect(startOverButton.attributes('disabled')).toBeDefined()

    // Attempts mid-flight must not switch method, clear the code, or sign out.
    await switchButton.trigger('click')
    await startOverButton.trigger('click')
    await flushPromises()
    expect((wrapper.get('input[name="code"]').element as HTMLInputElement).value).toBe('123456')
    expect(signOutCalls()).toBe(0)

    // The session-ended path still signs out from inside verify(), whose own
    // pending flag is set, and lands back on the password step.
    gate.resolve(response({ error: { code: 'OF_SESSION_INVALID' } }, false, 401))
    await verifying
    await flushPromises()
    expect(signOutCalls()).toBe(1)
    expect(wrapper.text()).toContain('The sign-in expired. Sign in again.')
    expect(wrapper.find('input[name="login"]').exists()).toBe(true)
  })

  it('issues one sign-out POST for a double-clicked Start over', async () => {
    const wrapper = await mountSecondStep()
    const gate = deferred<unknown>()
    signOutGate = gate.promise
    const startOverButton = wrapper.findAll('button').find((b) => b.text() === 'Start over')!

    const first = startOverButton.trigger('click')
    await flushPromises()
    expect(signOutCalls()).toBe(1)
    expect(startOverButton.attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-test="switch-method-recovery"]').attributes('disabled')).toBeDefined()

    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Start over')!
      .trigger('click')
    await flushPromises()
    expect(signOutCalls()).toBe(1)

    gate.resolve(response({ data: { signedOut: true } }))
    await first
    await flushPromises()
    expect(wrapper.find('input[name="login"]').exists()).toBe(true)
  })
})
