import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import GitHubAppSettings from '~/components/GitHubAppSettings.vue'
import Badge from '~/components/ui/Badge.vue'
import Button from '~/components/ui/Button.vue'
import Dialog from '~/components/ui/Dialog.vue'
import Select from '~/components/ui/Select.vue'
import Skeleton from '~/components/ui/Skeleton.vue'
import type { GitHubAppInfo } from '~/composables/useConsoleApi'

const startInstall = vi.hoisted(() => vi.fn())

vi.mock('~/composables/useConsoleApi', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, apiStartGitHubAppInstall: startInstall }
})

beforeEach(() => {
  startInstall.mockReset()
})

vi.stubGlobal('ref', ref)
vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))

const app: GitHubAppInfo = {
  appId: '987654',
  slug: 'openflare-console',
  ownerLogin: 'openflare',
  ownerType: 'Organization',
  credentialSource: 'MANIFEST',
  status: 'ACTIVE',
  hasPrivateKey: true,
  hasWebhookSecret: true,
  hasClientSecret: true,
  clientId: 'Iv1.client',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
}

const global = {
  components: {
    UiButton: Button,
    UiBadge: Badge,
    UiDialog: Dialog,
    UiSelect: Select,
    UiSkeleton: Skeleton,
  },
  stubs: { teleport: true },
}

function mountApp(props: Record<string, unknown> = {}) {
  return mount(GitHubAppSettings, {
    props: { apps: [app], loading: false, error: null, ...props },
    global,
  })
}

describe('GitHub App settings card', () => {
  it('shows the stored App identity and credential presence without secret values', () => {
    const wrapper = mountApp()
    expect(wrapper.text()).toContain('openflare-console')
    expect(wrapper.text()).toContain('987654')
    expect(wrapper.text()).toContain('key sealed')
    expect(wrapper.text()).toContain('Install')
    expect(wrapper.text()).toContain('Rotate key')
    expect(wrapper.text()).not.toContain('private-key')
  })

  it('offers creation and connection when no App is stored', () => {
    const wrapper = mountApp({ apps: [] })
    expect(wrapper.text()).toContain('No GitHub App yet')
    expect(wrapper.text()).toContain('Create GitHub App')
    expect(wrapper.text()).toContain('Connect existing')
  })

  it('opens the create dialog with owner choices', async () => {
    const wrapper = mountApp({ apps: [] })
    const create = wrapper
      .findAll('button')
      .find((button) => button.text().includes('Create GitHub App'))
    expect(create).toBeTruthy()
    await create!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Personal account')
    expect(wrapper.text()).toContain('Organization')
  })

  it('shows per-field connect validation errors instead of one detached failure', async () => {
    const wrapper = mountApp({ apps: [] })
    const connect = wrapper.findAll('button').find((button) => button.text() === 'Connect existing')
    expect(connect).toBeTruthy()
    await connect!.trigger('click')
    await flushPromises()

    const form = wrapper
      .findAll('form')
      .find((candidate) => candidate.find('input[type="file"]').exists())!
    await form.trigger('submit')
    await flushPromises()

    expect(wrapper.get('#github-connect-appId-error').text()).toContain('App ID')
    expect(wrapper.get('#github-connect-privateKeyPem-error').text()).toContain('private key')
    expect(wrapper.get('#github-connect-webhookSecret-error').text()).toContain('at least 16')
    expect(wrapper.get('#github-connect-appId').attributes('aria-invalid')).toBe('true')
    expect(wrapper.get('#github-connect-appId').attributes('aria-describedby')).toBe(
      'github-connect-appId-error'
    )
    expect(wrapper.emitted('refresh')).toBeUndefined()
  })

  it('does not navigate when the install URL is not https on github.com', async () => {
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined)
    try {
      for (const url of [
        'javascript:alert(1)',
        'http://github.com/apps/openflare-console/installations/new',
        'https://evil.example/apps/openflare-console/installations/new',
        'https://github.com.evil.example/apps/openflare-console/installations/new',
        'https://user@github.com/apps/openflare-console/installations/new',
        '//github.com/apps/openflare-console/installations/new',
      ]) {
        startInstall.mockResolvedValueOnce({ url })
        const wrapper = mountApp()
        await wrapper
          .findAll('button')
          .find((button) => button.text() === 'Install')!
          .trigger('click')
        await flushPromises()

        expect(assign, url).not.toHaveBeenCalled()
        expect(wrapper.text()).toContain('GitHub App install could not start')
        wrapper.unmount()
      }
    } finally {
      assign.mockRestore()
    }
  })

  it('navigates to an https github.com install URL', async () => {
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined)
    try {
      const url = 'https://github.com/apps/openflare-console/installations/new?state=abc'
      startInstall.mockResolvedValueOnce({ url })
      const wrapper = mountApp()
      await wrapper
        .findAll('button')
        .find((button) => button.text() === 'Install')!
        .trigger('click')
      await flushPromises()

      expect(assign).toHaveBeenCalledWith(url)
      wrapper.unmount()
    } finally {
      assign.mockRestore()
    }
  })
})
