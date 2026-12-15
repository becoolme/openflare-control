import { flushPromises, mount } from '@vue/test-utils'
import { computed, defineComponent, h, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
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
    constructor(message: string, status = 0) {
      super(message)
      this.status = status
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

const queuedJob = {
  id: 'job-1',
  targetVersion: '1.1.0',
  status: 'RUNNING',
  step: 'pull',
  createdAt: '2026-12-07T00:00:00Z',
  startedAt: '2026-12-07T00:00:01Z',
  finishedAt: null,
  error: null,
  kind: 'update',
}

function statusWithActiveJob() {
  return {
    enabled: true,
    mode: 'updater',
    registry: 'ghcr.io',
    currentVersion: '1.0.0',
    currentVersionSource: 'env',
    currentVersionValid: true,
    latestVersion: '1.1.0',
    updateAvailable: true,
    releaseNotes: null,
    incompleteVersion: null,
    checkedAt: '2026-12-07T00:00:00Z',
    support: { supported: true, reason: null },
    edgeMode: null,
    scaleZero: null,
    updateChannel: null,
    job: queuedJob,
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  for (const fn of Object.values(mocks)) fn.mockReset()
  mocks.gitConnections.mockResolvedValue({ connections: [] })
  mocks.gitInstallations.mockResolvedValue({ installations: [] })
  mocks.gitHubApps.mockResolvedValue({ apps: [] })
  mocks.status.mockResolvedValue(statusWithActiveJob())
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    reactive,
    onMounted,
    onBeforeUnmount,
    definePageMeta: () => undefined,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useState: <T>(_key: string, init: () => T) => ref(init()),
    useAction,
    useRoute: () => ({ query: {} }),
    useRouter: () => ({ replace: vi.fn() }),
    useUpdateAvailable: () => ({ latest: ref<string | null>(null) }),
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
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('settings update polling', () => {
  it('stops polling after unmount while a job request is in flight', async () => {
    let finishJob!: (value: { job: typeof queuedJob }) => void
    mocks.job.mockImplementationOnce(
      () =>
        new Promise<{ job: typeof queuedJob }>((resolve) => {
          finishJob = resolve
        })
    )
    const page = mount(defineComponent({ setup: () => () => h(SettingsPage) }), {
      global: { stubs: { teleport: true } },
    })
    await flushPromises()
    expect(mocks.job).toHaveBeenCalledTimes(1)

    // The page leaves while the updater request is still pending.
    page.unmount()
    finishJob({ job: { ...queuedJob, step: 'runtime' } })
    await flushPromises()
    await vi.advanceTimersByTimeAsync(10000)
    expect(mocks.job).toHaveBeenCalledTimes(1)
  })
})
