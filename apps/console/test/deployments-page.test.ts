import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import DeploymentsPage from '~/pages/workers/[name]/deployments.vue'
import WorkerVersionDiff from '~/components/WorkerVersionDiff.vue'
import Badge from '~/components/ui/Badge.vue'
import Button from '~/components/ui/Button.vue'
import Dialog from '~/components/ui/Dialog.vue'
import type { WorkerDetail } from '~/composables/useConsoleApi'

enableAutoUnmount(afterEach)

vi.stubGlobal('computed', computed)
vi.stubGlobal('ref', ref)
vi.stubGlobal('watch', watch)
vi.stubGlobal('onMounted', onMounted)
vi.stubGlobal('onBeforeUnmount', onBeforeUnmount)
vi.stubGlobal('definePageMeta', () => undefined)

const consoleApiMock = vi.fn()
const useWorkerDetailMock = vi.fn()
const useCellSelectionMock = vi.fn()
const useActionMock = vi.fn()
const successMock = vi.fn()
vi.stubGlobal('consoleApi', consoleApiMock)
vi.stubGlobal('useWorkerDetail', useWorkerDetailMock)
vi.stubGlobal('useCellSelection', useCellSelectionMock)
vi.stubGlobal('useAction', useActionMock)
vi.stubGlobal('useRoute', () => ({ params: { name: 'worker-a' } }))

const detail = ref<WorkerDetail | null>(null)
const detailPending = ref(false)
const refreshDetail = vi.fn()
const activeCell = ref('cell-1')
const actionPending = ref(false)

const workerDetail: WorkerDetail = {
  worker: {
    workerId: 'team-1:worker-a',
    teamId: 'team-1',
    name: 'worker-a',
    status: 'ACTIVE',
    activeVersionId: null,
    entrypoint: 'main.js',
    compatibilityDate: '2026-01-01',
    statusReason: null,
    deployedAt: null,
  },
  versions: [
    {
      versionId: 'version-1',
      status: 'UPLOADED',
      isActive: false,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  vars: [],
  jsonVars: null,
  observability: null,
  cache: null,
  secretKeys: [],
  hostnames: [],
  queueConsumers: [],
  tailConsumers: [],
}

const publication = {
  revision: 7,
  ackStatus: 'APPLIED',
  cause: 'ACTIVATE',
  workerId: 'team-1:worker-a',
  versionId: 'version-1',
  ackReason: null,
  ackTenantFailures: [],
  issuedAt: '2026-01-01T00:00:01.000Z',
}

async function flush() {
  for (let index = 0; index < 10; index++) await Promise.resolve()
  await nextTick()
}

function mountPage() {
  return mount(DeploymentsPage, {
    global: {
      components: {
        NuxtLink: { props: ['to'], template: '<a><slot /></a>' },
        WorkerVersionDiff,
        UiBadge: Badge,
        UiButton: Button,
        UiDialog: Dialog,
        UiSelect: { props: ['modelValue'], template: '<select><slot /></select>' },
      },
      stubs: { teleport: true },
    },
  })
}

describe('worker deployments publications', () => {
  beforeEach(() => {
    detail.value = null
    detailPending.value = false
    activeCell.value = 'cell-1'
    consoleApiMock.mockReset()
    successMock.mockReset()
    refreshDetail.mockReset()
    useWorkerDetailMock.mockReturnValue({
      detail,
      pending: detailPending,
      refresh: refreshDetail,
    })
    useCellSelectionMock.mockReturnValue({ activeCell })
    useActionMock.mockReturnValue({
      pending: actionPending,
      error: ref(null),
      run: async (
        fn: () => Promise<unknown>,
        opts: { success?: string | ((result: unknown) => string) } = {}
      ) => {
        const result = await fn()
        successMock(typeof opts.success === 'function' ? opts.success(result) : opts.success)
        return result
      },
    })
    consoleApiMock.mockImplementation((path: string) => {
      if (path.includes('/publications')) return Promise.resolve({ publications: [publication] })
      if (path.includes('/activate')) return Promise.resolve({ activated: false })
      return Promise.reject(new Error(`unexpected ${path}`))
    })
  })

  it('fetches publications before worker detail is ready and renders the unwrapped state', async () => {
    const wrapper = mountPage()
    await flush()
    expect(consoleApiMock).toHaveBeenCalledWith('/api/v1/cells/cell-1/publications?limit=1')
    expect(consoleApiMock.mock.calls[0]?.[0]).toContain('/publications')

    detail.value = {
      ...workerDetail,
      worker: { ...workerDetail.worker, activeVersionId: 'version-1' },
      versions: [{ ...workerDetail.versions[0]!, status: 'ACTIVE', isActive: true }],
    }
    await flush()
    expect(consoleApiMock).toHaveBeenCalledWith(
      '/api/v1/cells/cell-1/publications?limit=50&workerId=team-1%3Aworker-a'
    )
    expect(wrapper.text()).toContain('applied · rev 7')
    expect(wrapper.text()).toContain('ACTIVE')
    expect(wrapper.text()).not.toContain('LIVE')
  })

  it('surfaces publication fetch failure instead of silently rendering an empty list', async () => {
    consoleApiMock.mockImplementation((path: string) => {
      if (path.includes('/publications')) return Promise.reject(new Error('plane unavailable'))
      return Promise.reject(new Error(`unexpected ${path}`))
    })
    detail.value = workerDetail
    const wrapper = mountPage()
    await flush()
    expect(wrapper.get('[role="alert"]').text()).toContain('Publication state unavailable')
    expect(wrapper.text()).toContain('unavailable')
  })

  it('confirms activation with both version ids before activating and refreshing publications', async () => {
    detail.value = {
      ...workerDetail,
      worker: { ...workerDetail.worker, activeVersionId: 'version-2' },
      versions: [
        {
          versionId: 'version-2',
          status: 'ACTIVE',
          isActive: true,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
        {
          versionId: 'version-1',
          status: 'SUPERSEDED',
          isActive: false,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    }
    const wrapper = mountPage()
    await flush()
    const publicationCalls = () =>
      consoleApiMock.mock.calls.filter(([path]) => String(path).includes('/publications')).length
    expect(publicationCalls()).toBe(2)
    const activateCalls = () =>
      consoleApiMock.mock.calls.filter(([path]) => String(path).includes('/activate')).length
    const dialogButton = (text: string) =>
      wrapper
        .get('[role="alertdialog"]')
        .findAll('button')
        .find((button) => button.text() === text)!

    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Review')!
      .trigger('click')
    await flush()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Activate this version')!
      .trigger('click')
    await flush()
    expect(activateCalls()).toBe(0)
    expect(wrapper.get('[role="alertdialog"]').text()).toContain(
      'Activating version version-1 replaces currently-serving version version-2.'
    )
    await dialogButton('Cancel').trigger('click')
    await flush()
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect(activateCalls()).toBe(0)

    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Review')!
      .trigger('click')
    await flush()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Activate this version')!
      .trigger('click')
    await flush()
    await dialogButton('Activate').trigger('click')
    await flush()
    expect(activateCalls()).toBe(1)
    // The cell has not confirmed the switch, so the toast must not claim it.
    expect(successMock).toHaveBeenCalledWith(
      'version-1 was published for worker-a; the cell has not confirmed it yet'
    )
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect(refreshDetail).toHaveBeenCalled()
    expect(publicationCalls()).toBe(4)
  })

  it('does not poll terminal publication states', async () => {
    vi.useFakeTimers()
    consoleApiMock.mockImplementation((path: string) => {
      if (path.includes('/publications')) {
        return Promise.resolve({ publications: [{ ...publication, ackStatus: 'REJECTED' }] })
      }
      return Promise.reject(new Error(`unexpected ${path}`))
    })
    detail.value = workerDetail
    mountPage()
    await flush()
    const publicationCalls = () =>
      consoleApiMock.mock.calls.filter(([path]) => String(path).includes('/publications')).length
    const before = publicationCalls()
    await vi.advanceTimersByTimeAsync(10_000)
    await flush()
    expect(publicationCalls()).toBe(before)
    vi.useRealTimers()
  })

  it('polls pending publication states', async () => {
    vi.useFakeTimers()
    consoleApiMock.mockImplementation((path: string) => {
      if (path.includes('/publications')) {
        return Promise.resolve({ publications: [{ ...publication, ackStatus: 'PENDING' }] })
      }
      return Promise.reject(new Error(`unexpected ${path}`))
    })
    detail.value = workerDetail
    mountPage()
    await flush()
    const publicationCalls = () =>
      consoleApiMock.mock.calls.filter(([path]) => String(path).includes('/publications')).length
    const before = publicationCalls()
    await vi.advanceTimersByTimeAsync(2500)
    await flush()
    expect(publicationCalls()).toBeGreaterThan(before)
    vi.useRealTimers()
  })

  it('uses the row isActive flag instead of comparing against activeVersionId', async () => {
    detail.value = {
      ...workerDetail,
      worker: { ...workerDetail.worker, activeVersionId: 'version-1' },
      versions: [
        {
          versionId: 'version-2',
          status: 'ACTIVE',
          isActive: true,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
        {
          versionId: 'version-1',
          status: 'SUPERSEDED',
          isActive: false,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    }
    const wrapper = mountPage()
    await flush()
    const rows = wrapper.findAll('tbody tr')
    const stale = rows.find((row) => row.text().includes('version-1'))!
    const serving = rows.find((row) => row.text().includes('version-2'))!
    expect(serving.text()).toContain('ACTIVE')
    expect(stale.text()).not.toContain('ACTIVE')
    expect(stale.findAll('button').some((button) => button.text() === 'Review')).toBe(true)
    expect(serving.findAll('button').some((button) => button.text() === 'Review')).toBe(false)
  })

  it('falls back to activeVersionId only when rows predate the isActive field', async () => {
    detail.value = {
      ...workerDetail,
      worker: { ...workerDetail.worker, activeVersionId: 'version-1' },
      versions: [
        {
          versionId: 'version-2',
          status: 'ACTIVE',
          createdAt: '2026-01-02T00:00:00.000Z',
        },
        {
          versionId: 'version-1',
          status: 'ACTIVE',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    }
    const wrapper = mountPage()
    await flush()
    const rows = wrapper.findAll('tbody tr')
    const serving = rows.find((row) => row.text().includes('version-1'))!
    const inactive = rows.find((row) => row.text().includes('version-2'))!
    expect(serving.text()).toContain('ACTIVE')
    expect(inactive.text()).not.toContain('ACTIVE')
    expect(serving.findAll('button').some((button) => button.text() === 'Review')).toBe(false)
    expect(inactive.findAll('button').some((button) => button.text() === 'Review')).toBe(true)
  })

  it('compares a row against the active version in a dialog, not a detached panel', async () => {
    detail.value = {
      ...workerDetail,
      worker: { ...workerDetail.worker, activeVersionId: 'version-2' },
      versions: [
        {
          versionId: 'version-2',
          status: 'ACTIVE',
          isActive: true,
          createdAt: '2026-01-02T00:00:00.000Z',
          bundleSha256: 'bbb',
        },
        {
          versionId: 'version-1',
          status: 'SUPERSEDED',
          isActive: false,
          createdAt: '2026-01-01T00:00:00.000Z',
          bundleSha256: 'aaa',
        },
      ],
    } as WorkerDetail
    const wrapper = mountPage()
    await flush()
    expect(wrapper.text()).not.toContain('Publication history')
    expect(wrapper.find('details').exists()).toBe(false)
    const compare = wrapper.findAll('button').filter((b) => b.text() === 'Review')
    expect(compare).toHaveLength(1) // only the inactive row
    await compare[0]!.trigger('click')
    await flush()
    const dialog = wrapper.get('[role="dialog"]')
    const labelledby = dialog.attributes('aria-labelledby')
    expect(dialog.attributes('aria-label')).toBeUndefined()
    expect(labelledby).toBeTruthy()
    expect(dialog.get(`[id="${labelledby}"]`).text()).toBe('Compare versions')
    expect(dialog.text()).toContain('bundleSha256')
    expect(dialog.text()).toContain('Activate this version')
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})
