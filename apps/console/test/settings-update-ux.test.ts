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
import SettingsPage from '~/pages/settings.vue'
import { useAction } from '~/composables/useAction'

const mocks = vi.hoisted(() => ({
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
  switchEdgeMode: vi.fn(),
  switchScaleZero: vi.fn(),
  switchChannel: vi.fn(),
}))

vi.mock('~/composables/useConsoleApi', () => ({
  ConsoleApiError: class ConsoleApiError extends Error {
    status: number
    code?: string
    constructor(message: string, status = 0, code?: string) {
      super(message)
      this.status = status
      this.code = code
    }
  },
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
  apiSwitchEdgeMode: mocks.switchEdgeMode,
  apiSwitchScaleZero: mocks.switchScaleZero,
  apiSwitchUpdateChannel: mocks.switchChannel,
}))

function statusFixture(overrides: Record<string, unknown> = {}) {
  return {
    registry: 'ghcr.io',
    currentVersion: '1.0.0',
    currentVersionSource: 'env',
    currentVersionValid: true,
    latestVersion: null,
    updateAvailable: false,
    releaseNotes: null,
    incompleteVersion: null,
    checkedAt: '2026-12-07T00:00:00Z',
    support: { supported: true, reason: null },
    edgeMode: null,
    scaleZero: null,
    updateChannel: null,
    mode: 'updater',
    advisories: [],
    job: null,
    ...overrides,
  }
}

const authUpdaterConfigured = ref<boolean | null>(true)
const updateState = {
  latest: ref<string | null>(null),
  failureKind: ref<'updater' | 'registry' | 'unknown' | null>(null),
  failureCount: ref(0),
  lastCheckFailed: computed(() => updateState.failureCount.value >= 2),
  noteSuccess: vi.fn(() => {
    updateState.failureCount.value = 0
    updateState.failureKind.value = null
  }),
  noteFailure: vi.fn((kind: 'updater' | 'registry') => {
    updateState.failureCount.value += 1
    updateState.failureKind.value = kind
  }),
}

const ButtonStub = { template: '<button v-bind="$attrs"><slot /></button>' }

function mountPage() {
  return mount(defineComponent({ setup: () => () => h(SettingsPage) }), {
    global: {
      components: {
        UiButton: ButtonStub,
        UiBadge: { template: '<span><slot /></span>' },
        UiBanner: { template: '<div><slot /></div>' },
        UiIcon: { template: '<i />' },
        UiSkeleton: { template: '<div>Loading…</div>' },
        TeamMembers: { template: '<section data-stub-members />' },
      },
      stubs: { teleport: true },
    },
  })
}

beforeEach(() => {
  localStorage.clear()
  authUpdaterConfigured.value = true
  updateState.latest.value = null
  updateState.failureKind.value = null
  updateState.failureCount.value = 0
  updateState.noteSuccess.mockReset()
  updateState.noteFailure.mockReset()
  for (const fn of Object.values(mocks)) fn.mockReset()
  mocks.status.mockResolvedValue(statusFixture())
  mocks.check.mockResolvedValue({})
  mocks.job.mockResolvedValue({ job: null })
  mocks.gitConnections.mockResolvedValue({ connections: [] })
  mocks.gitInstallations.mockResolvedValue({ installations: [] })
  mocks.gitHubApps.mockResolvedValue({ apps: [] })
  mocks.startUpdate.mockResolvedValue({ job: null })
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
    useRoute: () => ({ query: {} }),
    useRouter: () => ({ replace: vi.fn() }),
    useUpdateAvailable: () => updateState,
    useConsoleAuth: () => ({
      updaterConfigured: authUpdaterConfigured,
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

describe('platform update UX', () => {
  it('states tenant traffic impact, cancellation and rollback in the confirmation dialog', async () => {
    mocks.status.mockResolvedValue(
      statusFixture({
        latestVersion: '1.1.0',
        updateAvailable: true,
        edgeUpstreamHoldMs: 45_000,
      })
    )
    const page = mountPage()
    await flushPromises()

    await page
      .findAll('button')
      .find((button) => button.text().includes('Upgrade to 1.1.0'))!
      .trigger('click')

    const dialog = page.get('[role="alertdialog"]')
    expect(dialog.text()).toContain('Tenant requests are held for roughly 45 seconds')
    expect(dialog.text()).toContain('edge router and runtime restart')
    expect(dialog.text()).toContain('cannot be cancelled')
    expect(dialog.text()).toContain('automatically rolls back the services it already changed')
  })

  it('falls back to the default hold duration when status does not report one', async () => {
    mocks.status.mockResolvedValue(statusFixture({ latestVersion: '1.1.0', updateAvailable: true }))
    const page = mountPage()
    await flushPromises()
    await page
      .findAll('button')
      .find((button) => button.text().includes('Upgrade to 1.1.0'))!
      .trigger('click')

    expect(page.get('[role="alertdialog"]').text()).toContain(
      'Tenant requests are held for roughly 60 seconds'
    )
  })

  it('puts the update card first and moves Check for updates into it', async () => {
    const page = mountPage()
    await flushPromises()

    const card = page.get('[data-platform-update]')
    expect(card.get('[data-check-updates]').text()).toContain('Check for updates')
    const html = page.html()
    expect(html.indexOf('data-platform-update')).toBeLessThan(html.indexOf('data-stub-members'))
    expect(
      page.findAll('button').filter((button) => button.text().includes('Check for updates'))
    ).toHaveLength(1)
  })

  it('translates job statuses and advisory severities instead of showing raw enums', async () => {
    mocks.status.mockResolvedValue(
      statusFixture({
        job: {
          id: 'job-1',
          targetVersion: '1.1.0',
          status: 'SUCCEEDED',
          step: 'done',
          createdAt: '2026-12-07T00:00:00Z',
          startedAt: '2026-12-07T00:00:01Z',
          finishedAt: '2026-12-07T00:01:00Z',
          error: null,
          kind: 'update',
        },
        advisories: [
          {
            id: 'adv-1',
            title: 'Important fix',
            summary: 'Upgrade soon',
            severity: 'high',
            announce: 'banner',
            affects: '*',
            digests: [],
            fixedIn: null,
            remediation: null,
            url: null,
            publishedAt: null,
            matchedBy: 'version',
            dismissed: false,
          },
        ],
      })
    )
    const page = mountPage()
    await flushPromises()

    const card = page.get('[data-platform-update]')
    expect(card.text()).toContain('Succeeded')
    expect(card.text()).not.toContain('SUCCEEDED')
    expect(page.get('[data-upgrade-advisories]').text()).toContain('High')
  })

  it('explains that the updater is not installed and how to enable it', async () => {
    authUpdaterConfigured.value = false
    const page = mountPage()
    await flushPromises()

    expect(mocks.status).not.toHaveBeenCalled()
    const text = page.text()
    expect(text).toContain('The updater is not installed or enabled on this deployment')
    expect(text).toContain('Enable the updater profile')
  })

  it('distinguishes a registry failure and shows last check failed after repeated failures', async () => {
    mocks.check.mockRejectedValue(
      Object.assign(new Error('update check failed'), { code: 'REGISTRY_UNAVAILABLE' })
    )
    const page = mountPage()
    await flushPromises()

    expect(updateState.noteFailure).toHaveBeenCalledWith('registry')
    expect(page.get('[data-update-check-failed]').text()).toContain(
      'The release registry cannot be reached'
    )
    expect(page.get('[data-platform-update]').text()).toContain('up to date')
    expect(page.get('[data-platform-update]').text()).not.toContain('last check failed')

    await page.get('[data-check-updates]').trigger('click')
    await flushPromises()

    expect(updateState.noteFailure).toHaveBeenCalledTimes(2)
    expect(page.get('[data-platform-update]').text()).toContain('last check failed')

    mocks.check.mockResolvedValue({})
    await page.get('[data-check-updates]').trigger('click')
    await flushPromises()

    expect(updateState.noteSuccess).toHaveBeenCalled()
    expect(page.find('[data-update-check-failed]').exists()).toBe(false)
    const cardText = page.get('[data-platform-update]').text()
    expect(cardText).not.toContain('last check failed')
    expect(cardText).toContain('up to date')
  })

  it('explains an unreachable updater when status cannot be loaded', async () => {
    mocks.status.mockRejectedValue(
      Object.assign(new Error('updater container is down'), { code: 'UPDATER_UNAVAILABLE' })
    )
    const page = mountPage()
    await flushPromises()

    const text = page.text()
    expect(text).toContain('The updater service cannot be reached')
    expect(text).toContain('Check that the updater container is running')
  })

  it('shows the not-configured remedy when the status proxy reports UPDATE_UNAVAILABLE', async () => {
    mocks.status.mockRejectedValue(
      Object.assign(new Error('in-panel update is not configured'), {
        code: 'UPDATE_UNAVAILABLE',
      })
    )
    const page = mountPage()
    await flushPromises()

    const text = page.text()
    expect(text).toContain('The updater is not installed or enabled on this deployment')
    expect(text).not.toContain('The updater service cannot be reached')
  })

  it('keeps the original message for an unclassified status failure', async () => {
    mocks.status.mockRejectedValue(
      Object.assign(new Error('step-up required'), { code: 'STEP_UP_REQUIRED' })
    )
    const page = mountPage()
    await flushPromises()

    const text = page.text()
    expect(text).toContain('step-up required')
    expect(text).not.toContain('The updater service cannot be reached')
  })

  it('does not blame the registry for an unclassified check failure', async () => {
    mocks.check.mockRejectedValue(
      Object.assign(new Error('unauthorized'), { code: 'UNAUTHORIZED' })
    )
    const page = mountPage()
    await flushPromises()

    expect(updateState.noteFailure).toHaveBeenCalledWith('unknown')
    const banner = page.get('[data-update-check-failed]')
    expect(banner.text()).toContain('The update check failed')
    expect(banner.text()).not.toContain('release registry')
  })

  it('tracks repeated failures locally with a partial update-state double', async () => {
    vi.stubGlobal('useUpdateAvailable', () => ({ latest: ref<string | null>(null) }))
    mocks.check.mockRejectedValue(
      Object.assign(new Error('registry down'), { code: 'REGISTRY_UNAVAILABLE' })
    )
    const page = mountPage()
    await flushPromises()
    await page.get('[data-check-updates]').trigger('click')
    await flushPromises()

    expect(page.get('[data-platform-update]').text()).toContain('last check failed')
  })

  it('names an unreachable updater service instead of blaming the registry', async () => {
    mocks.check.mockRejectedValue(
      Object.assign(new Error('updater service is unavailable'), { code: 'UPDATER_UNAVAILABLE' })
    )
    const page = mountPage()
    await flushPromises()

    expect(updateState.noteFailure).toHaveBeenCalledWith('updater')
    const banner = page.get('[data-update-check-failed]')
    expect(banner.text()).toContain('The updater service cannot be reached')
    expect(banner.text()).not.toContain('release registry')
  })
})
