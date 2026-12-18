import { flushPromises, mount } from '@vue/test-utils'
import {
  Suspense,
  computed,
  defineComponent,
  h,
  onMounted,
  reactive,
  ref,
  watch,
  type Component,
} from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AppSourceSettings from '~/components/AppSourceSettings.vue'
import AppsPage from '~/pages/apps/index.vue'
import Badge from '~/components/ui/Badge.vue'
import Button from '~/components/ui/Button.vue'
import Icon from '~/components/ui/Icon.vue'
import MetricCard from '~/components/ui/MetricCard.vue'
import MetricFoot from '~/components/ui/MetricFoot.vue'
import Select from '~/components/ui/Select.vue'
import SkeletonRows from '~/components/ui/SkeletonRows.vue'
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { useAction } from '~/composables/useAction'
import { useI18n } from '~/composables/useI18n'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'
import { zhCN } from '~/locales/zh-CN'

const api = vi.fn()
const toastOk = vi.fn()
const toastErr = vi.fn()
const replace = vi.fn()
const gitApi = vi.hoisted(() => ({
  getBinding: vi.fn(),
  getInstallations: vi.fn(),
  putBinding: vi.fn(),
  deleteBinding: vi.fn(),
  redeploy: vi.fn(),
}))

vi.mock('~/composables/useConsoleApi', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    apiAppGitBinding: (...args: unknown[]) => gitApi.getBinding(...args),
    apiAppGitInstallations: (...args: unknown[]) => gitApi.getInstallations(...args),
    apiPutAppGitBinding: (...args: unknown[]) => gitApi.putBinding(...args),
    apiDeleteAppGitBinding: (...args: unknown[]) => gitApi.deleteBinding(...args),
    apiAppGitRedeploy: (...args: unknown[]) => gitApi.redeploy(...args),
  }
})

const CELL = 'cell-1'
const TEAM = 'team-1'
const API_PATH = `/api/v1/cells/${CELL}/teams/${TEAM}/containers/api`
const installation = {
  installationId: '12345',
  appId: '67890',
  accountLogin: 'acme',
  accountType: 'Organization',
  status: 'ACTIVE',
}

function binding(over: Record<string, unknown> = {}) {
  return {
    bindingId: 'gb_1',
    provider: 'github' as const,
    installationId: installation.installationId,
    connectionId: null,
    teamId: TEAM,
    cellId: CELL,
    targetType: 'app' as const,
    target: { type: 'app' as const, id: 'ctr_1', name: 'api' },
    containerId: 'ctr_1',
    containerName: 'api',
    repositoryOwner: 'acme',
    repositoryName: 'api',
    repository: 'acme/api',
    branch: 'main',
    rootDirectory: '.',
    watchPaths: [],
    strategy: 'auto' as const,
    dockerfilePath: null,
    buildTarget: null,
    buildArgs: {},
    overrides: {},
    status: 'ACTIVE' as const,
    createdAt: '2026-12-10T00:00:00Z',
    updatedAt: '2026-12-10T00:00:00Z',
    latestDeploymentId: 'gd_1',
    latestCommitSha: 'a'.repeat(40),
    ...over,
  }
}

const NuxtLink = defineComponent({
  props: { to: { type: [String, Object], default: '' } },
  setup:
    (props, { slots, attrs }) =>
    () =>
      h('a', { ...attrs, 'data-to': JSON.stringify(props.to) }, slots.default?.()),
})

beforeEach(() => {
  api.mockReset()
  toastOk.mockReset()
  toastErr.mockReset()
  replace.mockReset()
  for (const mock of Object.values(gitApi)) mock.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    reactive,
    watch,
    onMounted,
    definePageMeta: () => undefined,
    useAction,
    useToasts: () => ({ ok: toastOk, err: toastErr }),
    useCellSelection: () => ({ activeCell: ref(CELL) }),
    useCellCapabilities: () => ({ has: (key: string) => key === 'standaloneContainers' }),
    useRoute: () => ({ params: { name: 'api' }, query: {} }),
    useRouter: () => ({ replace }),
    useLazyAsyncData: () => ({
      data: ref({ apps: [], supported: true }),
      pending: ref(false),
      error: ref(null),
    }),
    consoleApi: api,
  })) {
    vi.stubGlobal(name, value)
  }
})
afterEach(() => vi.unstubAllGlobals())

function mountComponent(component: Component, props: Record<string, unknown> = {}) {
  return mount(
    defineComponent({
      setup: () => () =>
        h(Suspense, null, {
          default: () => h(component, props),
        }),
    }),
    {
      global: {
        components: {
          NuxtLink,
          UiBadge: Badge,
          UiButton: Button,
          UiIcon: Icon,
          UiMetricCard: MetricCard,
          UiMetricFoot: MetricFoot,
          UiSelect: Select,
          UiSkeletonRows: SkeletonRows,
          UiSkeleton: { template: '<div />' },
          GitSourcePicker: defineComponent({ template: '<div data-picker />' }),
        },
        stubs: { teleport: true },
      },
    }
  )
}

function mountSettings() {
  return mountComponent(AppSourceSettings, {
    apiPath: API_PATH,
    cell: CELL,
    teamId: TEAM,
    name: 'api',
  })
}

function pageWith(row: Record<string, unknown>) {
  for (const [name, value] of Object.entries({
    useLazyAsyncData: () => ({
      data: ref({ apps: [row], supported: true }),
      pending: ref(false),
      error: ref(null),
    }),
  })) {
    vi.stubGlobal(name, value)
  }
  return mountComponent(AppsPage)
}

describe('app source settings', () => {
  it('connects a repository and sends the app binding payload', async () => {
    gitApi.getBinding.mockRejectedValue(
      new ConsoleApiError(404, 'Git repository binding not found', 'OF_GIT_BINDING_NOT_FOUND')
    )
    gitApi.getInstallations.mockResolvedValue({ installations: [installation] })
    gitApi.putBinding.mockResolvedValue({
      binding: binding({
        repository: 'acme/shop',
        repositoryName: 'shop',
        branch: 'release',
        rootDirectory: 'apps/web',
        watchPaths: ['packages/shared/**'],
      }),
    })

    const w = mountSettings()
    await flushPromises()
    expect(w.get('[data-app-source-settings]').text()).toContain('Source')
    expect(dirtyGuardActive.value).toBe(false)
    await w.get('input[aria-label="Repository"]').setValue('acme/shop')
    expect(dirtyGuardActive.value).toBe(true)
    await w.get('input[aria-label="Branch"]').setValue('release')
    await w.get('input[aria-label="Root directory"]').setValue('apps/web')
    await w.get('input[aria-label="Watch paths"]').setValue('packages/shared/**')
    await w.get('form[aria-label="App source"]').trigger('submit')
    await flushPromises()

    expect(gitApi.putBinding).toHaveBeenCalledWith(CELL, TEAM, 'api', {
      installationId: installation.installationId,
      repository: 'acme/shop',
      branch: 'release',
      rootDirectory: 'apps/web',
      watchPaths: ['packages/shared/**'],
      strategy: 'auto',
      buildArgs: {},
    })
    expect(toastOk).toHaveBeenCalledWith('Repository connected')
    expect(dirtyGuardActive.value).toBe(false)
  })

  it('renders the app source panel in zh-CN without untranslated English copy', async () => {
    gitApi.getBinding.mockRejectedValue(
      new ConsoleApiError(404, 'Git repository binding not found', 'OF_GIT_BINDING_NOT_FOUND')
    )
    gitApi.getInstallations.mockResolvedValue({ installations: [installation] })
    useI18n().setLocale('zh-CN')
    try {
      const w = mountSettings()
      await flushPromises()
      const text = w.get('[data-app-source-settings]').text().replace(/\s+/g, ' ')
      expect(text).toContain(zhCN['appSource.title'])
      expect(text).toContain(zhCN['gitSource.repository'])
      expect(text).toContain(zhCN['gitSource.branch'])
      expect(text).toContain(zhCN['gitSource.rootDirectory'])
      expect(text).toContain(zhCN['gitSource.watchPaths'])
      expect(text).toContain(zhCN['appSource.connectRepository'])
      expect(text).toContain(zhCN['appSource.strategy'])
      for (const english of [
        'Source',
        'Repository',
        'Branch',
        'Root directory',
        'Watch paths',
        'Connect repository',
        'Browse repositories',
        'Strategy',
        'Dockerfile path',
        'Build stage',
        'Node.js version',
        'Detect from repository',
      ]) {
        expect(text, english).not.toContain(english)
      }
    } finally {
      useI18n().setLocale('en')
    }
  })

  it('edits the Node.js version as overrides.runtimeVersion and keeps other overrides', async () => {
    const existing = binding({ overrides: { framework: 'next', runtimeVersion: '20' } })
    gitApi.getBinding.mockResolvedValue({ binding: existing })
    gitApi.getInstallations.mockResolvedValue({ installations: [installation] })
    gitApi.putBinding.mockImplementation(async (_cell, _team, _name, body) => ({
      binding: binding({ overrides: body.overrides ?? {} }),
    }))

    const w = mountSettings()
    await flushPromises()
    expect(w.get('[data-source-binding]').text()).toContain('Node.js version')
    await w
      .findAll('button')
      .find((b) => b.text() === 'Edit')!
      .trigger('click')
    const select = w.get('select[aria-label="Node.js version for generated builds"]')
    expect((select.element as HTMLSelectElement).value).toBe('20')
    const options = select.findAll('option').map((option) => option.attributes('value'))
    expect(options).toEqual(['', '26', '24', '22', '20', '18', '16'])
    await select.setValue('24')
    await w.get('form[aria-label="App source"]').trigger('submit')
    await flushPromises()
    expect(gitApi.putBinding).toHaveBeenLastCalledWith(
      CELL,
      TEAM,
      'api',
      expect.objectContaining({ overrides: { framework: 'next', runtimeVersion: '24' } })
    )

    await w
      .findAll('button')
      .find((b) => b.text() === 'Edit')!
      .trigger('click')
    await w.get('select[aria-label="Node.js version for generated builds"]').setValue('')
    await w.get('form[aria-label="App source"]').trigger('submit')
    await flushPromises()
    expect(gitApi.putBinding).toHaveBeenLastCalledWith(
      CELL,
      TEAM,
      'api',
      expect.objectContaining({ overrides: { framework: 'next' } })
    )
  })

  it('hides the Node.js version for Dockerfile builds and keeps an unlisted stored value', async () => {
    gitApi.getBinding.mockResolvedValue({
      binding: binding({ overrides: { runtimeVersion: '23' } }),
    })
    gitApi.getInstallations.mockResolvedValue({ installations: [installation] })

    const w = mountSettings()
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text() === 'Edit')!
      .trigger('click')
    const select = w.get('select[aria-label="Node.js version for generated builds"]')
    expect((select.element as HTMLSelectElement).value).toBe('23')
    expect(select.findAll('option').map((option) => option.attributes('value'))[1]).toBe('23')
    await w.get('select[aria-label="Build strategy"]').setValue('dockerfile')
    expect(w.find('select[aria-label="Node.js version for generated builds"]').exists()).toBe(false)
  })

  it('does not offer Connect when the binding read fails', async () => {
    gitApi.getBinding.mockRejectedValueOnce(new ConsoleApiError(500, 'plane unavailable'))
    gitApi.getInstallations.mockResolvedValue({ installations: [installation] })

    const w = mountSettings()
    await flushPromises()
    expect(w.find('form[aria-label="App source"]').exists()).toBe(false)
    expect(w.get('[role="alert"]').text()).toContain('plane unavailable')

    gitApi.getBinding.mockResolvedValue({ binding: binding() })
    await w.get('[data-source-retry]').trigger('click')
    await flushPromises()
    expect(w.find('[data-source-retry]').exists()).toBe(false)
    expect(w.find('[data-source-binding]').exists()).toBe(true)
    expect(gitApi.putBinding).not.toHaveBeenCalled()
  })

  it('disconnects an active binding', async () => {
    let current = binding()
    gitApi.getBinding.mockImplementation(async () => ({ binding: current }))
    gitApi.getInstallations.mockResolvedValue({ installations: [installation] })
    gitApi.deleteBinding.mockImplementation(async () => {
      current = binding({ status: 'DISABLED' })
      return { binding: current }
    })

    const w = mountSettings()
    await flushPromises()
    const view = w.get('[data-source-binding]')
    expect(view.text()).toContain('acme/api')
    expect(view.text()).toContain('main')
    await w.get('[data-source-disconnect]').trigger('click')
    await flushPromises()
    // The first click only arms the confirmation; nothing is deleted yet.
    expect(gitApi.deleteBinding).not.toHaveBeenCalled()
    expect(w.text()).toContain('Disconnect acme/api (main)? Pushes will stop deploying.')
    // Switching into Edit disarms it again.
    await w
      .findAll('button')
      .find((b) => b.text() === 'Edit')!
      .trigger('click')
    expect(w.find('[data-source-disconnect-confirm]').exists()).toBe(false)
    expect(gitApi.deleteBinding).not.toHaveBeenCalled()
    await w.get('[data-source-disconnect]').trigger('click')
    await w.get('[data-source-disconnect-confirm]').trigger('click')
    await flushPromises()

    expect(gitApi.deleteBinding).toHaveBeenCalledWith(CELL, TEAM, 'api')
    expect(w.get('[data-app-source-settings]').text()).toContain('DISABLED')
  })

  it('queues a redeploy of the newest known commit', async () => {
    gitApi.getBinding.mockResolvedValue({ binding: binding() })
    gitApi.getInstallations.mockResolvedValue({ installations: [installation] })
    gitApi.redeploy.mockResolvedValue({
      job: {
        deploymentId: 'gd_2',
        bindingId: 'gb_1',
        provider: 'github',
        repository: 'acme/api',
        branch: 'main',
        commitSha: 'b'.repeat(40),
        commitMessage: 'feat: head',
        status: 'QUEUED',
        createdAt: '2026-12-10T00:00:00Z',
      },
      supersededDeploymentIds: [],
    })

    const w = mountSettings()
    await flushPromises()
    await w.get('[data-source-redeploy]').trigger('click')
    await flushPromises()
    expect(gitApi.redeploy).toHaveBeenCalledWith(CELL, TEAM, 'api')
    expect(toastOk).toHaveBeenCalledWith('Queued redeploy of bbbbbbb')
  })
})

describe('apps list source column', () => {
  it('renders the connected repository and branch instead of a bare image badge', async () => {
    const w = pageWith({
      kind: 'standalone',
      name: 'api',
      teamId: TEAM,
      image: 'ghcr.io/acme/api@sha256:abcdef',
      status: 'ACTIVE',
      hostnames: [],
      git: { repository: 'acme/api', branch: 'main', status: 'ACTIVE' },
    })
    await flushPromises()
    const source = w.get('[data-app-source]')
    expect(source.attributes('data-source')).toBe('git')
    expect(source.text()).toContain('acme/api')
    expect(source.text()).toContain('main')
    expect(source.text()).toContain('ACTIVE')
    expect(source.get('a').attributes('data-to')).toBe(
      JSON.stringify(`/apps/api/settings?team=${TEAM}`)
    )
  })
})
