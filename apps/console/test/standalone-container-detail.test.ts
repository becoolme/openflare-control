import { flushPromises, mount } from '@vue/test-utils'
import {
  Suspense,
  computed,
  defineComponent,
  h,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
  type Component,
} from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import OverviewPage from '~/pages/apps/[name]/index.vue'
import DeploymentsPage from '~/pages/apps/[name]/deployments.vue'
import DomainsPage from '~/pages/apps/[name]/domains.vue'
import AppUploadPanel from '~/components/AppUploadPanel.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiDialog from '~/components/ui/Dialog.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiIconButton from '~/components/ui/IconButton.vue'
import UiMetricCard from '~/components/ui/MetricCard.vue'
import UiMetricFoot from '~/components/ui/MetricFoot.vue'
import UiSelect from '~/components/ui/Select.vue'
import UiSkeleton from '~/components/ui/Skeleton.vue'
import { useAction } from '~/composables/useAction'
import { useI18n } from '~/composables/useI18n'
import { dirtyGuardActive } from '~/composables/useDirtyGuard'
import { zhCN } from '~/locales/zh-CN'
import {
  normalizeStandaloneContainer,
  type StandaloneContainer,
} from '~/utils/standaloneContainers'
import type { ContainerBuildSummary } from '~/types/generated/plane-openapi.v1'

const api = vi.fn()
const refresh = vi.fn()
const copy = vi.fn()
const downloadDockerfile = vi.fn()
const toastOk = vi.fn()
const toastErr = vi.fn()
const principal = ref<{ kind: 'admin' | 'member'; login: string } | null>({
  kind: 'admin',
  login: 'admin',
})
const legacyBasicAuth = ref(false)
const buildSettingsData = ref<unknown>({
  enabled: true,
  maxUploadBytes: 104_857_600,
  uploadTtlMs: 86_400_000,
})
const buildSettingsPending = ref(false)
const buildSettingsError = ref<Error | null>(null)
const refreshBuildSettings = vi.fn()
const PATH = '/api/v1/cells/cell-1/teams/team-1/containers/pg'
let standaloneApiPath = ref(PATH)

function mockHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
}

/** The detail shape the plane serves, normalized as the composable does. */
function planeContainer(over: Record<string, unknown> = {}): StandaloneContainer {
  return normalizeStandaloneContainer({
    name: 'pg',
    teamId: 'team-1',
    status: 'ACTIVE',
    activeDeploymentId: 'dep_2',
    template: { id: 'postgres', major: '18' },
    projectName: 'shop',
    environmentName: 'production',
    spec: {
      image: 'postgres:18',
      imageDigest: 'postgres@sha256:0123456789abcdef0123456789',
      ports: [{ name: 'pg', containerPort: 5432, protocol: 'tcp' }],
      instance: 'standard-1',
      instanceSize: { vcpuMicros: 250_000, memoryMib: 1024, diskMb: 4000 },
      replicas: 1,
      restartPolicy: 'always',
      readonlyRootfs: false,
      volumes: [{ name: 'data', mountPath: '/var/lib/postgresql', sizeGb: 10 }],
    },
    hostnames: [],
    runtime: {
      deploymentId: 'dep_2',
      desiredReplicas: 1,
      readyReplicas: 1,
      error: null,
      observedAt: '2026-12-07T00:00:00Z',
      publicTcp: [],
      instances: [
        {
          id: 'pg-0',
          state: 'running',
          restarts: 2,
          startedAt: '2026-12-07T00:00:00Z',
          lastExit: { code: 137, reason: 'OOMKilled' },
        },
      ],
    },
    ...over,
  })
}

let current: StandaloneContainer

const CONTEXT_SHA = 'a'.repeat(64)

function buildSummary(over: Partial<ContainerBuildSummary> = {}): ContainerBuildSummary {
  return {
    buildId: 'bld_0123456789abcdef01234567',
    status: 'BUILDING',
    strategy: 'dockerfile',
    strategyVersion: 'dockerfile-v1',
    strategyPreference: 'auto',
    framework: null,
    templateId: null,
    detection: null,
    evidence: [],
    baseImages: [],
    overrides: {},
    dockerfilePath: 'Dockerfile',
    target: null,
    buildArgs: {},
    sourceKind: 'upload',
    sourceRef: CONTEXT_SHA,
    sourceCommit: null,
    sourceBytes: 2048,
    ...over,
  }
}

function generatedBuildSummary(over: Partial<ContainerBuildSummary> = {}): ContainerBuildSummary {
  const evidence = ['package.json depends on next@^15', 'pnpm-lock.yaml present']
  return buildSummary({
    status: 'SUCCEEDED',
    strategy: 'generated',
    strategyVersion: 'generated-v1',
    strategyPreference: 'generated',
    framework: 'next',
    templateId: 'next@1',
    evidence,
    detection: {
      framework: 'next',
      confidence: 'high',
      evidence,
      packageManager: 'pnpm',
      packageManagerVersion: null,
      runtimeVersion: '22',
      install: 'pnpm install --frozen-lockfile',
      build: 'pnpm run build',
      start: 'pnpm start',
      outputDir: '.next',
      port: 3000,
      templateId: 'next@1',
      outputMode: 'standalone',
      lockfile: 'pnpm-lock.yaml',
      manifestFiles: ['package.json', 'pnpm-lock.yaml'],
      hasPublicDir: false,
    },
    ...over,
  })
}

function uploadDeployment(over: Record<string, unknown> = {}) {
  const build = buildSummary()
  return {
    deploymentId: 'dep_build',
    cause: 'DEPLOY',
    createdBy: 'admin',
    createdAt: '2026-12-08T00:00:00Z',
    status: 'BUILDING',
    source: 'upload',
    sourceRef: CONTEXT_SHA,
    buildId: build.buildId,
    error: null,
    spec: null,
    build,
    ...over,
  }
}

const NuxtLink = defineComponent({
  props: { to: { type: String, default: '' } },
  setup:
    (props, { slots }) =>
    () =>
      h('a', { href: props.to }, slots.default?.()),
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  mockHidden(false)
  api.mockReset()
  refresh.mockReset()
  refresh.mockResolvedValue(undefined)
  copy.mockReset()
  downloadDockerfile.mockReset()
  downloadDockerfile.mockResolvedValue(undefined)
  toastOk.mockReset()
  toastErr.mockReset()
  principal.value = { kind: 'admin', login: 'admin' }
  legacyBasicAuth.value = false
  buildSettingsData.value = {
    enabled: true,
    maxUploadBytes: 104_857_600,
    uploadTtlMs: 86_400_000,
  }
  buildSettingsPending.value = false
  buildSettingsError.value = null
  refreshBuildSettings.mockReset()
  current = planeContainer()
  standaloneApiPath = ref(PATH)
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    reactive,
    onMounted,
    onBeforeUnmount,
    definePageMeta: () => undefined,
    useAction,
    useToasts: () => ({ ok: toastOk, err: toastErr }),
    stepUpDownload: downloadDockerfile,
    useCopy: () => ({ copy }),
    useConsoleAuth: () => ({
      principal,
      legacyBasicAuth,
      enrollmentRequired: ref(false),
      loaded: ref(true),
      refresh: vi.fn(),
      signOut: vi.fn(),
    }),
    useRoute: () => ({ params: { name: 'pg' }, query: { team: 'team-1' } }),
    useStandaloneContainer: () => ({
      detail: computed(() => ({ container: current })),
      apiPath: standaloneApiPath,
      teamId: ref('team-1'),
      refresh,
    }),
    useCellSelection: () => ({ activeCell: ref('cell-1') }),
    useLazyAsyncData: (key: () => string) =>
      key().startsWith('image-build-settings')
        ? {
            data: buildSettingsData,
            pending: buildSettingsPending,
            error: buildSettingsError,
            refresh: refreshBuildSettings,
          }
        : {
            data: ref(null),
            pending: ref(false),
            error: ref(null),
            refresh: vi.fn(),
          },
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => {
  vi.useRealTimers()
  mockHidden(false)
  vi.unstubAllGlobals()
})

function mountPage(page: Component) {
  return mount(
    defineComponent({ setup: () => () => h(Suspense, null, { default: () => h(page) }) }),
    {
      global: {
        components: {
          NuxtLink,
          AppUploadPanel,
          UiBadge,
          UiBanner,
          UiButton,
          UiDialog,
          UiIcon,
          UiIconButton,
          UiMetricCard,
          UiMetricFoot,
          UiSelect,
          UiSkeleton,
        },
        stubs: { teleport: true, StandalonePublicAccess: true },
      },
    }
  )
}

describe('standalone container overview', () => {
  it('renders the plane detail: replicas, instances and configuration', async () => {
    const w = mountPage(OverviewPage)
    await flushPromises()
    expect(w.get('[data-replicas]').text()).toBe('1 / 1')
    const row = w.get('[data-instance="pg-0"]')
    expect(row.text()).toContain('running')
    expect(row.text()).toContain('137 · OOMKilled')
    expect(w.text()).toContain('pg:5432/tcp')
    expect(w.text()).toContain('postgres 18')
    expect(w.text()).toContain('data → /var/lib/postgresql')
    expect(w.text()).toContain('sha256:0123456789ab…')
    // Templates need a writable rootfs; no nagging.
    expect(w.find('[data-warn="rootfs"]').exists()).toBe(false)
  })

  it('does not render root or disk-enforcement claims from phantom fields', async () => {
    current = planeContainer({ runsAsRoot: true, diskEnforced: false })
    const w = mountPage(OverviewPage)
    await flushPromises()
    expect(w.find('[data-warn="root"]').exists()).toBe(false)
    expect(w.text()).not.toContain('disk unlimited (not enforced)')
    expect(w.text()).not.toContain('per replica')
  })

  it('surfaces the runtime error and polls until the cell converges', async () => {
    current = planeContainer({
      runtime: {
        deploymentId: 'dep_1',
        desiredReplicas: 1,
        readyReplicas: 0,
        error: 'image pull failed',
        observedAt: null,
        instances: [],
      },
    })
    const w = mountPage(OverviewPage)
    await flushPromises()
    expect(w.get('[data-warn="runtime"]').text()).toContain('image pull failed')
    expect(w.text()).toContain('No instance is running.')
    expect(refresh).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    expect(refresh).toHaveBeenCalledTimes(1)
    w.unmount()
    await vi.advanceTimersByTimeAsync(20000)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('pauses convergence polling while hidden and resumes when the tab returns', async () => {
    current = planeContainer({
      runtime: {
        deploymentId: 'dep_1',
        desiredReplicas: 1,
        readyReplicas: 0,
        error: null,
        observedAt: null,
        instances: [],
      },
    })
    mockHidden(true)
    const w = mountPage(OverviewPage)
    await flushPromises()
    await vi.advanceTimersByTimeAsync(10000)
    expect(refresh).not.toHaveBeenCalled()

    mockHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(refresh).toHaveBeenCalledTimes(2)

    mockHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(15000)
    expect(refresh).toHaveBeenCalledTimes(2)

    mockHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(refresh).toHaveBeenCalledTimes(3)
    w.unmount()
  })

  it('stops polling after unmount while a refresh is still in flight', async () => {
    current = planeContainer({
      runtime: {
        deploymentId: 'dep_1',
        desiredReplicas: 1,
        readyReplicas: 0,
        error: null,
        observedAt: null,
        instances: [],
      },
    })
    let finishRefresh!: () => void
    refresh.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRefresh = resolve
        })
    )
    const w = mountPage(OverviewPage)
    await flushPromises()
    await vi.advanceTimersByTimeAsync(5000)
    expect(refresh).toHaveBeenCalledTimes(1)

    // The page leaves before the cell answers the poll.
    w.unmount()
    finishRefresh()
    await flushPromises()
    await vi.advanceTimersByTimeAsync(20000)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('does not poll once converged', async () => {
    mountPage(OverviewPage)
    await flushPromises()
    await vi.advanceTimersByTimeAsync(20000)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('warns about a writable rootfs on a custom image', async () => {
    current = planeContainer({ template: null })
    const w = mountPage(OverviewPage)
    await flushPromises()
    expect(w.find('[data-warn="rootfs"]').exists()).toBe(true)
  })
})

describe('standalone container deployments', () => {
  it('lists causes and digests, previews a key-only diff and confirms rollback', async () => {
    const plan = {
      activeDeploymentId: 'dep_2',
      targetDeploymentId: 'dep_1',
      rollbackable: true,
      mode: 're-pull-digest',
      reason: null,
      explanation: 'The frozen image digest is available from the registry.',
    }
    const envDiff = { frozenWins: ['MODE'], removedSince: ['DB_PASSWORD'], addedSince: ['DEBUG'] }
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/deployments`)
        return {
          deployments: [
            {
              deploymentId: 'dep_1',
              cause: 'CREATE',
              createdBy: 'admin',
              createdAt: '2026-12-06T00:00:00Z',
              spec: { image: 'postgres:18', imageDigest: 'postgres@sha256:aaaaaaaaaaaaaaaa' },
            },
            {
              deploymentId: 'dep_2',
              cause: 'CONFIG',
              createdAt: '2026-12-07T00:00:00Z',
              active: true,
              spec: { image: 'postgres:18' },
              tlsAudit: {
                version: 1,
                status: 'failed',
                error: 'no certificate issued',
                checkedAt: '2026-12-07T00:01:00Z',
                hostnames: [
                  {
                    hostname: 'api.example.com',
                    status: 'FAILED',
                    error: 'no certificate issued',
                    errorKind: 'no-cert',
                    certExpiresAt: null,
                    actionRequired: true,
                  },
                ],
              },
            },
          ],
        }
      if (path === `${PATH}/rollback/dep_1/plan`) return { plan, envDiff }
      return {}
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()
    const rows = w.findAll('[data-deployment]')
    expect(rows.map((r) => r.attributes('data-deployment'))).toEqual(['dep_2', 'dep_1'])
    expect(rows[0]!.text()).toContain('config change')
    expect(rows[0]!.text()).toContain('TLS action required')
    expect(rows[0]!.text()).toContain('no certificate issued')
    expect(rows[1]!.text()).toContain('created')
    expect(rows[1]!.text()).toContain('aaaaaaaaaaaa')
    expect(rows[1]!.text()).toContain('admin')
    expect(rows[0]!.text()).not.toContain('Roll back')
    await rows[1]!
      .findAll('button')
      .find((b) => b.text() === 'Roll back')!
      .trigger('click')
    await flushPromises()
    expect(w.text()).toContain('MODE')
    expect(w.text()).toContain('DB_PASSWORD')
    expect(w.text()).toContain('DEBUG')
    expect(w.text()).not.toContain('secret-value')
    const confirm = w
      .findAll('button')
      .filter((b) => b.text() === 'Roll back')
      .pop()!
    await confirm.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`${PATH}/rollback`, {
      method: 'POST',
      body: {
        deploymentId: 'dep_1',
        confirmation: {
          activeDeploymentId: 'dep_2',
          mode: 're-pull-digest',
          envDiff,
        },
      },
    })
    expect(refresh).toHaveBeenCalled()
  })

  it('retries a failed rollback plan from inside the dialog', async () => {
    const plan = {
      activeDeploymentId: 'dep_2',
      targetDeploymentId: 'dep_1',
      rollbackable: true,
      mode: 're-pull-digest',
      reason: null,
      explanation: 'The frozen image digest is available from the registry.',
    }
    const envDiff = { frozenWins: [], removedSince: [], addedSince: [] }
    let failPlan = true
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/deployments`)
        return {
          deployments: [
            {
              deploymentId: 'dep_1',
              cause: 'CREATE',
              createdAt: '2026-12-06T00:00:00Z',
              spec: { image: 'postgres:18', imageDigest: 'postgres@sha256:aaaaaaaaaaaaaaaa' },
            },
            {
              deploymentId: 'dep_2',
              cause: 'CONFIG',
              createdAt: '2026-12-07T00:00:00Z',
              active: true,
              spec: { image: 'postgres:18' },
            },
          ],
        }
      if (path === `${PATH}/rollback/dep_1/plan`) {
        if (failPlan) throw new Error('plan temporarily unavailable')
        return { plan, envDiff }
      }
      return {}
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()
    await w
      .findAll('[data-deployment="dep_1"] button')
      .find((b) => b.text() === 'Roll back')!
      .trigger('click')
    await flushPromises()

    expect(w.text()).toContain('plan temporarily unavailable')
    const retry = w.findAll('button').find((b) => b.text() === 'Retry')!
    expect(retry).toBeDefined()
    const planCalls = () =>
      api.mock.calls.filter(([p]) => String(p) === `${PATH}/rollback/dep_1/plan`).length
    expect(planCalls()).toBe(1)

    failPlan = false
    await retry.trigger('click')
    await flushPromises()
    expect(planCalls()).toBe(2)
    expect(w.text()).not.toContain('plan temporarily unavailable')
    expect(w.text()).toContain('frozen image digest is available')
  })

  it('does not let a cancelled rollback plan arm the next deployment dialog', async () => {
    const planFor = (targetDeploymentId: string, explanation: string) => ({
      activeDeploymentId: 'dep_2',
      targetDeploymentId,
      rollbackable: true,
      mode: 're-pull-digest',
      reason: null,
      explanation,
    })
    const diffFor = (key: string) => ({ frozenWins: [key], removedSince: [], addedSince: [] })
    const pendingPlans = new Map<
      string,
      (value: { plan: ReturnType<typeof planFor>; envDiff: ReturnType<typeof diffFor> }) => void
    >()
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/deployments`)
        return {
          deployments: [
            {
              deploymentId: 'dep_1',
              cause: 'CREATE',
              createdAt: '2026-12-06T00:00:00Z',
              spec: { image: 'postgres:18' },
            },
            {
              deploymentId: 'dep_3',
              cause: 'DEPLOY',
              createdAt: '2026-12-08T00:00:00Z',
              spec: { image: 'postgres:18' },
            },
            {
              deploymentId: 'dep_2',
              cause: 'CONFIG',
              createdAt: '2026-12-07T00:00:00Z',
              active: true,
              spec: { image: 'postgres:18' },
            },
          ],
        }
      const planMatch = path.match(new RegExp(`/rollback/(dep_\\d)/plan$`))
      if (planMatch)
        return new Promise((resolve) => {
          pendingPlans.set(planMatch[1]!, resolve)
        })
      return {}
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()
    const rollbackButton = (id: string) =>
      w.findAll(`[data-deployment="${id}"] button`).find((b) => b.text() === 'Roll back')!
    const dialogButton = (text: string) =>
      w
        .findAll('button')
        .filter((b) => b.text() === text)
        .pop()!

    await rollbackButton('dep_1').trigger('click')
    await flushPromises()
    expect(w.text()).toContain('Checking the frozen deployment')
    // Cancel A while its plan is in flight, then open B.
    await dialogButton('Cancel').trigger('click')
    await rollbackButton('dep_3').trigger('click')
    await flushPromises()
    expect(w.text()).toContain('Roll back to dep_3?')

    // A's late plan must not arm B's dialog.
    pendingPlans.get('dep_1')!({
      plan: planFor('dep_1', 'plan belonging to dep_1'),
      envDiff: diffFor('KEY_FROM_A'),
    })
    await flushPromises()
    expect(w.text()).toContain('Checking the frozen deployment')
    expect(w.text()).not.toContain('plan belonging to dep_1')
    expect(w.text()).not.toContain('KEY_FROM_A')
    expect((dialogButton('Roll back').element as HTMLButtonElement).disabled).toBe(true)

    pendingPlans.get('dep_3')!({
      plan: planFor('dep_3', 'plan belonging to dep_3'),
      envDiff: diffFor('KEY_FROM_B'),
    })
    await flushPromises()
    expect(w.text()).toContain('plan belonging to dep_3')
    expect(w.text()).toContain('KEY_FROM_B')
    expect((dialogButton('Roll back').element as HTMLButtonElement).disabled).toBe(false)

    await dialogButton('Roll back').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`${PATH}/rollback`, {
      method: 'POST',
      body: {
        deploymentId: 'dep_3',
        confirmation: {
          activeDeploymentId: 'dep_2',
          mode: 're-pull-digest',
          envDiff: diffFor('KEY_FROM_B'),
        },
      },
    })
  })

  it('shows image and upload deployment status, source, build state and stage logs', async () => {
    current = planeContainer({ activeDeploymentId: 'dep_image' })
    const imageDeployment = {
      deploymentId: 'dep_image',
      cause: 'CREATE',
      createdBy: 'admin',
      createdAt: '2026-12-07T00:00:00Z',
      active: true,
      status: 'ACTIVE',
      source: 'image',
      sourceRef: null,
      buildId: null,
      error: null,
      spec: { image: 'postgres:18', imageDigest: 'postgres@sha256:bbbbbbbbbbbbbbbb' },
      build: null,
    }
    const upload = uploadDeployment()
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/deployments`) return { deployments: [imageDeployment, upload] }
      if (path === `${PATH}/deployments/dep_build/logs`)
        return { logs: [{ attempt: 1, stage: 'build', bytes: 24, truncated: false }] }
      if (path === `${PATH}/deployments/dep_build/logs/1/build`)
        return { log: { stdout: 'image build complete', stderr: '', truncated: false } }
      throw new Error(`unexpected ${path}`)
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()

    const imageRow = w.get('[data-deployment="dep_image"]')
    expect(imageRow.get('[data-deployment-status]').text()).toContain('ACTIVE')
    expect(imageRow.get('[data-deployment-source]').text()).toContain('image')
    expect(imageRow.find('[data-build-state]').exists()).toBe(false)
    expect(w.find('[data-build-logs-for="dep_image"]').exists()).toBe(false)

    const uploadRow = w.get('[data-deployment="dep_build"]')
    expect(uploadRow.get('[data-deployment-status]').text()).toContain('BUILDING')
    expect(uploadRow.get('[data-deployment-source]').text()).toContain('upload')
    expect(uploadRow.get('[data-source-ref]').text()).toContain(CONTEXT_SHA)
    expect(uploadRow.get('[data-build-state]').text()).toContain('BUILDING')
    expect(uploadRow.get('[data-build-state]').text()).toContain('dockerfile')
    expect(uploadRow.get('[data-build-state]').text()).toContain('bld_0123456789abcdef01234567')
    expect(uploadRow.find('[data-build-detection]').exists()).toBe(false)
    expect(uploadRow.findAll('button').some((b) => b.text() === 'Download Dockerfile')).toBe(false)

    const details = w.get('[data-build-logs-for="dep_build"] details')
    expect(details.text()).toContain('Stage logs')
    ;(details.element as HTMLDetailsElement).open = true
    await details.trigger('toggle')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`${PATH}/deployments/dep_build/logs`)
    const select = w.get('select[aria-label="Attempt and stage"]')
    expect(select.text()).toContain('Attempt 1 · build')
    await select.setValue('1/build')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`${PATH}/deployments/dep_build/logs/1/build`)
    expect(w.text()).toContain('image build complete')
  })

  it('shows git commit details and a commit link on a git-built deployment', async () => {
    const sha = 'c'.repeat(40)
    const gitDeployment = {
      deploymentId: 'dep_git',
      cause: 'DEPLOY',
      createdBy: 'octocat',
      createdAt: '2026-12-08T00:00:00Z',
      active: true,
      status: 'ACTIVE',
      source: 'github',
      sourceRef: CONTEXT_SHA,
      buildId: null,
      error: null,
      sourceCommit: sha,
      spec: { image: 'ghcr.io/acme/api', imageDigest: 'ghcr.io/acme/api@sha256:cccc' },
      git: {
        provider: 'github',
        repository: 'acme/api',
        branch: 'main',
        commitSha: sha,
        commitMessage: 'feat: ship the app',
        authorLogin: 'octocat',
        actorLogin: 'octocat',
        sourceJobId: 'gd_source',
        rootDirectory: '.',
        dockerfilePath: 'Dockerfile',
      },
    }
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/deployments`) return { deployments: [gitDeployment] }
      throw new Error(`unexpected ${path}`)
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()

    const row = w.get('[data-deployment="dep_git"]')
    const source = row.get('[data-deployment-source]')
    expect(source.text()).toContain('acme/api · main')
    expect(source.get('[data-deployment-commit-message]').text()).toBe('feat: ship the app')
    expect(source.get('[data-deployment-commit-author]').text()).toBe('by octocat')
    expect(source.get('[data-deployment-commit-link]').attributes('href')).toBe(
      `https://github.com/acme/api/commit/${sha}`
    )
  })

  it('offers upload deployments to a writer and hides them from a viewer', async () => {
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/deployments`) return { deployments: [] }
      if (path === '/api/v1/identity/workers')
        return { teams: [{ teamId: 'team-1', role: 'viewer' }] }
      throw new Error(`unexpected ${path}`)
    })
    const writer = mountPage(DeploymentsPage)
    await flushPromises()
    const card = writer.get('[data-upload-deploy]')
    expect(card.text()).toContain('Deploy from an upload')
    expect(card.find('[data-upload-drop]').exists()).toBe(true)

    const panel = writer.findComponent(AppUploadPanel)
    panel.vm.$emit('packed-context-change', true)
    await nextTick()
    expect(dirtyGuardActive.value).toBe(true)
    panel.vm.$emit('busy-change', true)
    await nextTick()
    expect(dirtyGuardActive.value).toBe(false)
    panel.vm.$emit('busy-change', false)
    await nextTick()
    expect(dirtyGuardActive.value).toBe(true)
    writer.unmount()
    expect(dirtyGuardActive.value).toBe(false)

    principal.value = { kind: 'member', login: 'viewer1' }
    const viewer = mountPage(DeploymentsPage)
    await flushPromises()
    expect(viewer.find('[data-upload-deploy]').exists()).toBe(false)
    viewer.unmount()
  })

  it('shows image-build settings failure as an error and recovers on retry', async () => {
    buildSettingsData.value = null
    buildSettingsError.value = new Error('image build settings unavailable')
    refreshBuildSettings.mockImplementation(() => {
      buildSettingsError.value = null
      buildSettingsData.value = {
        enabled: true,
        maxUploadBytes: 104_857_600,
        uploadTtlMs: 86_400_000,
      }
    })
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/deployments`) return { deployments: [] }
      throw new Error(`unexpected ${path}`)
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()

    const failure = w.get('[data-upload-deploy-error]')
    expect(failure.text()).toContain('Could not load image build settings')
    expect(failure.text()).toContain('image build settings unavailable')
    expect(w.find('[data-upload-deploy-disabled]').exists()).toBe(false)
    expect(w.find('[data-upload-drop]').exists()).toBe(false)

    await failure.get('button').trigger('click')
    await flushPromises()
    expect(refreshBuildSettings).toHaveBeenCalled()
    expect(w.find('[data-upload-deploy-error]').exists()).toBe(false)
    expect(w.find('[data-upload-drop]').exists()).toBe(true)
  })

  it('shows member-role failure in the upload section and recovers on retry', async () => {
    principal.value = { kind: 'member', login: 'deployer1' }
    let failIdentity = true
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/identity/workers') {
        if (failIdentity) throw new Error('identity temporarily unavailable')
        return { teams: [{ teamId: 'team-1', role: 'deployer' }] }
      }
      if (path === `${PATH}/deployments`) return { deployments: [] }
      throw new Error(`unexpected ${path}`)
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()

    const failure = w.get('[data-member-role-error]')
    expect(failure.text()).toContain('Could not verify write access')
    expect(failure.text()).toContain('identity temporarily unavailable')
    expect(w.find('[data-upload-drop]').exists()).toBe(false)

    failIdentity = false
    await failure.get('button').trigger('click')
    await flushPromises()
    expect(w.find('[data-member-role-error]').exists()).toBe(false)
    expect(w.find('[data-upload-drop]').exists()).toBe(true)
  })

  it('shows generated-build strategy, template and evidence and downloads the Dockerfile', async () => {
    const generated = uploadDeployment({ status: 'ACTIVE', build: generatedBuildSummary() })
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/deployments`) return { deployments: [generated] }
      throw new Error(`unexpected ${path}`)
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()

    const row = w.get('[data-deployment="dep_build"]')
    expect(row.get('[data-build-state]').text()).toContain('generated')
    const detection = row.get('[data-build-detection]')
    expect(detection.text()).toContain('generated')
    expect(detection.get('[data-build-template]').text()).toBe('next@1')
    expect(detection.get('[data-build-framework]').text()).toBe('Next.js')
    const evidence = detection.get('[data-build-evidence]')
    expect(evidence.get('summary').text()).toContain('evidence (2)')
    expect(evidence.text()).toContain('package.json depends on next@^15')
    expect(evidence.text()).toContain('pnpm-lock.yaml present')

    const download = row.findAll('button').find((b) => b.text() === 'Download Dockerfile')!
    expect(download).toBeTruthy()
    await download.trigger('click')
    await flushPromises()
    expect(downloadDockerfile).toHaveBeenCalledWith(
      `${PATH}/deployments/dep_build/dockerfile`,
      'Dockerfile'
    )
    expect(toastOk).toHaveBeenCalled()
  })

  it('shows why the effective Dockerfile could not be downloaded', async () => {
    downloadDockerfile.mockRejectedValueOnce(
      new Error('No effective Dockerfile has been reported for this build yet')
    )
    const generating = uploadDeployment({
      status: 'ACTIVE',
      build: generatedBuildSummary({ status: 'SUCCEEDED' }),
    })
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/deployments`) return { deployments: [generating] }
      throw new Error(`unexpected ${path}`)
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()

    const row = w.get('[data-deployment="dep_build"]')
    await row
      .findAll('button')
      .find((b) => b.text() === 'Download Dockerfile')!
      .trigger('click')
    await flushPromises()
    expect(row.get('[data-download-error]').text()).toContain(
      'No effective Dockerfile has been reported for this build yet'
    )
  })

  it('polls a buildless GitHub reservation until the build handoff appears', async () => {
    let handedOff = false
    const build = buildSummary()
    const githubDeployment = () =>
      uploadDeployment({
        source: 'github',
        sourceRef: null,
        sourceCommit: 'a'.repeat(40),
        buildId: handedOff ? build.buildId : null,
        build: handedOff ? build : null,
      })
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/deployments`) return { deployments: [githubDeployment()] }
      throw new Error(`unexpected ${path}`)
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()
    expect(w.find('[data-build-logs-for="dep_build"]').exists()).toBe(false)
    expect(api.mock.calls.filter(([path]) => path === `${PATH}/deployments`).length).toBe(1)

    await vi.advanceTimersByTimeAsync(2500)
    expect(api.mock.calls.filter(([path]) => path === `${PATH}/deployments`).length).toBe(2)
    handedOff = true
    await vi.advanceTimersByTimeAsync(2500)
    await flushPromises()
    expect(api.mock.calls.filter(([path]) => path === `${PATH}/deployments`).length).toBe(3)
    expect(w.find('[data-build-logs-for="dep_build"]').exists()).toBe(true)
    w.unmount()
  })

  it('polls while a build is running and stops when it reaches a terminal state', async () => {
    let phase: 'BUILDING' | 'ACTIVE' = 'BUILDING'
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/deployments`)
        return {
          deployments: [
            uploadDeployment({
              status: phase,
              build: buildSummary({ status: phase === 'BUILDING' ? 'BUILDING' : 'SUCCEEDED' }),
            }),
          ],
        }
      throw new Error(`unexpected ${path}`)
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()
    expect(api.mock.calls.filter(([path]) => path === `${PATH}/deployments`).length).toBe(1)

    await vi.advanceTimersByTimeAsync(2500)
    expect(api.mock.calls.filter(([path]) => path === `${PATH}/deployments`).length).toBe(2)
    expect(refresh).not.toHaveBeenCalled()

    phase = 'ACTIVE'
    await vi.advanceTimersByTimeAsync(2500)
    expect(api.mock.calls.filter(([path]) => path === `${PATH}/deployments`).length).toBe(3)
    expect(refresh).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5000)
    expect(api.mock.calls.filter(([path]) => path === `${PATH}/deployments`).length).toBe(3)
    expect(refresh).toHaveBeenCalledTimes(1)
    w.unmount()
  })

  it('pauses build polling while hidden and resumes on return', async () => {
    const mockHidden = (hidden: boolean) =>
      Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/deployments`)
        return {
          deployments: [
            uploadDeployment({ status: 'BUILDING', build: buildSummary({ status: 'BUILDING' }) }),
          ],
        }
      throw new Error(`unexpected ${path}`)
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()
    const reads = () => api.mock.calls.filter(([path]) => path === `${PATH}/deployments`).length
    expect(reads()).toBe(1)

    mockHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(7500)
    await flushPromises()
    expect(reads()).toBe(1)

    mockHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    // Resumed polling issues a fresh read (other pages mounted earlier in
    // this file share the document and the api mock, so assert an increase
    // rather than an exact count here).
    const afterResume = reads()
    expect(afterResume).toBeGreaterThan(1)

    await vi.advanceTimersByTimeAsync(2500)
    await flushPromises()
    expect(reads()).toBeGreaterThan(afterResume)
    w.unmount()
    mockHidden(false)
  })

  it('shows the failed build code and message on the deployment', async () => {
    const failed = uploadDeployment({
      status: 'FAILED',
      error: { code: 'OF_BUILD_DOCKERFILE', message: 'Dockerfile not found in context' },
      build: buildSummary({ status: 'FAILED' }),
    })
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/deployments`) return { deployments: [failed] }
      throw new Error(`unexpected ${path}`)
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()
    const error = w.get('[data-build-error]')
    expect(error.text()).toContain('OF_BUILD_DOCKERFILE')
    expect(error.text()).toContain('Dockerfile not found in context')
    expect(w.get('[data-build-state]').text()).toContain('FAILED')
    expect(w.findAll('button').some((b) => b.text() === 'Cancel build')).toBe(false)
  })

  it('cancels a building deployment and does not offer the action again', async () => {
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === `${PATH}/deployments`) return { deployments: [uploadDeployment()] }
      if (path === `${PATH}/deployments/dep_build/cancel` && options?.method === 'POST')
        return { outcome: 'CANCEL_REQUESTED' }
      throw new Error(`unexpected ${path}`)
    })
    const w = mountPage(DeploymentsPage)
    await flushPromises()
    const row = w.get('[data-deployment="dep_build"]')
    const cancel = row.findAll('button').find((b) => b.text() === 'Cancel build')
    expect(cancel).toBeDefined()
    await cancel!.trigger('click')
    await flushPromises()

    expect(api).toHaveBeenCalledWith(`${PATH}/deployments/dep_build/cancel`, { method: 'POST' })
    expect(
      api.mock.calls.filter(([path]) => path === `${PATH}/deployments`).length
    ).toBeGreaterThanOrEqual(2)
    expect(refresh).toHaveBeenCalled()
    expect(w.get('[data-deployment="dep_build"]').text()).toContain('cancel requested')
    expect(
      w
        .get('[data-deployment="dep_build"]')
        .findAll('button')
        .some((b) => b.text() === 'Cancel build')
    ).toBe(false)
  })

  it('hides cancel from a viewer member but offers it to a deployer member', async () => {
    principal.value = { kind: 'member', login: 'viewer1' }
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/identity/workers')
        return { teams: [{ teamId: 'team-1', role: 'viewer' }] }
      if (path === `${PATH}/deployments`) return { deployments: [uploadDeployment()] }
      throw new Error(`unexpected ${path}`)
    })
    const viewerPage = mountPage(DeploymentsPage)
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/identity/workers')
    expect(
      viewerPage
        .get('[data-deployment="dep_build"]')
        .findAll('button')
        .some((b) => b.text() === 'Cancel build')
    ).toBe(false)
    viewerPage.unmount()

    api.mockReset()
    principal.value = { kind: 'member', login: 'deployer1' }
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/identity/workers')
        return { teams: [{ teamId: 'team-1', role: 'deployer' }] }
      if (path === `${PATH}/deployments`) return { deployments: [uploadDeployment()] }
      throw new Error(`unexpected ${path}`)
    })
    const deployerPage = mountPage(DeploymentsPage)
    await flushPromises()
    expect(
      deployerPage
        .get('[data-deployment="dep_build"]')
        .findAll('button')
        .some((b) => b.text() === 'Cancel build')
    ).toBe(true)
  })
})

describe('standalone container domains', () => {
  it('explains that a TCP-only container cannot take a domain', async () => {
    api.mockResolvedValue({ domains: [] })
    const w = mountPage(DomainsPage)
    await flushPromises()
    expect(w.find('[data-no-http]').exists()).toBe(true)
    expect(w.find('input').exists()).toBe(false)
  })

  it('shows TLS action required with the next retry and retries now', async () => {
    current = planeContainer({
      spec: {
        image: 'ghcr.io/acme/api:1',
        ports: [{ name: 'http', containerPort: 8080 }],
        instanceSize: { vcpuMicros: 250_000, memoryMib: 512, diskMb: 2000 },
      },
    })
    api.mockResolvedValue({
      domains: [
        {
          hostname: 'api.example.com',
          portName: 'http',
          status: 'VERIFIED',
          tlsStatus: 'FAILED',
          tlsErrorKind: 'dns',
          tlsError: 'the hostname does not resolve',
          tlsActionRequired: true,
          tlsNextRetryAt: new Date(Date.now() + 8 * 60_000).toISOString(),
        },
      ],
    })
    const w = mountPage(DomainsPage)
    await flushPromises()
    const row = w.get('[data-domain="api.example.com"]')
    expect(row.text()).toContain('TLS failed')
    expect(row.text()).toContain('action required')
    expect(row.text()).toContain('retry in 8m')
    await row
      .findAll('button')
      .find((b) => b.text() === 'Retry now')!
      .trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`${PATH}/domains/api.example.com/tls-check`, {
      method: 'POST',
    })
    expect(refresh).toHaveBeenCalled()
  })

  it('shows the TXT record for a pending domain and verifies it', async () => {
    current = planeContainer({
      spec: {
        image: 'ghcr.io/acme/api:1',
        ports: [{ name: 'http', containerPort: 8080 }],
        instanceSize: { vcpuMicros: 250_000, memoryMib: 512, diskMb: 2000 },
      },
    })
    api.mockResolvedValue({
      domains: [
        {
          hostname: 'api.example.com',
          portName: 'http',
          status: 'PENDING',
          verification: { name: '_openflare.api.example.com', value: 'tok-123' },
        },
      ],
    })
    const w = mountPage(DomainsPage)
    await flushPromises()
    expect(w.find('[data-no-http]').exists()).toBe(false)
    const txt = w.get('[data-verification="api.example.com"]')
    expect(txt.text()).toContain('_openflare.api.example.com')
    expect(txt.text()).toContain('tok-123')
    api.mockResolvedValue({ status: 'VERIFIED' })
    await w
      .get('[data-domain="api.example.com"]')
      .findAll('button')
      .find((b) => b.text() === 'Verify')!
      .trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`${PATH}/domains/api.example.com/verify`, { method: 'POST' })
    expect(refresh).toHaveBeenCalled()
  })

  it('marks a preemption challenge with its expiry and keeps the row actionable', async () => {
    current = planeContainer({
      spec: {
        image: 'ghcr.io/acme/api:1',
        ports: [{ name: 'http', containerPort: 8080 }],
        instanceSize: { vcpuMicros: 250_000, memoryMib: 512, diskMb: 2000 },
      },
    })
    const expiresAt = new Date(Date.now() + 3600_000).toISOString()
    api.mockResolvedValue({
      domains: [
        {
          hostname: 'api.example.com',
          portName: 'http',
          status: 'PENDING',
          kind: 'CUSTOM',
          preemption: true,
          verification: { name: '_openflare.api.example.com', value: 'tok-123', expiresAt },
        },
      ],
    })
    const w = mountPage(DomainsPage)
    await flushPromises()
    const txt = w.get('[data-verification="api.example.com"]')
    expect(txt.get('[data-preemption]').text()).toContain(
      'Another unverified claim for this hostname is pending'
    )
    expect(txt.text()).toContain('Valid until')
    const row = w.get('[data-domain="api.example.com"]')
    expect(row.findAll('button').some((b) => b.text() === 'Verify')).toBe(true)
    expect(row.findAll('button').some((b) => b.text() === 'Remove')).toBe(true)
  })

  it('offers one-click Domain Connect setup for a pending domain', async () => {
    current = planeContainer({
      spec: {
        image: 'ghcr.io/acme/api:1',
        ports: [{ name: 'http', containerPort: 8080 }],
        instanceSize: { vcpuMicros: 250_000, memoryMib: 512, diskMb: 2000 },
      },
    })
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/domains`) {
        return {
          domains: [
            {
              hostname: 'api.example.com',
              portName: 'http',
              status: 'PENDING',
              kind: 'CUSTOM',
              verification: { name: '_openflare.api.example.com', value: 'tok-123' },
            },
          ],
        }
      }
      if (path === `${PATH}/domains/api.example.com/domain-connect`) {
        return {
          supported: true,
          providerName: 'Provider DNS',
          applyUrl: 'https://connect.provider.test/apply?domain=example.com',
        }
      }
      throw new Error(`unexpected api path ${path}`)
    })
    const w = mountPage(DomainsPage)
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`${PATH}/domains/api.example.com/domain-connect`)
    const link = w.get('a.dc-link')
    expect(link.attributes('href')).toBe('https://connect.provider.test/apply?domain=example.com')
    expect(link.attributes('target')).toBe('_blank')
    expect(link.text()).toContain('Set up DNS automatically')
    expect(link.text()).toContain('Provider DNS')
    const txt = w.get('[data-verification="api.example.com"]')
    expect(txt.text()).toContain('manual records below remain available')
    expect(txt.text()).toContain('tok-123')
  })

  it('cancels Domain Connect detection when the app path changes', async () => {
    const otherPath = '/api/v1/cells/cell-1/teams/team-1/containers/worker'
    current = planeContainer({
      spec: {
        image: 'ghcr.io/acme/api:1',
        ports: [{ name: 'http', containerPort: 8080 }],
        instanceSize: { vcpuMicros: 250_000, memoryMib: 512, diskMb: 2000 },
      },
    })
    const pendingDomains = [
      {
        hostname: 'one.example.com',
        portName: 'http',
        status: 'PENDING',
        kind: 'CUSTOM',
        verification: { name: '_openflare.one.example.com', value: 'tok-shared' },
      },
      {
        hostname: 'two.example.com',
        portName: 'http',
        status: 'PENDING',
        kind: 'CUSTOM',
        verification: { name: '_openflare.two.example.com', value: 'tok-two' },
      },
    ]
    let finishFirstDetection!: (offer: unknown) => void
    let firstDetectionPending = true
    api.mockImplementation((path: string) => {
      if (path === `${PATH}/domains`) return Promise.resolve({ domains: pendingDomains })
      if (path === `${otherPath}/domains`) {
        return Promise.resolve({ domains: [pendingDomains[0]] })
      }
      if (path === `${PATH}/domains/one.example.com/domain-connect`) {
        if (firstDetectionPending) {
          firstDetectionPending = false
          return new Promise((resolve) => {
            finishFirstDetection = resolve
          })
        }
        return Promise.resolve({ supported: false, reason: 'no_domain_connect' })
      }
      if (path === `${PATH}/domains/two.example.com/domain-connect`) {
        return Promise.resolve({ supported: false, reason: 'no_domain_connect' })
      }
      if (path === `${otherPath}/domains/one.example.com/domain-connect`) {
        return Promise.resolve({ supported: false, reason: 'no_domain_connect' })
      }
      throw new Error(`unexpected api path ${path}`)
    })
    const w = mountPage(DomainsPage)
    await flushPromises()
    const firstConnect = `${PATH}/domains/one.example.com/domain-connect`
    const secondConnect = `${PATH}/domains/two.example.com/domain-connect`
    expect(api).toHaveBeenCalledWith(firstConnect)
    expect(api).not.toHaveBeenCalledWith(secondConnect)

    standaloneApiPath.value = otherPath
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`${otherPath}/domains`)
    expect(api).toHaveBeenCalledWith(`${otherPath}/domains/one.example.com/domain-connect`)
    expect(w.get('[data-verification="one.example.com"]').text()).toContain(
      'does not offer one-click setup'
    )

    finishFirstDetection({
      supported: true,
      providerName: 'Provider DNS',
      applyUrl: 'https://connect.provider.test/apply?domain=example.com',
    })
    await flushPromises()
    expect(w.find('a.dc-link').exists()).toBe(false)
    expect(w.get('[data-verification="one.example.com"]').text()).toContain(
      'does not offer one-click setup'
    )
    expect(api).not.toHaveBeenCalledWith(secondConnect)

    standaloneApiPath.value = PATH
    await flushPromises()
    expect(api.mock.calls.filter(([path]) => path === firstConnect)).toHaveLength(2)
  })

  it('shows the manual fallback note when Domain Connect is unavailable', async () => {
    current = planeContainer({
      spec: {
        image: 'ghcr.io/acme/api:1',
        ports: [{ name: 'http', containerPort: 8080 }],
        instanceSize: { vcpuMicros: 250_000, memoryMib: 512, diskMb: 2000 },
      },
    })
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/domains`) {
        return {
          domains: [
            {
              hostname: 'api.example.com',
              portName: 'http',
              status: 'PENDING',
              kind: 'CUSTOM',
              verification: { name: '_openflare.api.example.com', value: 'tok-123' },
            },
          ],
        }
      }
      if (path === `${PATH}/domains/api.example.com/domain-connect`) {
        return { supported: false, reason: 'no_domain_connect' }
      }
      throw new Error(`unexpected api path ${path}`)
    })
    const w = mountPage(DomainsPage)
    await flushPromises()
    expect(w.find('a.dc-link').exists()).toBe(false)
    expect(w.get('[data-verification="api.example.com"]').text()).toContain(
      'does not offer one-click setup'
    )
  })

  it('renders app domains, verification and TLS status in zh-CN without untranslated English copy', async () => {
    current = planeContainer({
      spec: {
        image: 'ghcr.io/acme/api:1',
        ports: [{ name: 'http', containerPort: 8080 }],
        instanceSize: { vcpuMicros: 250_000, memoryMib: 512, diskMb: 2000 },
      },
    })
    api.mockImplementation(async (path: string) => {
      if (path === `${PATH}/domains`) {
        return {
          domains: [
            {
              hostname: 'pending.example.com',
              portName: 'http',
              status: 'PENDING',
              kind: 'CUSTOM',
              verification: {
                name: '_openflare.pending.example.com',
                value: 'tok-123',
              },
            },
            {
              hostname: 'api.example.com',
              portName: 'http',
              status: 'VERIFIED',
              tlsStatus: 'FAILED',
              tlsErrorKind: 'dns',
              tlsError: 'the hostname does not resolve',
              tlsActionRequired: true,
              tlsNextRetryAt: new Date(Date.now() + 8 * 60_000).toISOString(),
            },
          ],
        }
      }
      if (path === `${PATH}/domains/pending.example.com/domain-connect`) {
        return {
          supported: true,
          providerName: 'Provider DNS',
          applyUrl: 'https://connect.provider.test/apply?domain=example.com',
        }
      }
      throw new Error(`unexpected api path ${path}`)
    })
    useI18n().setLocale('zh-CN')
    try {
      const w = mountPage(DomainsPage)
      await flushPromises()
      const text = w.text().replace(/\s+/g, ' ')
      expect(text).toContain(zhCN['appDomains.title'])
      expect(text).toContain(zhCN['appDomains.subtitle'])
      expect(text).toContain(zhCN['appDomains.status.pending'])
      expect(text).toContain(zhCN['appDomains.verify'])
      expect(text).toContain(zhCN['worker.hostnames.remove'])
      expect(text).toContain(zhCN['appDomains.add'])
      expect(text).toContain(zhCN['appDomains.dnsLead'])
      expect(text).toContain(zhCN['worker.hostnames.dcOffer'])
      expect(text).toContain(zhCN['worker.hostnames.tls.failed'])
      expect(text).toContain(zhCN['worker.hostnames.actionRequired'])
      for (const english of [
        'public HTTPS hostnames routed to an app port',
        'Verify',
        'Add',
        'Set up DNS automatically',
        'Add this TXT record at your DNS provider',
        'TLS failed',
        'action required',
      ]) {
        expect(text, english).not.toContain(english)
      }
    } finally {
      useI18n().setLocale('en')
    }
  })
})
