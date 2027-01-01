import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import DeploymentsPage from '~/pages/workers/[name]/deployments.vue'
import WorkerVersionDiff from '~/components/WorkerVersionDiff.vue'
import Badge from '~/components/ui/Badge.vue'
import Button from '~/components/ui/Button.vue'
import Dialog from '~/components/ui/Dialog.vue'
import type { WorkerDetail } from '~/composables/useConsoleApi'
import { translate, useI18n } from '~/composables/useI18n'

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
    expect(wrapper.text()).toContain('Live on all cells')
    const row = wrapper.findAll('tbody tr').find((r) => r.text().includes('version-1'))!
    const status = row.findAll('td')[4]!.find('span[title]')
    expect(status.attributes('title')).toBe('rev 7')
    expect(wrapper.text()).toContain('ACTIVE')
    expect(wrapper.text()).not.toContain('LIVE')
    expect(wrapper.text()).not.toContain('applied · rev')
  })

  it('renders plain rollout wording instead of internal ack statuses', async () => {
    detail.value = {
      ...workerDetail,
      worker: { ...workerDetail.worker, activeVersionId: 'version-1' },
      versions: [{ ...workerDetail.versions[0]!, status: 'ACTIVE', isActive: true }],
    }
    consoleApiMock.mockImplementation((path: string) => {
      if (path.includes('/publications')) {
        return Promise.resolve({
          publications: [{ ...publication, ackStatus: 'PARTIAL' }],
        })
      }
      return Promise.reject(new Error(`unexpected ${path}`))
    })
    const wrapper = mountPage()
    await flush()
    const row = wrapper.findAll('tbody tr').find((r) => r.text().includes('version-1'))!
    expect(row.text()).toContain('Rolling out — failures reported')
    expect(row.text()).not.toContain('partial')
    consoleApiMock.mockImplementation((path: string) => {
      if (path.includes('/publications')) {
        return Promise.resolve({
          publications: [{ ...publication, ackStatus: 'PENDING' }],
        })
      }
      return Promise.reject(new Error(`unexpected ${path}`))
    })
    const pending = mountPage()
    await flush()
    const pendingRow = pending.findAll('tbody tr').find((r) => r.text().includes('version-1'))!
    expect(pendingRow.text()).toContain('Rolling out…')
    expect(pendingRow.text()).not.toContain('pending')
    consoleApiMock.mockImplementation((path: string) => {
      if (path.includes('/publications')) {
        return Promise.resolve({
          publications: [{ ...publication, ackStatus: 'REJECTED' }],
        })
      }
      return Promise.reject(new Error(`unexpected ${path}`))
    })
    const rejected = mountPage()
    await flush()
    const rejectedRow = rejected.findAll('tbody tr').find((r) => r.text().includes('version-1'))!
    expect(rejectedRow.text()).toContain('Rollout rejected')
    expect(rejectedRow.text()).not.toContain('rejected ·')
  })

  it('shows version and creator names before their copyable IDs', async () => {
    detail.value = {
      ...workerDetail,
      worker: { ...workerDetail.worker, activeVersionId: 'version-2' },
      versions: [
        {
          versionId: 'version-2',
          status: 'ACTIVE',
          isActive: true,
          createdAt: '2026-01-02T12:00:00.000Z',
          changeNote: 'Smoke test',
          createdById: 'member:alice',
        },
      ],
    }
    const wrapper = mountPage()
    await flush()
    const row = wrapper.get('tbody tr')
    const text = row.text()
    expect(text).toContain('Smoke test')
    expect(text).toContain('alice')
    expect(text).toContain('member:alice')
    expect(text).toContain('version-2')
    expect(text.indexOf('alice')).toBeLessThan(text.indexOf('member:alice'))
    expect(text.indexOf('Smoke test')).toBeLessThan(text.indexOf('version-2'))
    expect(row.find('[data-stub="UiCopyButton"]').exists()).toBe(true)
  })

  it('localizes the stuck-rollout panel and keeps raw diagnostics inside collapsed details', async () => {
    consoleApiMock.mockImplementation((path: string) => {
      if (path.includes('/publications')) {
        return Promise.resolve({
          publications: [
            {
              ...publication,
              ackStatus: 'REJECTED',
              ackReason: 'tenant boot failed',
              ackTenantFailures: [
                {
                  tenant: 'team-1:worker-a',
                  code: 'BOOT',
                  detail: 'ReferenceError: x is not defined',
                },
              ],
            },
          ],
        })
      }
      return Promise.reject(new Error(`unexpected ${path}`))
    })
    detail.value = workerDetail
    const { setLocale } = useI18n()
    setLocale('zh-CN')
    let wrapper: ReturnType<typeof mountPage> | null = null
    try {
      wrapper = mountPage()
      await flush()
      const banner = wrapper.get(
        `[aria-label="${translate('zh-CN', 'deployments.rolloutStatus')}"]`
      )
      expect(banner.text()).toContain(
        translate('zh-CN', 'deployments.rolloutFailure.rejected.title')
      )
      expect(banner.text()).toContain(
        translate('zh-CN', 'deployments.rolloutFailure.rejected.detail')
      )
      expect(banner.text()).toContain(translate('zh-CN', 'common.details'))
      const details = banner.get('details')
      expect((details.element as HTMLDetailsElement).open).toBe(false)
      const raw = details.get('pre').text()
      expect(raw).toContain('tenant boot failed')
      expect(raw).toContain('team-1:worker-a: BOOT')
      expect(raw).toContain('ReferenceError: x is not defined')
      expect(banner.text().match(/tenant boot failed/g)).toHaveLength(1)
    } finally {
      setLocale('en')
      wrapper?.unmount()
    }
  })

  it('does not warn for a superseded latest rollout', async () => {
    consoleApiMock.mockImplementation((path: string) => {
      if (path.includes('/publications')) {
        return Promise.resolve({
          publications: [{ ...publication, ackStatus: 'SUPERSEDED', ackReason: null }],
        })
      }
      return Promise.reject(new Error(`unexpected ${path}`))
    })
    detail.value = workerDetail
    const wrapper = mountPage()
    await flush()
    expect(
      wrapper.find(`[aria-label="${translate('en', 'deployments.rolloutStatus')}"]`).exists()
    ).toBe(false)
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

  it('offers a rollback row action whose confirm names the current and target versions', async () => {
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
    consoleApiMock.mockImplementation((path: string) => {
      if (path.includes('/publications')) return Promise.resolve({ publications: [publication] })
      if (path.includes('/activate')) return Promise.resolve({ activated: true })
      return Promise.reject(new Error(`unexpected ${path}`))
    })
    const wrapper = mountPage()
    await flush()
    const rows = wrapper.findAll('tbody tr')
    const activeRow = rows.find((row) => row.text().includes('version-2'))!
    const inactiveRow = rows.find((row) => row.text().includes('version-1'))!
    expect(
      activeRow.findAll('button').some((button) => button.text() === 'Roll back to this version')
    ).toBe(false)
    const rollback = inactiveRow
      .findAll('button')
      .find((button) => button.text() === 'Roll back to this version')!
    expect(rollback).toBeDefined()
    await rollback.trigger('click')
    await flush()
    expect(consoleApiMock.mock.calls.some(([path]) => String(path).includes('/activate'))).toBe(
      false
    )
    const dialog = wrapper.get('[role="alertdialog"]')
    expect(dialog.text()).toContain('Roll back to version version-1?')
    expect(dialog.text()).toContain('currently-serving version version-2')
    expect(dialog.text()).toContain('version-1')
    await dialog
      .findAll('button')
      .find((button) => button.text() === 'Roll back')!
      .trigger('click')
    await flush()
    const activation = consoleApiMock.mock.calls.find(([path]) =>
      String(path).includes('/activate')
    )
    expect(activation).toBeTruthy()
    expect(activation![0]).toContain('version-1')
    expect(successMock).toHaveBeenCalledWith('worker-a rolled back to version-1')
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
    expect(dialog.text()).not.toContain('bundleSha256')
    expect(dialog.text()).toContain('Bundle digest')
    expect(dialog.find('[data-field-key="bundleSha256"]').exists()).toBe(true)
    expect(dialog.text()).toContain('Activate this version')
  })
  it('shows the active split with per-version weights', async () => {
    detail.value = {
      ...workerDetail,
      worker: {
        ...workerDetail.worker,
        activeVersionId: 'version-1',
        trafficSplit: [
          { versionId: 'version-1', percentage: 95 },
          { versionId: 'version-2', percentage: 5 },
        ],
      },
      versions: [
        {
          versionId: 'version-2',
          status: 'ACTIVE',
          isActive: true,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
        {
          versionId: 'version-1',
          status: 'ACTIVE',
          isActive: true,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    }
    const wrapper = mountPage()
    await flush()
    const banner = wrapper.get('[aria-label="Traffic split"]')
    expect(banner.text()).toContain('version-1 · 95%')
    expect(banner.text()).toContain('version-2 · 5%')
    const rows = wrapper.findAll('tbody tr')
    expect(rows.find((row) => row.text().includes('version-1'))!.text()).toContain('95%')
    expect(rows.find((row) => row.text().includes('version-2'))!.text()).toContain('5%')
  })

  it('shows per-version error rates side by side with the split weights', async () => {
    detail.value = {
      ...workerDetail,
      worker: {
        ...workerDetail.worker,
        activeVersionId: 'version-1',
        trafficSplit: [
          { versionId: 'version-1', percentage: 95 },
          { versionId: 'version-2', percentage: 5 },
        ],
      },
      versions: [
        {
          versionId: 'version-2',
          status: 'ACTIVE',
          isActive: true,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
        {
          versionId: 'version-1',
          status: 'ACTIVE',
          isActive: true,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    }
    consoleApiMock.mockImplementation((path: string) => {
      if (path.includes('/publications')) return Promise.resolve({ publications: [publication] })
      if (path.includes('logs/stats')) {
        if (path.includes('where'))
          return Promise.resolve({
            buckets: [{ startMs: 0, total: 3, groups: { 'version-2': 3 } }],
          })
        return Promise.resolve({
          buckets: [{ startMs: 0, total: 110, groups: { 'version-1': 100, 'version-2': 10 } }],
        })
      }
      if (path.includes('/activate')) return Promise.resolve({})
      return Promise.reject(new Error(`unexpected ${path}`))
    })
    const wrapper = mountPage()
    await flush()
    const banner = wrapper.get('[aria-label="Traffic split"]')
    // version-1: 0 errors of 100 requests; version-2: 3 of 10 (30% > 5% threshold).
    expect(banner.text()).toContain('version-1 · 95% · 0.0% errors')
    expect(banner.text()).toContain('version-2 · 5% · 30.0% errors')
    // The stats query is scoped to the worker, grouped by script version and
    // filtered to outcome rows; the error read adds the non-ok outcome clause.
    const statsCalls = consoleApiMock.mock.calls
      .map((call) => String(call[0]))
      .filter((path) => path.includes('logs/stats'))
    expect(statsCalls).toHaveLength(2)
    expect(statsCalls[0]).toContain('groupBy=scriptVersion')
    expect(statsCalls[0]).toContain('workers=team-1%3Aworker-a')
    expect(statsCalls.some((path) => path.includes('where=outcome'))).toBe(true)
  })

  it('starts a canary split from an inactive version and posts the weighted set', async () => {
    detail.value = {
      ...workerDetail,
      worker: { ...workerDetail.worker, activeVersionId: 'version-1' },
      versions: [
        {
          versionId: 'version-2',
          status: 'UPLOADED',
          isActive: false,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
        {
          versionId: 'version-1',
          status: 'ACTIVE',
          isActive: true,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    }
    const wrapper = mountPage()
    await flush()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Split…')!
      .trigger('click')
    await flush()
    // The suggested distribution is a small canary share off the stable version.
    const inputs = wrapper.findAll('input[type="number"]')
    expect(inputs).toHaveLength(2)
    expect(Number((inputs[0]!.element as HTMLInputElement).value)).toBe(90)
    expect(Number((inputs[1]!.element as HTMLInputElement).value)).toBe(10)
    expect(wrapper.text()).toContain('Total: 100%')
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Apply split')!
      .trigger('click')
    await flush()
    const activation = consoleApiMock.mock.calls.find(([path]) =>
      String(path).includes('/activate')
    )
    expect(activation).toBeTruthy()
    expect(activation![0]).toContain('version-1')
    expect((activation![1] as { body: unknown }).body).toEqual({
      strategy: 'percentage',
      versions: [
        { versionId: 'version-1', percentage: 90 },
        { versionId: 'version-2', percentage: 10 },
      ],
    })
    expect(refreshDetail).toHaveBeenCalled()
  })

  it.each([
    [{ activated: false }, 'the cell has not confirmed it yet'],
    [{ activated: true }, 'Traffic split updated'],
  ])('reports the split outcome for %j', async (response, message) => {
    detail.value = {
      ...workerDetail,
      worker: { ...workerDetail.worker, activeVersionId: 'version-1' },
      versions: [
        {
          versionId: 'version-2',
          status: 'UPLOADED',
          isActive: false,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
        {
          versionId: 'version-1',
          status: 'ACTIVE',
          isActive: true,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    }
    consoleApiMock.mockImplementation((path: string) =>
      Promise.resolve(path.includes('/activate') ? response : { publications: [publication] })
    )
    const wrapper = mountPage()
    await flush()
    const click = async (label: string) => {
      await wrapper
        .findAll('button')
        .find((button) => button.text() === label)!
        .trigger('click')
      await flush()
    }
    await click('Split…')
    await click('Apply split')
    expect(successMock).toHaveBeenCalledWith(expect.stringContaining(message))
  })

  it('disables apply while the weights do not total 100', async () => {
    detail.value = {
      ...workerDetail,
      worker: { ...workerDetail.worker, activeVersionId: 'version-1' },
      versions: [
        {
          versionId: 'version-2',
          status: 'UPLOADED',
          isActive: false,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
        {
          versionId: 'version-1',
          status: 'ACTIVE',
          isActive: true,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    }
    const wrapper = mountPage()
    await flush()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Split…')!
      .trigger('click')
    await flush()
    const canary = wrapper.findAll('input[type="number"]')[1]!
    ;(canary.element as HTMLInputElement).value = '40'
    await canary.trigger('input')
    await flush()
    expect(wrapper.text()).toContain('Total: 130%')
    const apply = wrapper.findAll('button').find((button) => button.text() === 'Apply split')!
    expect(apply.attributes('disabled')).toBeDefined()
    expect(consoleApiMock.mock.calls.some(([path]) => String(path).includes('/activate'))).toBe(
      false
    )
  })

  it('adjusts a live split and ends it with a plain activation', async () => {
    detail.value = {
      ...workerDetail,
      worker: {
        ...workerDetail.worker,
        activeVersionId: 'version-1',
        trafficSplit: [
          { versionId: 'version-1', percentage: 95 },
          { versionId: 'version-2', percentage: 5 },
        ],
      },
      versions: [
        {
          versionId: 'version-2',
          status: 'ACTIVE',
          isActive: true,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
        {
          versionId: 'version-1',
          status: 'ACTIVE',
          isActive: true,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    }
    const wrapper = mountPage()
    await flush()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Adjust…')!
      .trigger('click')
    await flush()
    const inputs = wrapper.findAll('input[type="number"]')
    expect(Number((inputs[0]!.element as HTMLInputElement).value)).toBe(95)
    // Advance the canary to 20%.
    ;(inputs[0].element as HTMLInputElement).value = '80'
    await inputs[0].trigger('input')
    ;(inputs[1].element as HTMLInputElement).value = '20'
    await inputs[1].trigger('input')
    await flush()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Apply split')!
      .trigger('click')
    await flush()
    const activation = consoleApiMock.mock.calls.find(([path]) =>
      String(path).includes('/activate')
    )
    expect((activation![1] as { body: unknown }).body).toEqual({
      strategy: 'percentage',
      versions: [
        { versionId: 'version-1', percentage: 80 },
        { versionId: 'version-2', percentage: 20 },
      ],
    })

    // Ending the split is plain activation of the primary member, behind
    // the same confirmation dialog as every activation — no body, the
    // plane clears the weighted set atomically.
    consoleApiMock.mockClear()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'End split')!
      .trigger('click')
    await flush()
    // The dialog opens but nothing is posted yet.
    expect(
      consoleApiMock.mock.calls.filter(([path]) => String(path).includes('/activate'))
    ).toHaveLength(0)
    await wrapper
      .get('[role="alertdialog"]')
      .findAll('button')
      .find((button) => button.text() === 'Activate')!
      .trigger('click')
    await flush()
    const rollback = consoleApiMock.mock.calls.find(([path]) => String(path).includes('/activate'))
    expect(rollback).toBeTruthy()
    expect(rollback![0]).toContain('version-1')
    expect((rollback![1] as { body?: unknown }).body).toBeUndefined()
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})
