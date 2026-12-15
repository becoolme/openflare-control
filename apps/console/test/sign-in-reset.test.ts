import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import SignInPage from '~/pages/sign-in.vue'
import UiButton from '~/components/ui/Button.vue'

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)
vi.stubGlobal('definePageMeta', () => undefined)

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

async function mountPage(query = '') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/sign-in', component: { template: '<div />' } }],
  })
  await router.push(`/sign-in${query}`)
  await router.isReady()
  const wrapper = mount(SignInPage, {
    global: { plugins: [router], components: { UiButton } },
  })
  await flushPromises()
  return wrapper
}

async function openReset(wrapper: ReturnType<typeof mount>) {
  await wrapper.get('[data-test="forgot-password"]').trigger('click')
  await flushPromises()
}

describe('sign-in forgot-password flow', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/console-auth/state') return json({ data: { legacyBasicAuth: false } })
      if (url === '/api/v1/auth/session')
        return json({ error: { code: 'OF_SESSION_REQUIRED' } }, 401)
      throw new Error(`unexpected fetch: ${url}`)
    })
  })

  it('shows the completed-reset notice without treating it as an error', async () => {
    const wrapper = await mountPage('?passwordReset=1')
    expect(wrapper.text()).toContain('Your password was changed. Sign in with the new password.')
  })

  it('requests a reset by email and shows the indiscriminate accepted response', async () => {
    const wrapper = await mountPage()
    await openReset(wrapper)
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/password-reset')
        return json({ data: { accepted: true, emailDelivery: true } }, 202)
      throw new Error(`unexpected fetch: ${url}`)
    })
    await wrapper.get('input[name="reset-email"]').setValue('member@example.com')
    await wrapper.get('form.signin-reset-form').trigger('submit')
    await flushPromises()
    const call = fetchMock.mock.calls.find(([url]) => url === '/api/v1/auth/password-reset')
    expect(JSON.parse((call?.[1] as RequestInit).body as string)).toEqual({
      email: 'member@example.com',
    })
    expect(wrapper.text()).toContain(
      'If that address belongs to a user, a reset link is on its way.'
    )
  })

  it('shows manual hand-over copy when the installation cannot send email', async () => {
    const wrapper = await mountPage()
    await openReset(wrapper)
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/password-reset')
        return json({ data: { accepted: true, emailDelivery: false } }, 202)
      throw new Error(`unexpected fetch: ${url}`)
    })
    await wrapper.get('input[name="reset-email"]').setValue('member@example.com')
    await wrapper.get('form.signin-reset-form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('ask an administrator for a reset link')
  })

  it('surfaces a rate-limit answer with its retry delay', async () => {
    const wrapper = await mountPage()
    await openReset(wrapper)
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/password-reset') {
        return json({ error: { code: 'OF_RATE_LIMITED', message: 'Too many attempts' } }, 429, {
          'retry-after': '90',
        })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    await wrapper.get('input[name="reset-email"]').setValue('member@example.com')
    await wrapper.get('form.signin-reset-form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Try again in 90 seconds')
  })

  it('explains when the console refuses the reset request on insecure HTTP', async () => {
    const wrapper = await mountPage()
    await openReset(wrapper)
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/password-reset') {
        return json({ error: { code: 'OF_CONSOLE_INSECURE_ORIGIN', message: 'needs HTTPS' } }, 400)
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    await wrapper.get('input[name="reset-email"]').setValue('member@example.com')
    await wrapper.get('form.signin-reset-form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('This account link needs HTTPS')
  })
})
