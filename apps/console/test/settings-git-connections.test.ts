import { flushPromises, mount } from '@vue/test-utils'
import {
  computed,
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
  watchEffect,
} from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import OperatorSetup from '~/components/OperatorSetup.vue'
import SettingsIntegrations from '~/components/SettingsIntegrations.vue'
import GitConnections from '~/components/GitConnections.vue'
import GitInstallations from '~/components/GitInstallations.vue'
import GitProviderRemoveDialog, {
  type GitProviderRemoveTarget,
} from '~/components/GitProviderRemoveDialog.vue'
import { useAction } from '~/composables/useAction'
import {
  ConsoleApiError,
  type GitConnectionInfo,
  type GitInstallationInfo,
} from '~/composables/useConsoleApi'

const mocks = vi.hoisted(() => ({
  consoleApi: vi.fn(async (path: string) =>
    path === '/api/v1/cells'
      ? { cells: [{ cellId: 'local' }] }
      : {
          bindings: [
            { installationId: '12345', workerName: 'site', cellId: 'local', teamId: 'dev' },
          ],
        }
  ),
  ConsoleApiError: class ConsoleApiError extends Error {
    constructor(
      public status: number,
      message: string
    ) {
      super(message)
    }
  },
  status: vi.fn(),
  job: vi.fn(),
  check: vi.fn(),
  startUpdate: vi.fn(),
  gitConnections: vi.fn(),
  createGitConnection: vi.fn(),
  gitConnection: vi.fn(),
  patchGitConnection: vi.fn(),
  gitInstallations: vi.fn(),
  gitHubApps: vi.fn(),
  putGitInstallation: vi.fn(),
  deleteGitConnection: vi.fn(),
  deleteGitInstallation: vi.fn(),
  switchEdgeMode: vi.fn(),
  switchScaleZero: vi.fn(),
  switchChannel: vi.fn(),
}))

vi.mock('~/composables/useConsoleApi', () => ({
  consoleApi: mocks.consoleApi,
  ConsoleApiError: mocks.ConsoleApiError,
  apiUpdateStatus: mocks.status,
  apiUpdateJob: mocks.job,
  apiUpdateCheck: mocks.check,
  apiStartUpdate: mocks.startUpdate,
  apiGitConnections: mocks.gitConnections,
  apiCreateGitConnection: mocks.createGitConnection,
  apiGitConnection: mocks.gitConnection,
  apiPatchGitConnection: mocks.patchGitConnection,
  apiGitInstallations: mocks.gitInstallations,
  apiGitHubApps: mocks.gitHubApps,
  apiPutGitInstallation: mocks.putGitInstallation,
  apiDeleteGitConnection: mocks.deleteGitConnection,
  apiDeleteGitInstallation: mocks.deleteGitInstallation,
  apiSwitchEdgeMode: mocks.switchEdgeMode,
  apiSwitchScaleZero: mocks.switchScaleZero,
  apiSwitchUpdateChannel: mocks.switchChannel,
}))

const route = reactive({ query: {} as Record<string, unknown> })
const router = { replace: vi.fn() }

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
  bindings: 0,
}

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

function status() {
  return {
    registry: 'ghcr.io',
    currentVersion: '1.0.0',
    currentVersionSource: 'env',
    currentVersionValid: true,
    latestVersion: null,
    updateAvailable: false,
    releaseNotes: null,
    incompleteVersion: null,
    checkedAt: null,
    support: { supported: false, reason: 'test fixture' },
    edgeMode: null,
    scaleZero: null,
    updateChannel: null,
    mode: 'updater',
    advisories: [],
    job: null,
  }
}

function mountPage(attach = false) {
  return mount(defineComponent({ setup: () => () => h(SettingsIntegrations) }), {
    ...(attach ? { attachTo: document.body } : {}),
    global: {
      components: {
        OperatorSetup,
        GitConnections,
        GitInstallations,
        GitProviderRemoveDialog,
        UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
        UiBadge: { template: '<span><slot /></span>' },
        UiBanner: { template: '<div><slot /></div>' },
        UiIcon: { template: '<i />' },
        UiSkeleton: { template: '<div>Loading…</div>' },
      },
      stubs: { teleport: true },
    },
  })
}

function mountRemoveDialog(target: GitProviderRemoveTarget | null) {
  return mount(GitProviderRemoveDialog, {
    props: { target },
    global: {
      components: {
        OperatorSetup,
        UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
        UiSkeleton: { template: '<div>Loading…</div>' },
      },
      stubs: { teleport: true },
    },
  })
}

beforeEach(() => {
  route.query = {}
  router.replace.mockReset()
  for (const fn of Object.values(mocks)) if (vi.isMockFunction(fn)) fn.mockReset()
  mocks.gitConnections.mockResolvedValue({ connections: [connection] })
  mocks.gitConnection.mockResolvedValue({ connection })
  mocks.patchGitConnection.mockResolvedValue({ connection, webhookSecret: 'rotated-secret' })
  mocks.gitInstallations.mockResolvedValue({ installations: [] })
  mocks.gitHubApps.mockResolvedValue({ apps: [] })
  mocks.status.mockResolvedValue(status())
  mocks.check.mockResolvedValue({})
  mocks.job.mockResolvedValue({ job: null })
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    watchEffect,
    reactive,
    onMounted,
    onBeforeUnmount,
    definePageMeta: () => undefined,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useState: <T>(_key: string, init: () => T) => ref(init()),
    useAction,
    useRoute: () => route,
    useRouter: () => router,
    useUpdateAvailable: () => ({ latest: ref<string | null>(null) }),
    useConsoleAuth: () => ({
      updaterConfigured: ref<boolean | null>(true),
      refresh: vi.fn(async () => undefined),
    }),
    useAdvisories: () => ({
      data: ref(null),
      active: computed(() => []),
      refresh: vi.fn(async () => undefined),
      dismiss: vi.fn(async () => undefined),
    }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

async function openEdit(page: ReturnType<typeof mountPage>) {
  const section = page.get('section.git-connections')
  const edit = section.findAll('button').find((button) => button.text() === 'Edit')!
  await edit.trigger('click')
  return { section, edit }
}

describe('settings git connection management', () => {
  it('keeps the integrations section selected after consuming a GitHub callback marker', async () => {
    route.query = { githubApp: 'created' }
    mountPage()
    await flushPromises()

    expect(router.replace).toHaveBeenCalledWith({ query: { tab: 'integrations' } })
  })

  it('consumes a repeated GitHub callback marker through its first value', async () => {
    route.query = { githubApp: ['created', 'ignored'], state: 'kept', tab: null }
    mountPage()
    await flushPromises()

    expect(router.replace).toHaveBeenCalledWith({
      query: { state: 'kept', tab: 'integrations' },
    })
  })

  it('creates a connection with a plane-generated webhook secret', async () => {
    mocks.createGitConnection.mockResolvedValue({ connection, webhookSecret: 'created-secret' })
    const page = mountPage()
    await flushPromises()

    const section = page.get('section.git-connections')
    await section
      .findAll('button')
      .find((button) => button.text() === 'Add connection')!
      .trigger('click')
    const inputs = section.findAll('input')
    await inputs[0]!.setValue('Corp GitLab')
    await section
      .get('input[placeholder="https://gitlab.example.com"]')
      .setValue('https://gitlab.example.test')
    await section.get('input[placeholder="token"]').setValue('abcdefghijklmnopqrstuvwxyz')
    await section.get('form').trigger('submit')
    await flushPromises()

    expect(mocks.createGitConnection).toHaveBeenCalledWith({
      provider: 'gitlab',
      displayName: 'Corp GitLab',
      baseUrl: 'https://gitlab.example.test',
      accessToken: 'abcdefghijklmnopqrstuvwxyz',
    })
    expect(section.get('[data-test="git-connection-webhook-secret"]').text()).toBe('created-secret')
  })

  it('marks invalid create fields, associates the messages and focuses the first one', async () => {
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus')
    const page = mountPage(true)
    await flushPromises()

    const section = page.get('section.git-connections')
    await section
      .findAll('button')
      .find((button) => button.text() === 'Add connection')!
      .trigger('click')
    await section.get('form').trigger('submit')
    await flushPromises()

    const displayName = section.get('#git-connection-display-name')
    expect(displayName.attributes('aria-invalid')).toBe('true')
    expect(displayName.attributes('aria-describedby')).toBe('git-connection-display-name-error')
    expect(section.get('#git-connection-display-name-error').text()).toBe('Invalid display name.')
    expect(section.get('#git-connection-base-url-error').text()).toBe('Invalid base URL.')
    expect(section.get('#git-connection-access-token-error').text()).toBe('Invalid access token.')
    expect(mocks.createGitConnection).not.toHaveBeenCalled()
    expect(focusSpy).toHaveBeenCalled()
    focusSpy.mockRestore()
    page.unmount()
    document.body.innerHTML = ''
  })

  it('puts a server validation failure on the named connection field', async () => {
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus')
    mocks.createGitConnection.mockRejectedValue(
      new ConsoleApiError(400, 'Invalid request: baseUrl')
    )
    const page = mountPage(true)
    await flushPromises()

    const section = page.get('section.git-connections')
    await section
      .findAll('button')
      .find((button) => button.text() === 'Add connection')!
      .trigger('click')
    await section.get('#git-connection-display-name').setValue('Corp GitLab')
    await section.get('#git-connection-base-url').setValue('https://gitlab.example.test')
    await section.get('#git-connection-access-token').setValue('abcdefghijklmnopqrstuvwxyz')
    await section.get('form').trigger('submit')
    await flushPromises()

    const baseUrl = section.get('#git-connection-base-url')
    expect(baseUrl.attributes('aria-invalid')).toBe('true')
    expect(baseUrl.attributes('aria-describedby')).toBe('git-connection-base-url-error')
    expect(section.get('#git-connection-base-url-error').text()).toBe('Invalid request: baseUrl')
    expect(section.findAll('form [role="alert"]')).toHaveLength(1)
    expect(focusSpy).toHaveBeenCalled()
    focusSpy.mockRestore()
    page.unmount()
    document.body.innerHTML = ''
  })

  it('re-reads the item before editing and patches the edit draft', async () => {
    const page = mountPage()
    await flushPromises()

    const { section } = await openEdit(page)
    await flushPromises()

    expect(mocks.gitConnection).toHaveBeenCalledWith(connection.connectionId)
    expect(
      section.get('input[placeholder="leave blank to keep the stored token"]').attributes('type')
    ).toBe('password')

    await section.get('input[type="checkbox"]').setValue(true)
    await section.get('form').trigger('submit')
    await flushPromises()

    expect(mocks.patchGitConnection).toHaveBeenCalledWith(connection.connectionId, {
      displayName: 'Corp GitLab',
      status: 'ACTIVE',
      tokenUsername: 'deploy-bot',
      rotateWebhookSecret: true,
    })
    expect(mocks.gitConnections).toHaveBeenCalledTimes(2)
    expect(section.get('[data-test="git-connection-webhook-secret"]').text()).toBe('rotated-secret')
  })

  it('surfaces an item read failure without opening a stale edit dialog', async () => {
    mocks.gitConnection.mockRejectedValue(new Error('connection missing'))
    const page = mountPage()
    await flushPromises()

    await openEdit(page)
    await flushPromises()

    const section = page.get('section.git-connections')
    expect(section.text()).toContain('connection missing')
    expect(section.find('.dlg-h').exists()).toBe(false)
    expect(section.text()).not.toContain('Replace access token')
    expect(mocks.patchGitConnection).not.toHaveBeenCalled()
  })

  it('does not race duplicate edit clicks while the item read is in flight', async () => {
    let finishRead!: (value: { connection: GitConnectionInfo }) => void
    mocks.gitConnection.mockImplementation(
      () =>
        new Promise<{ connection: GitConnectionInfo }>((resolve) => {
          finishRead = resolve
        })
    )
    const page = mountPage()
    await flushPromises()

    const { edit } = await openEdit(page)
    await edit.trigger('click')
    expect(mocks.gitConnection).toHaveBeenCalledTimes(1)

    finishRead({ connection })
    await flushPromises()
    expect(mocks.gitConnection).toHaveBeenCalledTimes(1)
    expect(page.get('section.git-connections').text()).toContain('Edit connection')
  })

  it('confirms installation suspension with the affected binding count', async () => {
    mocks.gitInstallations.mockResolvedValue({ installations: [installation] })
    const page = mountPage()
    await flushPromises()

    const section = page.get('section.git-installations')
    await section
      .findAll('button')
      .find((button) => button.text() === 'Suspend')!
      .trigger('click')
    await flushPromises()

    expect(mocks.putGitInstallation).not.toHaveBeenCalled()
    expect(page.text()).toContain('Suspend installation for openflare-test?')
    expect(page.text()).toContain('2 bound projects are affected.')
    expect(page.text()).toContain('stops new automatic deployments')

    const cancel = page.findAll('button').find((button) => button.text() === 'Cancel')!
    await cancel.trigger('click')
    await flushPromises()
    expect(mocks.putGitInstallation).not.toHaveBeenCalled()

    await section
      .findAll('button')
      .find((button) => button.text() === 'Suspend')!
      .trigger('click')
    await flushPromises()
    await page
      .findAll('button')
      .find((button) => button.text() === 'Suspend installation')!
      .trigger('click')
    await flushPromises()

    expect(mocks.putGitInstallation).toHaveBeenCalledWith('12345', {
      appId: '777',
      accountLogin: 'openflare-test',
      accountType: 'Organization',
      status: 'SUSPENDED',
      privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
  })

  it('shows a GitHub-installations outage with retry instead of Not configured', async () => {
    mocks.gitInstallations.mockRejectedValue(
      new mocks.ConsoleApiError(503, 'control plane unavailable')
    )
    const page = mountPage()
    await flushPromises()

    const section = page.get('section.git-installations')
    const failure = section.get('[data-test="git-installations-load-error"]')
    expect(failure.text()).toContain('GitHub installations could not be loaded')
    expect(failure.text()).toContain('control plane unavailable')
    expect(section.text()).not.toContain('Not configured')

    mocks.gitInstallations.mockResolvedValue({ installations: [] })
    await failure
      .findAll('button')
      .find((button) => button.text() === 'Retry')!
      .trigger('click')
    await flushPromises()
    expect(mocks.gitInstallations).toHaveBeenCalledTimes(2)
    expect(section.find('[data-test="git-installations-load-error"]').exists()).toBe(false)
    expect(section.text()).toContain('No installations')
  })

  it('keeps the genuine unconfigured GitHub-installations state for a missing feature', async () => {
    mocks.gitInstallations.mockRejectedValue(new mocks.ConsoleApiError(404, 'not configured'))
    const page = mountPage()
    await flushPromises()

    const section = page.get('section.git-installations')
    expect(section.text()).toContain('Not configured')
    expect(section.find('[data-test="git-installations-load-error"]').exists()).toBe(false)
  })

  it('groups every Git provider under one section and tucks manual registration under Advanced', async () => {
    mocks.gitInstallations.mockResolvedValue({
      installations: [
        installation,
        { ...installation, installationId: '999', accountLogin: 'gone-org', status: 'REMOVED' },
      ],
    })
    const page = mountPage()
    await flushPromises()

    const providers = page.get('section#git-providers')
    expect(providers.get('h2').text()).toBe('Git providers')
    expect(providers.find('section.git-installations').exists()).toBe(true)
    expect(providers.find('section.git-connections').exists()).toBe(true)
    const installations = providers.get('section.git-installations')
    // A removed installation is history, not something to manage.
    expect(installations.text()).toContain('openflare-test')
    expect(installations.text()).not.toContain('gone-org')
    const advanced = installations.get('[data-test="git-installations-advanced"]')
    expect(advanced.element.tagName).toBe('DETAILS')
    expect(advanced.find('[data-test="git-installation-register"]').exists()).toBe(true)
  })

  it('deletes an unbound connection after confirmation and reloads the list', async () => {
    mocks.deleteGitConnection.mockResolvedValue({
      connectionId: connection.connectionId,
      deleted: true,
    })
    const page = mountPage()
    await flushPromises()

    const remove = page.get('[data-test="git-connection-delete"]')
    expect(remove.attributes('aria-label')).toBe('Delete connection Corp GitLab')
    await remove.trigger('click')
    await flushPromises()
    expect(mocks.deleteGitConnection).not.toHaveBeenCalled()
    expect(page.text()).toContain('Delete connection Corp GitLab?')

    mocks.gitConnections.mockResolvedValue({ connections: [] })
    await page.get('[data-test="git-provider-remove-confirm"]').trigger('click')
    await flushPromises()

    expect(mocks.deleteGitConnection).toHaveBeenCalledWith(connection.connectionId)
    expect(mocks.gitConnections).toHaveBeenCalledTimes(2)
    expect(page.find('[data-test="git-provider-remove-confirm"]').exists()).toBe(false)
  })

  it('blocks deleting an installation that still backs bindings', async () => {
    mocks.gitInstallations.mockResolvedValue({ installations: [installation] })
    const page = mountPage()
    await flushPromises()

    await page.get('[data-test="git-installation-delete"]').trigger('click')
    await flushPromises()

    expect(page.text()).toContain('Delete installation openflare-test?')
    expect(page.text()).toContain('2 repository bindings still use it.')
    expect(page.text()).toContain('local / dev / site')
    const confirm = page.get('[data-test="git-provider-remove-confirm"]')
    expect(confirm.attributes('disabled')).toBeDefined()
    await confirm.trigger('click')
    expect(mocks.deleteGitInstallation).not.toHaveBeenCalled()
  })

  it('shows the in-use refusal when the binding count was stale', async () => {
    mocks.gitInstallations.mockResolvedValue({ installations: [{ ...installation, bindings: 0 }] })
    mocks.deleteGitInstallation.mockRejectedValue(
      new mocks.ConsoleApiError(
        409,
        'This GitHub installation still backs 1 repository binding; disconnect them before removing it'
      )
    )
    const page = mountPage()
    await flushPromises()

    await page.get('[data-test="git-installation-delete"]').trigger('click')
    await flushPromises()
    await page.get('[data-test="git-provider-remove-confirm"]').trigger('click')
    await flushPromises()

    expect(mocks.deleteGitInstallation).toHaveBeenCalledWith('12345')
    expect(page.get('[data-test="git-provider-remove-error"]').text()).toContain(
      'still backs 1 repository binding'
    )
    expect(mocks.gitInstallations).toHaveBeenCalledTimes(1)
  })

  it('loads provider-scoped bindings across cells and cursor pages', async () => {
    const cursor = 'gb000000000000000000000001'
    mocks.consoleApi.mockImplementation(async (path: string) => {
      if (path === '/api/v1/cells') {
        return { cells: [{ cellId: 'cell-a' }, { cellId: 'cell-b' }] }
      }
      if (path.includes('/cells/cell-a/git-deploy/bindings')) {
        expect(path).toContain('installationId=12345')
        if (path.includes(`before=${cursor}`)) {
          return {
            bindings: [
              {
                installationId: '12345',
                workerName: 'second',
                cellId: 'cell-a',
                teamId: 'dev',
              },
            ],
            nextCursor: null,
          }
        }
        return {
          bindings: [
            {
              installationId: '12345',
              workerName: 'first',
              cellId: 'cell-a',
              teamId: 'dev',
            },
          ],
          nextCursor: cursor,
        }
      }
      if (path.includes('/cells/cell-b/git-deploy/bindings')) {
        expect(path).toContain('installationId=12345')
        return {
          bindings: [
            {
              installationId: '12345',
              workerName: 'third',
              cellId: 'cell-b',
              teamId: 'ops',
            },
          ],
          nextCursor: null,
        }
      }
      throw new Error(`unexpected request ${path}`)
    })
    const wrapper = mountRemoveDialog({
      kind: 'installation',
      id: '12345',
      name: 'openflare-test',
      bindings: 3,
    })
    await flushPromises()

    expect(wrapper.text()).toContain('cell-a / dev / first')
    expect(wrapper.text()).toContain('cell-a / dev / second')
    expect(wrapper.text()).toContain('cell-b / ops / third')
    const bindingRequests = mocks.consoleApi.mock.calls
      .map(([path]) => String(path))
      .filter((path) => path.includes('git-deploy/bindings'))
    expect(bindingRequests).toHaveLength(3)
    expect(bindingRequests[1]).toContain(`before=${cursor}`)
    expect(wrapper.find('[data-test="git-provider-bindings-error"]').exists()).toBe(false)
  })

  it('reports a failed binding lookup instead of showing it as an empty list', async () => {
    mocks.consoleApi.mockImplementation(async (path: string) => {
      if (path === '/api/v1/cells') return { cells: [{ cellId: 'cell-a' }] }
      throw new Error('control plane unavailable')
    })
    const wrapper = mountRemoveDialog({
      kind: 'installation',
      id: '12345',
      name: 'openflare-test',
      bindings: 1,
    })
    await flushPromises()

    expect(wrapper.text()).toContain('1 repository binding still uses it.')
    expect(wrapper.get('[data-test="git-provider-bindings-error"]').text()).toContain(
      'Could not load the bound Workers'
    )
    expect(wrapper.text()).not.toContain('cell-a /')
  })

  it('reports a failed cell inventory lookup instead of showing it as an empty list', async () => {
    mocks.consoleApi.mockRejectedValue(new Error('control plane unavailable'))
    const wrapper = mountRemoveDialog({
      kind: 'installation',
      id: '12345',
      name: 'openflare-test',
      bindings: 1,
    })
    await flushPromises()

    expect(wrapper.text()).toContain('1 repository binding still uses it.')
    expect(wrapper.get('[data-test="git-provider-bindings-error"]').text()).toContain(
      'Could not load the bound Workers'
    )
    expect(wrapper.text()).not.toContain('cell-a /')
  })

  it('keeps partial bindings visible and marks the list incomplete after a cell failure', async () => {
    mocks.consoleApi.mockImplementation(async (path: string) => {
      if (path === '/api/v1/cells') {
        return { cells: [{ cellId: 'cell-a' }, { cellId: 'cell-b' }] }
      }
      if (path.includes('/cells/cell-a/git-deploy/bindings')) {
        return {
          bindings: [
            {
              installationId: '12345',
              workerName: 'site',
              cellId: 'cell-a',
              teamId: 'dev',
            },
          ],
          nextCursor: null,
        }
      }
      throw new Error('cell unavailable')
    })
    const wrapper = mountRemoveDialog({
      kind: 'installation',
      id: '12345',
      name: 'openflare-test',
      bindings: 2,
    })
    await flushPromises()

    expect(wrapper.text()).toContain('cell-a / dev / site')
    expect(wrapper.get('[data-test="git-provider-bindings-error"]').text()).toContain(
      'Some bound Workers could not be loaded'
    )
  })

  it('ignores a stale binding lookup when the remove target changes in flight', async () => {
    let releaseFirst!: (value: {
      bindings: {
        installationId: string
        workerName: string
        cellId: string
        teamId: string
      }[]
      nextCursor: null
    }) => void
    let firstBindingCalls = 0
    const targetA: GitProviderRemoveTarget = {
      kind: 'installation',
      id: '111',
      name: 'first',
      bindings: 1,
    }
    const targetB: GitProviderRemoveTarget = {
      kind: 'connection',
      id: 'gc0123456789abcdef01234567',
      name: 'second',
      bindings: 1,
    }
    mocks.consoleApi.mockImplementation((path: string) => {
      if (path === '/api/v1/cells') return Promise.resolve({ cells: [{ cellId: 'cell-b' }] })
      if (path.includes('/cells/cell-b/git-deploy/bindings')) {
        if (path.includes('installationId=111')) {
          firstBindingCalls++
          return new Promise<{
            bindings: {
              installationId: string
              workerName: string
              cellId: string
              teamId: string
            }[]
            nextCursor: null
          }>((resolve) => {
            releaseFirst = resolve
          })
        }
        expect(path).toContain('connectionId=gc0123456789abcdef01234567')
        return Promise.resolve({
          bindings: [
            {
              connectionId: 'gc0123456789abcdef01234567',
              workerName: 'new-worker',
              cellId: 'cell-b',
              teamId: 'ops',
            },
          ],
          nextCursor: null,
        })
      }
      throw new Error(`unexpected request ${path}`)
    })
    const wrapper = mountRemoveDialog(targetA)
    await flushPromises()
    expect(firstBindingCalls).toBe(1)

    await wrapper.setProps({ target: targetB })
    await flushPromises()
    expect(wrapper.text()).toContain('cell-b / ops / new-worker')

    releaseFirst({
      bindings: [
        {
          installationId: '111',
          workerName: 'old-worker',
          cellId: 'cell-b',
          teamId: 'ops',
        },
      ],
      nextCursor: null,
    })
    await flushPromises()
    expect(wrapper.text()).toContain('cell-b / ops / new-worker')
    expect(wrapper.text()).not.toContain('old-worker')
    expect(wrapper.text()).not.toContain('cell-a')
    expect(wrapper.find('[data-test="git-provider-bindings-error"]').exists()).toBe(false)
  })
})
