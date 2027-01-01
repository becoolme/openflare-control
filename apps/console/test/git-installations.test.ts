import { mount } from '@vue/test-utils'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import OperatorSetup from '~/components/OperatorSetup.vue'
import GitInstallations from '~/components/GitInstallations.vue'
import Badge from '~/components/ui/Badge.vue'
import Button from '~/components/ui/Button.vue'
import Skeleton from '~/components/ui/Skeleton.vue'
import {
  apiPutGitInstallation,
  type GitInstallationInfo,
  type GitInstallationInput,
} from '~/composables/useConsoleApi'
import { translate } from '~/composables/useI18n'
import {
  type GitInstallationDraft,
  gitInstallationInputFrom,
  gitInstallationValidationKey,
  isValidGitInstallationId,
  isValidGitSecretReference,
  normalizeGitInstallationDraft,
  validateGitInstallationDraft,
} from '~/utils/gitDeploy'

const installation: GitInstallationInfo = {
  installationId: '12345',
  appId: '777',
  accountLogin: 'openflare-test',
  accountType: 'Organization',
  status: 'ACTIVE',
  privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
  webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  bindings: 2,
}

/** Renders NuxtLink as a plain anchor so tests do not need a router. */
const NuxtLink = defineComponent({
  inheritAttrs: false,
  props: { to: { type: [String, Object], required: true } },
  setup(props, { slots, attrs }) {
    return () => h('a', { ...attrs, href: String(props.to), 'data-link': '' }, slots.default?.())
  },
})

const global = {
  components: {
    OperatorSetup,
    NuxtLink,
    UiBadge: Badge,
    UiButton: Button,
    UiSkeleton: Skeleton,
  },
  stubs: { teleport: true },
}

function mountManager(props: Record<string, unknown> = {}) {
  return mount(GitInstallations, {
    props: {
      installations: [installation],
      loading: false,
      unavailable: false,
      error: null,
      loadError: null,
      pending: false,
      dialogOpen: false,
      editing: false,
      formError: null,
      fieldErrors: {},
      installationId: '',
      appId: '',
      accountLogin: '',
      accountType: 'Organization',
      status: 'ACTIVE',
      privateKeySecretRef: '',
      webhookSecretRef: '',
      ...props,
    },
    global,
  })
}

const validDraft: GitInstallationDraft = {
  installationId: '12345',
  appId: '777',
  accountLogin: 'openflare-test',
  accountType: 'Organization',
  status: 'ACTIVE',
  privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
  webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
}

describe('git installation validation', () => {
  it('mirrors the plane numeric id and secret-reference shapes', () => {
    expect(isValidGitInstallationId('1')).toBe(true)
    expect(isValidGitInstallationId('9'.repeat(39))).toBe(true)
    expect(isValidGitInstallationId('')).toBe(false)
    expect(isValidGitInstallationId('012345x')).toBe(false)
    expect(isValidGitInstallationId('9'.repeat(40))).toBe(false)

    expect(isValidGitSecretReference('file:/run/secrets/github_app_private_key')).toBe(true)
    expect(isValidGitSecretReference('env-file:GITHUB_APP_PRIVATE_KEY_FILE')).toBe(true)
    expect(isValidGitSecretReference(`file:/${'a'.repeat(512)}`)).toBe(true)
    expect(isValidGitSecretReference(`file:/${'a'.repeat(513)}`)).toBe(false)
    expect(isValidGitSecretReference('file:relative-secret')).toBe(false)
    expect(isValidGitSecretReference('file:/run/secrets/has space')).toBe(false)
    expect(isValidGitSecretReference('env-file:lowercase')).toBe(false)
    expect(isValidGitSecretReference('env:GITHUB_APP_PRIVATE_KEY')).toBe(false)
    expect(isValidGitSecretReference('GITHUB_APP_PRIVATE_KEY')).toBe(false)
    expect(isValidGitSecretReference('-----BEGIN PRIVATE KEY-----abc')).toBe(false)
  })

  it('normalizes a draft to the strict upsert body without putting the id in it', () => {
    const padded = {
      ...validDraft,
      installationId: ' 12345 ',
      appId: ' 777 ',
      accountLogin: ' openflare-test ',
      privateKeySecretRef: ' file:/run/secrets/github_app_private_key ',
      webhookSecretRef: ' env-file:GITHUB_WEBHOOK_SECRET_FILE ',
    }
    expect(validateGitInstallationDraft(padded)).toBeNull()
    const normalized = normalizeGitInstallationDraft(padded)
    expect(normalized).toEqual({
      installationId: '12345',
      input: {
        appId: '777',
        accountLogin: 'openflare-test',
        accountType: 'Organization',
        status: 'ACTIVE',
        privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
        webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
      },
    })
    expect(normalized.input).not.toHaveProperty('installationId')
  })

  it('returns concise field errors before any server request is needed', () => {
    expect(validateGitInstallationDraft({ ...validDraft, installationId: 'abc' })).toBe(
      'invalidInstallationId'
    )
    expect(validateGitInstallationDraft({ ...validDraft, appId: 'x777' })).toBe('invalidAppId')
    expect(validateGitInstallationDraft({ ...validDraft, accountLogin: '   ' })).toBe(
      'invalidAccountLogin'
    )
    expect(
      validateGitInstallationDraft({ ...validDraft, privateKeySecretRef: 'env:GITHUB_KEY' })
    ).toBe('invalidPrivateKeySecretRef')
    expect(
      validateGitInstallationDraft({ ...validDraft, webhookSecretRef: 'file:relative-secret' })
    ).toBe('invalidWebhookSecretRef')
  })

  it('maps structural validation errors into both locale catalogs', () => {
    for (const error of [
      'invalidInstallationId',
      'invalidAppId',
      'invalidAccountLogin',
      'invalidAccountType',
      'invalidStatus',
      'invalidPrivateKeySecretRef',
      'invalidWebhookSecretRef',
    ] as const) {
      const key = gitInstallationValidationKey(error)
      expect(translate('en', key)).not.toBe(key)
      expect(translate('zh-CN', key)).not.toBe(translate('en', key))
    }
  })

  it('builds row-transition upserts that only replace status', () => {
    expect(gitInstallationInputFrom(installation, 'SUSPENDED')).toEqual({
      appId: installation.appId,
      accountLogin: installation.accountLogin,
      accountType: installation.accountType,
      status: 'SUSPENDED',
      privateKeySecretRef: installation.privateKeySecretRef,
      webhookSecretRef: installation.webhookSecretRef,
    })
  })
})

describe('apiPutGitInstallation', () => {
  const fetchMock = vi.fn()
  vi.stubGlobal('$fetch', fetchMock)

  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('puts the strict body at the installation id path', async () => {
    const input: GitInstallationInput = gitInstallationInputFrom(installation)
    fetchMock.mockResolvedValue({ data: { installation } })
    await expect(apiPutGitInstallation('12345', input)).resolves.toEqual({ installation })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/git-deploy/installations/12345',
      expect.objectContaining({
        method: 'PUT',
        body: input,
      })
    )
    const options = fetchMock.mock.calls[0]?.[1] as { headers: Headers }
    expect(options.headers.get('x-openflare-console-request')).toBe('1')
    expect(input).not.toHaveProperty('installationId')
  })

  it('preserves typed server errors for inline display', async () => {
    fetchMock.mockRejectedValue({
      statusCode: 400,
      data: {
        error: { message: 'Invalid request: privateKeySecretRef', code: 'OF_BAD_REQUEST' },
      },
    })
    await expect(
      apiPutGitInstallation('12345', gitInstallationInputFrom(installation))
    ).rejects.toMatchObject({
      status: 400,
      message: 'Invalid request: privateKeySecretRef',
      code: 'OF_BAD_REQUEST',
    })
  })
})

describe('GitInstallations', () => {
  it('renders installation, account, status, secret-reference and binding metadata', () => {
    const wrapper = mountManager()
    expect(wrapper.text()).toContain('Prefer the GitHub App flow above')
    expect(wrapper.get('[data-test="git-installations-docs-link"]').attributes('href')).toBe(
      'https://docs.openflare.app/guides/console-setup/#github-installations'
    )
    expect(wrapper.text()).toContain('openflare-test')
    expect(wrapper.text()).toContain('12345')
    expect(wrapper.text()).toContain('777')
    expect(wrapper.text()).toContain('Organization')
    expect(wrapper.text()).toContain('ACTIVE')
    expect(wrapper.text()).toContain('file:/run/secrets/github_app_private_key')
    expect(wrapper.text()).toContain('env-file:GITHUB_WEBHOOK_SECRET_FILE')
    expect(wrapper.text()).toContain('Bindings')
    expect(wrapper.text()).toContain('2')
    expect(wrapper.text()).not.toContain('secret-value')
  })

  it('emits add, edit and status transitions without inventing endpoints', async () => {
    const wrapper = mountManager()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Add installation')!
      .trigger('click')
    expect(wrapper.emitted('add')).toHaveLength(1)

    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Edit')!
      .trigger('click')
    expect(wrapper.emitted('edit')).toEqual([[installation]])

    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Suspend')!
      .trigger('click')
    expect(wrapper.emitted('transition')).toEqual([[installation, 'SUSPENDED']])

    const suspended = mountManager({
      installations: [{ ...installation, status: 'SUSPENDED' as const }],
    })
    await suspended
      .findAll('button')
      .find((button) => button.text() === 'Activate')!
      .trigger('click')
    expect(suspended.emitted('transition')).toEqual([
      [{ ...installation, status: 'SUSPENDED' }, 'ACTIVE'],
    ])
  })

  it('renders empty, unavailable, loading and server-error states inline', () => {
    expect(mountManager({ installations: [] }).text()).toContain('No installations')
    expect(mountManager({ loading: true }).text()).toContain('Loading…')
    expect(mountManager({ unavailable: true, installations: [] }).text()).toContain(
      'Not configured'
    )
    const errored = mountManager({ error: 'database unavailable' })
    expect(errored.get('[role="alert"]').text()).toBe('database unavailable')
    const coded = mountManager({
      error: 'database unavailable',
      errorCode: 'OF_GITHUB_INSTALLATION_INACTIVE',
    })
    expect(coded.get('[role="alert"]').text()).toContain('database unavailable')
    expect(coded.get('[role="alert"] span.mono').text()).toBe('OF_GITHUB_INSTALLATION_INACTIVE')
  })

  it('distinguishes a load outage from unconfigured and emits retry', async () => {
    const failed = mountManager({
      installations: [],
      unavailable: true,
      loadError: 'control plane unavailable',
    })
    const failure = failed.get('[data-test="git-installations-load-error"]')
    expect(failure.text()).toContain('GitHub installations could not be loaded')
    expect(failure.text()).toContain('control plane unavailable')
    expect(failed.text()).not.toContain('Not configured')
    expect(failed.text()).not.toContain('No installations')
    const add = failed.findAll('button').find((button) => button.text() === 'Add installation')!
    expect(add.attributes('disabled')).toBeDefined()

    await failure
      .findAll('button')
      .find((button) => button.text() === 'Retry')!
      .trigger('click')
    expect(failed.emitted('refresh')).toHaveLength(1)

    const stale = mountManager({ loadError: 'control plane unavailable' })
    expect(stale.text()).toContain('openflare-test')
    expect(stale.get('[data-test="git-installations-load-error"]').exists()).toBe(true)
  })

  it('renders the registration form with external references only and emits input/save/cancel', async () => {
    const wrapper = mountManager({ dialogOpen: true })
    expect(wrapper.text()).toContain('Add installation')
    const hint = wrapper.get('[data-test="git-installations-secret-ref-hint"]').text()
    expect(hint).toContain('secret reference names a server-side file')
    expect(hint).toContain('file:/path')
    expect(hint).toContain('env-file:NAME')
    const idInput = wrapper.get('input[inputmode="numeric"]')
    await idInput.setValue('12345')
    expect(wrapper.emitted('update:installationId')).toEqual([['12345']])
    expect(
      wrapper.get('input[placeholder="file:/run/secrets/github_app_private_key"]').exists()
    ).toBe(true)
    expect(wrapper.get('input[placeholder="env-file:GITHUB_WEBHOOK_SECRET_FILE"]').exists()).toBe(
      true
    )
    expect(wrapper.find('input[type="password"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Private key value')
    expect(wrapper.text()).not.toContain('Webhook secret value')

    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('save')).toHaveLength(1)
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Cancel')!
      .trigger('click')
    expect(wrapper.emitted('cancel')).toHaveLength(1)
  })

  it('keeps the id stable while editing and exposes every plane status', () => {
    const wrapper = mountManager({
      dialogOpen: true,
      editing: true,
      installationId: installation.installationId,
      appId: installation.appId,
      accountLogin: installation.accountLogin,
      privateKeySecretRef: installation.privateKeySecretRef,
      webhookSecretRef: installation.webhookSecretRef,
    })
    expect(wrapper.text()).toContain('Edit installation')
    const idInput = wrapper.get('input[inputmode="numeric"]')
    expect(idInput.attributes('disabled')).toBeDefined()
    const options = wrapper
      .get('select')
      .findAll('option')
      .map((option) => option.text())
    // The first select is account type; find the status select by its values.
    const allOptions = wrapper.findAll('option').map((option) => option.text())
    expect(options).toEqual(['Organization', 'User'])
    expect(allOptions).toEqual(['Organization', 'User', 'ACTIVE', 'SUSPENDED'])
  })

  it('associates a field error with its control and reports edits to the parent', async () => {
    const wrapper = mountManager({
      dialogOpen: true,
      fieldErrors: { privateKeySecretRef: 'Invalid request: privateKeySecretRef' },
    })
    const input = wrapper.get('#git-installation-private-key-secret-ref')
    expect(input.attributes('aria-invalid')).toBe('true')
    expect(input.attributes('aria-describedby')).toBe(
      'git-installation-private-key-secret-ref-error'
    )
    expect(wrapper.get('#git-installation-private-key-secret-ref-error').text()).toBe(
      'Invalid request: privateKeySecretRef'
    )
    await input.setValue('file:/run/secrets/github_app_private_key')
    expect(wrapper.emitted('clearField')).toEqual([['privateKeySecretRef']])
  })

  it('shows form validation and server errors inside the dialog', () => {
    const wrapper = mountManager({ dialogOpen: true, formError: 'Invalid request: appId' })
    expect(wrapper.get('form [role="alert"]').text()).toBe('Invalid request: appId')
    const coded = mountManager({
      dialogOpen: true,
      formError: 'Invalid request: appId',
      formErrorCode: 'OF_BAD_REQUEST',
    })
    expect(coded.get('form [role="alert"] span.mono').text()).toBe('OF_BAD_REQUEST')
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})
