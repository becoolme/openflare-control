import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import GitConnections from '~/components/GitConnections.vue'
import Badge from '~/components/ui/Badge.vue'
import Button from '~/components/ui/Button.vue'
import Dialog from '~/components/ui/Dialog.vue'
import Select from '~/components/ui/Select.vue'
import Skeleton from '~/components/ui/Skeleton.vue'
import {
  apiCreateGitConnection,
  apiGitConnection,
  apiPatchGitConnection,
  type GitConnectionInfo,
} from '~/composables/useConsoleApi'
import {
  type GitConnectionDraft,
  isValidGitForgeBaseUrl,
  normalizeGitConnectionCreateDraft,
  normalizeGitConnectionPatchDraft,
  validateGitConnectionDraft,
} from '~/utils/gitDeploy'

const connection: GitConnectionInfo = {
  connectionId: 'gc0123456789abcdef01234567',
  provider: 'gitlab',
  displayName: 'Corp GitLab',
  baseUrl: 'https://gitlab.example.test',
  tokenUsername: 'deploy-bot',
  hasAccessToken: true,
  status: 'ACTIVE',
  webhookPath: '/webhooks/gitlab/gc0123456789abcdef01234567',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  bindings: 3,
}

const draft: GitConnectionDraft = {
  provider: 'gitlab',
  displayName: 'Corp GitLab',
  baseUrl: 'https://gitlab.example.test',
  tokenUsername: 'deploy-bot',
  accessToken: 'abcdefghijklmnopqrstuvwxyz',
  status: 'ACTIVE',
  rotateWebhookSecret: false,
}

const global = {
  components: {
    UiBadge: Badge,
    UiButton: Button,
    UiSelect: Select,
    UiSkeleton: Skeleton,
  },
  stubs: { teleport: true },
}

function mountManager(props: Record<string, unknown> = {}) {
  return mount(GitConnections, {
    props: {
      connections: [connection],
      loading: false,
      error: null,
      pending: false,
      dialogOpen: false,
      editing: false,
      formError: null,
      fieldErrors: {},
      webhookSecret: null,
      webhookSecretPath: null,
      provider: 'gitlab',
      displayName: '',
      baseUrl: '',
      tokenUsername: '',
      accessToken: '',
      status: 'ACTIVE',
      rotateWebhookSecret: false,
      ...props,
    },
    global,
  })
}

describe('git connection validation', () => {
  it('accepts the plane base-url shape and rejects credentials, escapes and fragments', () => {
    expect(isValidGitForgeBaseUrl('https://gitlab.example.com')).toBe(true)
    expect(isValidGitForgeBaseUrl('https://code.example.com:8443/gitea/')).toBe(true)
    expect(isValidGitForgeBaseUrl('http://gitlab.example.com')).toBe(false)
    expect(isValidGitForgeBaseUrl('https://user:token@gitlab.example.com')).toBe(false)
    expect(isValidGitForgeBaseUrl('https://gitlab.example.com/%67')).toBe(false)
    expect(isValidGitForgeBaseUrl('https://gitlab.example.com/git/../gitea')).toBe(false)
    expect(isValidGitForgeBaseUrl('https://gitlab.example.com/git?x=1')).toBe(false)
    expect(isValidGitForgeBaseUrl('https://gitlab.example.com/git#x')).toBe(false)
  })

  it('validates create input before a request', () => {
    expect(validateGitConnectionDraft(draft, 'create')).toBeNull()
    expect(validateGitConnectionDraft({ ...draft, displayName: ' ' }, 'create')).toBe(
      'Invalid display name.'
    )
    expect(validateGitConnectionDraft({ ...draft, accessToken: 'short' }, 'create')).toBe(
      'Invalid access token.'
    )
    expect(validateGitConnectionDraft({ ...draft, tokenUsername: 'bad name' }, 'create')).toBe(
      'Invalid token username.'
    )
  })

  it('normalizes create input without copying a webhook secret into the form', () => {
    expect(normalizeGitConnectionCreateDraft({ ...draft, tokenUsername: ' ' })).toEqual({
      provider: 'gitlab',
      displayName: 'Corp GitLab',
      baseUrl: 'https://gitlab.example.test',
      accessToken: 'abcdefghijklmnopqrstuvwxyz',
    })
    expect(normalizeGitConnectionCreateDraft(draft)).not.toHaveProperty('webhookSecret')
  })

  it('normalizes edit input with explicit username clearing and token replacement semantics', () => {
    expect(
      normalizeGitConnectionPatchDraft({
        ...draft,
        accessToken: '',
        tokenUsername: '',
        status: 'SUSPENDED',
        rotateWebhookSecret: true,
      })
    ).toEqual({
      displayName: 'Corp GitLab',
      status: 'SUSPENDED',
      tokenUsername: null,
      rotateWebhookSecret: true,
    })
    expect(
      normalizeGitConnectionPatchDraft({ ...draft, accessToken: '0123456789abcdef' })
    ).toMatchObject({ accessToken: '0123456789abcdef' })
  })
})

describe('git connection API helpers', () => {
  const fetchMock = vi.fn()
  vi.stubGlobal('$fetch', fetchMock)

  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('creates through the collection route', async () => {
    const input = normalizeGitConnectionCreateDraft(draft)
    fetchMock.mockResolvedValue({ data: { connection, webhookSecret: 'secret-value' } })
    await expect(apiCreateGitConnection(input)).resolves.toEqual({
      connection,
      webhookSecret: 'secret-value',
    })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/git-deploy/connections',
      expect.objectContaining({ method: 'POST', body: input })
    )
  })

  it('reads and patches the item routes the edit dialog uses', async () => {
    fetchMock.mockResolvedValueOnce({ data: { connection } })
    await expect(apiGitConnection(connection.connectionId)).resolves.toEqual({ connection })
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/v1/git-deploy/connections/${connection.connectionId}`,
      expect.objectContaining({ headers: expect.any(Headers) })
    )

    const input = normalizeGitConnectionPatchDraft({
      ...draft,
      accessToken: '',
      rotateWebhookSecret: true,
    })
    fetchMock.mockResolvedValueOnce({ data: { connection, webhookSecret: 'rotated' } })
    await expect(apiPatchGitConnection(connection.connectionId, input)).resolves.toEqual({
      connection,
      webhookSecret: 'rotated',
    })
    expect(fetchMock).toHaveBeenLastCalledWith(
      `/api/v1/git-deploy/connections/${connection.connectionId}`,
      expect.objectContaining({ method: 'PATCH', body: input })
    )
  })
})

describe('GitConnections', () => {
  it('renders connection metadata without exposing token material', () => {
    const wrapper = mountManager()
    expect(wrapper.text()).toContain('Corp GitLab')
    expect(wrapper.text()).toContain('GitLab')
    expect(wrapper.text()).toContain('https://gitlab.example.test')
    expect(wrapper.text()).toContain('deploy-bot')
    expect(wrapper.text()).toContain('ACTIVE')
    expect(wrapper.text()).toContain('3')
    expect(wrapper.text()).not.toContain('abcdefghijklmnopqrstuvwxyz')
  })

  it('emits add and edit intents', async () => {
    const wrapper = mountManager()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Add connection')!
      .trigger('click')
    expect(wrapper.emitted('add')).toHaveLength(1)
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Edit')!
      .trigger('click')
    expect(wrapper.emitted('edit')).toEqual([[connection]])
  })

  it('renders create and edit fields with write-only token semantics', () => {
    const create = mountManager({ dialogOpen: true })
    expect(create.text()).toContain('Add connection')
    expect(create.get('input[type="password"]').attributes('placeholder')).toBe('token')
    expect(create.text()).not.toContain('Replace access token')

    const edit = mountManager({ dialogOpen: true, editing: true })
    expect(edit.text()).toContain('Edit connection')
    expect(edit.text()).toContain('Replace access token')
    expect(edit.get('input[type="password"]').attributes('placeholder')).toBe(
      'leave blank to keep the stored token'
    )
    expect(edit.text()).toContain('Rotate the webhook secret')
    expect(edit.findAll('option').map((option) => option.text())).toEqual([
      'GitLab',
      'Gitea',
      'ACTIVE',
      'SUSPENDED',
      'REMOVED',
    ])
  })

  it('shows the one-time webhook secret in a separate acknowledgment dialog', async () => {
    const wrapper = mountManager({
      webhookSecret: 'generated-secret',
      webhookSecretPath: connection.webhookPath,
    })
    expect(wrapper.get('[data-test="git-connection-webhook-secret"]').text()).toBe(
      'generated-secret'
    )
    expect(wrapper.text()).toContain('shown exactly once')
    expect(wrapper.text()).toContain(connection.webhookPath)
    expect(wrapper.findAllComponents(Dialog)[1]?.props('static')).toBe(true)
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'I saved it')!
      .trigger('click')
    expect(wrapper.emitted('dismissSecret')).toHaveLength(1)
  })

  it('associates a field error with its control and reports edits to the parent', async () => {
    const wrapper = mountManager({
      dialogOpen: true,
      fieldErrors: { baseUrl: 'Invalid request: baseUrl' },
    })
    const input = wrapper.get('#git-connection-base-url')
    expect(input.attributes('aria-invalid')).toBe('true')
    expect(input.attributes('aria-describedby')).toBe('git-connection-base-url-error')
    expect(wrapper.get('#git-connection-base-url-error').text()).toBe('Invalid request: baseUrl')
    await input.setValue('https://gitlab.example.test')
    expect(wrapper.emitted('clearField')).toEqual([['baseUrl']])
  })

  it('renders empty, loading and server-error states inline', () => {
    expect(mountManager({ connections: [] }).text()).toContain('No self-hosted connections')
    expect(mountManager({ loading: true }).text()).toContain('Loading…')
    const errored = mountManager({ error: 'database unavailable', errorCode: 'OF_BAD_REQUEST' })
    expect(errored.get('[role="alert"]').text()).toContain('database unavailable')
    expect(errored.get('[role="alert"] span.mono').text()).toBe('OF_BAD_REQUEST')
  })
})
