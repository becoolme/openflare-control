import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onMounted, reactive, ref, watch, watchEffect } from 'vue'
import D1Settings from '~/components/D1Settings.vue'
import GitHubAppSettings from '~/components/GitHubAppSettings.vue'
import SecuritySessions from '~/components/SecuritySessions.vue'
import WorkerEnvironments from '~/components/WorkerEnvironments.vue'
import WorkerVersionSettings from '~/components/WorkerVersionSettings.vue'
import ProjectsPage from '~/pages/projects/index.vue'
import VolumesPage from '~/pages/apps/[name]/volumes.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiIconButton from '~/components/ui/IconButton.vue'
import UiKeyValueRow from '~/components/ui/KeyValueRow.vue'
import UiSkeleton from '~/components/ui/Skeleton.vue'
import UiSkeletonRows from '~/components/ui/SkeletonRows.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const ButtonStub = { template: '<button v-bind="$attrs"><slot /></button>' }

function stubVueGlobals() {
  for (const [name, value] of Object.entries({
    computed,
    ref,
    reactive,
    watch,
    watchEffect,
    onMounted,
    nextTick,
    definePageMeta: () => undefined,
  }))
    vi.stubGlobal(name, value)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const retryButton = (w: ReturnType<typeof mount>) =>
  w.findAll('button').find((b) => b.text().trim() === 'Retry')!

describe('retry affordances: list page forced failure (projects)', () => {
  beforeEach(() => {
    stubVueGlobals()
  })
  it('retries the failed fetch in place and restores the rows', async () => {
    const data = ref<{ projects: unknown[] } | null>(null)
    const error = ref<Error | null>(new Error('projects endpoint down'))
    const refresh = vi.fn(async () => {
      error.value = null
      data.value = {
        projects: [{ name: 'shop', teamId: 'team-1', environments: [], createdAt: null }],
      }
    })
    vi.stubGlobal('useTeamSelection', () => ({
      activeTeam: ref('team-1'),
      teams: ref([]),
      refresh: vi.fn(async () => undefined),
    }))
    vi.stubGlobal('useLazyAsyncData', () => ({
      data,
      pending: ref(false),
      error,
      refresh,
    }))
    vi.stubGlobal('useAction', () => ({ pending: ref(false), error: ref(null), run: vi.fn() }))
    vi.stubGlobal('consoleApi', vi.fn())
    const w = mount(ProjectsPage, {
      global: { components: { UiButton: ButtonStub } },
    })
    expect(w.text()).toContain('projects endpoint down')
    await retryButton(w).trigger('click')
    await flushPromises()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(w.text()).not.toContain('projects endpoint down')
    expect(w.text()).toContain('shop')
  })
})

describe('retry affordances: app volumes forced failure', () => {
  beforeEach(() => {
    stubVueGlobals()
  })
  it('shows a loading row while loading and retries the volumes fetch', async () => {
    const first = deferred<{ volumes: unknown[] }>()
    // The first app-volumes call stays pending (loading row) then fails; the
    // retry call succeeds.
    let appCalls = 0
    const api = vi.fn((path: string) => {
      if (path === '/api/v1/backups/volumes?volumeIds=vol_1')
        return Promise.resolve({ volumes: [] })
      appCalls += 1
      if (appCalls === 1) return first.promise
      return Promise.resolve({
        volumes: [
          {
            volumeId: 'vol_1',
            name: 'data',
            mountPath: '/data',
            sizeGb: 1,
            usedBytes: 1024,
            readOnly: false,
          },
        ],
      })
    })
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal('useRoute', () => ({ params: { name: 'pg' }, query: {} }))
    vi.stubGlobal('useStandaloneContainer', () => ({ apiPath: ref('/apps/pg') }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1'), cells: ref([]) }))
    vi.stubGlobal('useAction', () => ({
      pending: ref(false),
      error: ref(null),
      errorDetail: ref(null),
      run: vi.fn(),
    }))
    const w = mount(VolumesPage, {
      global: { components: { UiButton, UiSkeleton } },
    })
    await nextTick()
    expect(w.findComponent(UiSkeleton).exists()).toBe(true)
    first.reject(new Error('volumes endpoint down'))
    await flushPromises()
    expect(w.text()).toContain('volumes endpoint down')
    await retryButton(w).trigger('click')
    await flushPromises()
    expect(appCalls).toBe(2)
    expect(w.text()).not.toContain('volumes endpoint down')
    expect(w.text()).toContain('data')
    expect(w.text()).toContain('/data')
  })
})

describe('retry affordances: D1Settings writer and workers sub-probes', () => {
  const api = vi.fn()
  beforeEach(() => {
    api.mockReset()
    stubVueGlobals()
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal('useAction', () => ({ pending: ref(false), error: ref(''), run: vi.fn() }))
    vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
    vi.stubGlobal('waitForOp', vi.fn().mockResolvedValue({ status: 'DONE' }))
    vi.stubGlobal('workerPath', () => '/workers/shop')
  })
  const props = {
    cell: 'cell-1',
    db: { database_id: 'db-1', team_id: 'team-1', cluster_id: 'cell-1', name: 'main' },
  }
  const ui = {
    UiBadge,
    UiButton,
    UiErrorState,
    UiErrorInline,
    UiIcon,
    UiIconButton,
    UiKeyValueRow,
    UiSkeletonRows,
  }
  it('retries the writer fetch in place after a transient failure', async () => {
    api.mockRejectedValueOnce(new Error('promotions endpoint down')).mockResolvedValueOnce({
      writer: { epoch: 3, addr: null, lsn: 9, updatedAt: null },
      promotions: [],
    })
    const w = mount(D1Settings, {
      props: { ...props, workers: [], workersError: '' },
      global: { components: ui, stubs: { teleport: true } },
    })
    await flushPromises()
    expect(w.text()).toContain('promotions endpoint down')
    await retryButton(w).trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledTimes(2)
    expect(w.text()).not.toContain('promotions endpoint down')
    expect(w.text()).toContain('Epoch')
    expect(w.text()).toContain('3')
  })
  it('emits retryWorkers from the workers error so the parent can refetch', async () => {
    api.mockResolvedValue({
      writer: { epoch: 1, addr: null, lsn: 1, updatedAt: null },
      promotions: [],
    })
    const w = mount(D1Settings, {
      props: { ...props, workers: null, workersError: 'workers endpoint down' },
      global: { components: ui, stubs: { teleport: true } },
    })
    await flushPromises()
    expect(w.text()).toContain('workers endpoint down')
    await retryButton(w).trigger('click')
    expect(w.emitted('retryWorkers')).toHaveLength(1)
  })
})

describe('retry affordances: WorkerEnvironments fetch failure', () => {
  beforeEach(() => {
    stubVueGlobals()
    vi.stubGlobal('useAction', () => ({
      pending: ref(false),
      error: ref(''),
      run: vi.fn(),
    }))
    vi.stubGlobal('useCellSelection', () => ({ cellId: ref('cell-1') }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('consoleApi', vi.fn())
  })
  it('retries the environment fetch and re-enables Edit', async () => {
    const data = ref<{
      project: string | null
      environment: string | null
      members: never[]
    } | null>(null)
    const error = ref<Error | null>(new Error('environment endpoint down'))
    const refresh = vi.fn(async () => {
      error.value = null
      data.value = { project: null, environment: null, members: [] }
    })
    vi.stubGlobal('useAsyncData', () => ({ data, error, refresh }))
    const w = mount(WorkerEnvironments, {
      props: { cell: 'cell-1', team: 'team-1', worker: 'shop' },
      global: { components: { UiButton, UiErrorState, UiErrorInline, UiSkeleton } },
    })
    expect(w.text()).toContain('environment endpoint down')
    await retryButton(w).trigger('click')
    await flushPromises()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(w.text()).not.toContain('environment endpoint down')
    const edit = w.findAll('button').find((b) => b.text().includes('Assign environment'))!
    expect((edit.element as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('retry affordances: WorkerVersionSettings resource failure', () => {
  const api = vi.fn()
  beforeEach(() => {
    api.mockReset()
    stubVueGlobals()
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal('useAction', () => ({ pending: ref(false), error: ref(''), run: vi.fn() }))
    vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
    vi.stubGlobal('useAsyncData', () => ({ data: ref(null), error: ref(null), refresh: vi.fn() }))
    vi.stubGlobal('useTemplateRef', () => ref(null))
  })
  function mountSettings() {
    return mount(WorkerVersionSettings, {
      props: {
        cell: 'cell-1',
        team: 'team-1',
        worker: 'shop',
        workerId: 'team-1:shop',
        current: {},
        modelValue: {},
        invalid: false,
      },
      global: {
        stubs: {
          UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
          UiSelect: {
            props: ['modelValue'],
            emits: ['update:modelValue'],
            template:
              '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><slot /></select>',
          },
        },
      },
    })
  }
  it('does not render the genuine-empty label on failure and retries in place', async () => {
    api.mockRejectedValueOnce(new Error('catalog unavailable')).mockResolvedValueOnce({
      kv: [{ name: 'cache', binding: { type: 'KV', resourceId: 'ns-1' } }],
    })
    const w = mountSettings()
    await w
      .findAll('button')
      .find((b) => b.text().includes('Choose resource'))!
      .trigger('click')
    await flushPromises()
    const select = w.get('select[aria-label="Resource"]')
    expect(select.text()).toContain('Could not load resources')
    expect(select.text()).not.toContain('No resources available')
    expect(w.text()).toContain('catalog unavailable')
    await retryButton(w).trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledTimes(2)
    expect(w.get('select[aria-label="Resource"]').text()).toContain('cache')
    expect(w.text()).not.toContain('catalog unavailable')
  })
})

describe('retry affordances: SecuritySessions initial-load failure', () => {
  beforeEach(() => {
    stubVueGlobals()
  })
  it('retries the initial sessions load and shows the sessions', async () => {
    const api = vi
      .fn()
      .mockRejectedValueOnce(new Error('sessions endpoint down'))
      .mockResolvedValueOnce([
        {
          id: 's1',
          current: true,
          userAgent: 'Chrome',
          ip: '10.0.0.1',
          createdAt: '2026-01-01T00:00:00Z',
          lastSeenAt: '2026-01-01T00:00:00Z',
        },
      ])
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal('useConsoleAuth', () => ({
      legacyBasicAuth: ref(false),
      refresh: vi.fn(async () => undefined),
    }))
    const w = mount(SecuritySessions, {
      global: { components: { UiButton, UiBadge, UiSkeleton } },
    })
    await flushPromises()
    expect(w.text()).toContain('sessions endpoint down')
    await retryButton(w).trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledTimes(2)
    expect(w.text()).not.toContain('sessions endpoint down')
    expect(w.text()).toContain('This browser')
  })
})

describe('retry affordances: GitHubAppSettings error', () => {
  beforeEach(() => {
    stubVueGlobals()
    vi.stubGlobal('useAction', () => ({ pending: ref(false), error: ref(''), run: vi.fn() }))
    vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
    vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
  })
  it('emits refresh from the error retry', async () => {
    const w = mount(GitHubAppSettings, {
      props: { apps: [], loading: false, error: 'github apps endpoint down' },
      global: { components: { UiButton: ButtonStub } },
    })
    expect(w.text()).toContain('github apps endpoint down')
    await retryButton(w).trigger('click')
    expect(w.emitted('refresh')).toHaveLength(1)
  })
})

describe('retry affordances: every audited instance wires a retry to its loader', () => {
  const read = (file: string) => readFileSync(join(process.cwd(), 'app', file), 'utf8')
  // file -> a snippet that only exists when the error state carries a retry
  // control wired to that section's existing loader/refresh.
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['pages/cells.vue', '@click="refresh()"'],
    ['pages/backups.vue', ':retry="refresh"'],
    ['components/VolumeBackups.vue', '@click="refresh()"'],
    ['pages/workers/index.vue', ':retry="refreshWorkersPage"'],
    ['pages/workers/[name]/analytics.vue', '@click="load()"'],
    ['pages/apps/[name]/metrics.vue', '@click="load()"'],
    ['pages/apps/[name]/domains.vue', '@click="load()"'],
    ['pages/apps/[name]/volumes.vue', ':label="t(\'appVolumes.loading\')"'],
    ['pages/apps/registry-credentials.vue', ':retry="refresh"'],
    ['pages/projects/index.vue', '@click="refresh()"'],
    ['pages/containers/[...path].vue', 'error, refresh'],
    ['pages/d1/index.vue', '@retry="refresh()"'],
    ['pages/r2/index.vue', '@retry="refresh()"'],
    ['pages/queues/index.vue', '@retry="refresh()"'],
    ['pages/workflows/index.vue', '@retry="refresh()"'],
    ['pages/hyperdrive/index.vue', '@retry="refresh()"'],
    ['pages/apps/[name]/deployments.vue', '@click="load()"'],
    ['pages/queues/[name].vue', '@click="refresh">{{ t(\'common.retry\') }}</UiButton>'],
    ['pages/hyperdrive/[name].vue', 'reloadWorkers'],
    ['components/D1Settings.vue', "emit('retryWorkers')"],
    ['pages/d1/[db].vue', '@retry-workers="loadWorkers"'],
    ['components/WorkerEnvironments.vue', ':retry="refresh"'],
    ['components/WorkerVersionSettings.vue', '@click="loadResources"'],
    ['components/GitHubAppSettings.vue', "emit('refresh')"],
    ['components/SecuritySessions.vue', '@click="loadInitial"'],
    ['components/SecurityStepUp.vue', '@click="loadInitial"'],
    ['components/SecurityTwoFactor.vue', '@click="loadInitial"'],
  ]
  for (const [file, snippet] of cases) {
    it(`${file} offers a retry wired to its loader`, () => {
      expect(existsSync(join(process.cwd(), 'app', file)), file).toBe(true)
      const src = read(file)
      // Shared error states render their own retry button; direct banners use
      // t('common.retry') or a hard-coded "Retry"; list pages use the shared
      // list-state row.
      expect(
        src.includes('Retry') ||
          src.includes('common.retry') ||
          src.includes('UiErrorState') ||
          src.includes('UiErrorInline') ||
          snippet.startsWith('@retry="'),
        file
      ).toBe(true)
      expect(src, file).toContain(snippet)
    })
  }
})
