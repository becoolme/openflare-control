import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref, shallowRef, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ContainerMigrationPanel from '~/components/ContainerMigration.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiDialog from '~/components/ui/Dialog.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiSelect from '~/components/ui/Select.vue'
import {
  CONTAINER_MIGRATION_FORWARD_STATES,
  CONTAINER_MIGRATION_STATES,
  canRollbackContainerMigration,
  containerMigrationTimeline,
  cutoverEndpointChanges,
  migrationConflictRows,
  migrationEndpointAckRequired,
  migrationEndpointText,
  migrationPlanningAckRequired,
  migrationPlanningEndpoints,
  plannedMigrationEndpoints,
  publicTcpCapabilityAddress,
} from '~/utils/containerMigration'
import type { ContainerMigration, ContainerMigrationStep } from '~/types/generated/plane-openapi.v1'
import type { StandaloneContainer } from '~/utils/standaloneContainers'

const PATH = '/api/v1/cells/cell-1/teams/team-1/containers/pg'
const MIGRATION_ID = 'mig_0123456789abcdef01234567'
const DIGEST = 'a'.repeat(64)

function migrationFixture(over: Partial<ContainerMigration> = {}): ContainerMigration {
  return {
    migrationId: MIGRATION_ID,
    containerId: 'ctr_1',
    containerName: 'pg',
    teamId: 'team-1',
    environmentId: 'env_1',
    sourceCellId: 'cell-1',
    targetCellId: 'cell-2',
    state: 'awaiting-cutover',
    deploymentId: 'dep_1',
    imageDigest: DIGEST,
    specSha256: DIGEST,
    envSnapshotId: 'envsnap_1',
    sourceCommit: null,
    callerKey: 'caller-1',
    publicTcpPlan: {
      ports: [{ portName: 'db', sourceHostPort: 40001, allowCidrs: ['203.0.113.0/24'] }],
      sourceAddress: '192.0.2.10',
      targetAddress: '192.0.2.20',
    },
    endpointDiffDigest: DIGEST,
    confirmationDigest: null,
    cutoverMode: 'manual',
    sourceRetentionHours: 24,
    sourceRetainUntil: null,
    sourceCleanupState: 'pending',
    errorCode: null,
    errorMessage: null,
    conflict: null,
    retryCount: 0,
    rollbackOriginState: null,
    actorKind: 'admin',
    actorId: 'admin',
    createdAt: '2026-12-10T00:00:00Z',
    updatedAt: '2026-12-10T00:00:10Z',
    terminalAt: null,
    ...over,
  }
}

function stepFixture(over: Partial<ContainerMigrationStep> = {}): ContainerMigrationStep {
  return {
    stepKey: 'verifying',
    attempt: 1,
    status: 'DONE',
    idempotencyKey: 'key-1',
    cellOpId: null,
    publicationCellId: 'cell-2',
    publicationRevision: 8,
    output: { readyReplicas: 1 },
    error: null,
    createdAt: '2026-12-10T00:00:01Z',
    startedAt: '2026-12-10T00:00:01Z',
    finishedAt: '2026-12-10T00:00:05Z',
    ...over,
  }
}

const container = {
  containerId: 'ctr_1',
  name: 'pg',
  teamId: 'team-1',
  image: 'postgres:18',
  ports: [],
  instance: { vcpuMicros: 250_000, memoryMib: 1024, diskMb: 4000 },
  replicas: 1,
  restartPolicy: 'always',
  status: 'ACTIVE',
  publicPorts: [
    {
      portName: 'db',
      hostPort: 40001,
      address: '192.0.2.10',
      allowCidrs: ['203.0.113.0/24'],
      openToInternet: false,
      status: 'ACTIVE',
    },
  ],
} as StandaloneContainer

const api = vi.fn()
const routerReplace = vi.fn()
let routeQuery: Record<string, unknown>
let currentMigration: ContainerMigration
let currentSteps: ContainerMigrationStep[]
let activeCellId: ReturnType<typeof ref<string>>
let actionError: ReturnType<typeof ref<string | null>>
let actionErrorDetail: ReturnType<
  typeof ref<{ message: string; code?: string; status?: number; errorId?: string } | null>
>
let actionPending: ReturnType<typeof ref<boolean>>
let pollTick: (() => void | Promise<unknown>) | null
let pollingActive: ReturnType<typeof ref<boolean>> | null

function actionMock() {
  return {
    pending: actionPending,
    error: actionError,
    errorDetail: actionErrorDetail,
    async run<T>(fn: () => Promise<T>): Promise<T | undefined> {
      if (actionPending.value) return undefined
      actionPending.value = true
      actionError.value = null
      actionErrorDetail.value = null
      try {
        return await fn()
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        actionError.value = message
        const detail = e as { code?: unknown; status?: unknown; errorId?: unknown }
        actionErrorDetail.value = {
          message,
          ...(typeof detail.code === 'string' ? { code: detail.code } : {}),
          ...(typeof detail.status === 'number' ? { status: detail.status } : {}),
          ...(typeof detail.errorId === 'string' ? { errorId: detail.errorId } : {}),
        }
        return undefined
      } finally {
        actionPending.value = false
      }
    },
  }
}

beforeEach(() => {
  window.sessionStorage.clear()
  api.mockReset()
  routerReplace.mockReset()
  routerReplace.mockResolvedValue(undefined)
  routeQuery = { migration: MIGRATION_ID }
  currentMigration = migrationFixture()
  currentSteps = [stepFixture()]
  activeCellId = ref('cell-1')
  actionError = ref(null)
  actionErrorDetail = ref(null)
  actionPending = ref(false)
  pollTick = null
  pollingActive = null
  api.mockImplementation((path: string, options: Record<string, unknown> = {}) => {
    if (!options.method && path === `${PATH}/migrations/${MIGRATION_ID}`) {
      return Promise.resolve({ migration: currentMigration, steps: currentSteps })
    }
    return Promise.reject(new Error(`unexpected ${options.method ?? 'GET'} ${path}`))
  })
  for (const [name, value] of Object.entries({
    computed,
    ref,
    shallowRef,
    watch,
    useRoute: () => ({ query: routeQuery }),
    useRouter: () => ({ replace: routerReplace }),
    useAction: actionMock,
    useCellSelection: () => ({
      cells: ref([
        {
          cellId: 'cell-1',
          clusterId: 'cell-1',
          revision: 1,
          status: 'ACTIVE',
          capabilities: {
            standaloneContainersPublicTcp: { address: '192.0.2.10', portRange: [40000, 49999] },
          },
        },
        {
          cellId: 'cell-2',
          clusterId: 'cell-2',
          revision: 1,
          status: 'ACTIVE',
          capabilities: {
            standaloneContainersPublicTcp: { address: '192.0.2.20', portRange: [40000, 49999] },
          },
        },
        { cellId: 'cell-3', clusterId: 'cell-3', revision: 1, status: 'DRAINING' },
        { cellId: 'cell-5', clusterId: 'cell-5', revision: 1, status: 'LOST' },
        {
          cellId: 'cell-4',
          clusterId: 'cell-4',
          revision: 1,
          status: 'ACTIVE',
          capabilities: {
            standaloneContainersPublicTcp: { address: '192.0.2.30', portRange: [40000, 49999] },
          },
        },
      ]),
      cellId: activeCellId,
    }),
    useVisiblePolling: (
      tick: () => void | Promise<unknown>,
      _intervalMs: number,
      active: ReturnType<typeof ref<boolean>>
    ) => {
      pollTick = tick
      pollingActive = active
    },
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => vi.unstubAllGlobals())

function mountPanel() {
  return mount(ContainerMigrationPanel, {
    props: { apiPath: PATH, cell: 'cell-1', container },
    global: {
      components: { UiBadge, UiBanner, UiButton, UiDialog, UiIcon, UiSelect },
      stubs: { teleport: true },
    },
  })
}

describe('container migration presentation helpers', () => {
  it('covers every migration state in the public state machine', () => {
    expect(CONTAINER_MIGRATION_STATES).toEqual([
      'planned',
      'quiescing',
      'moving-data',
      'deploying',
      'verifying',
      'awaiting-cutover',
      'cutover',
      'done',
      'rolling-back',
      'rolled-back',
    ])
    for (const state of CONTAINER_MIGRATION_STATES) {
      const timeline = containerMigrationTimeline(
        state,
        state === 'rolling-back' || state === 'rolled-back' ? 'moving-data' : null
      )
      expect(timeline.some((entry) => entry.status === 'current' || entry.status === 'done')).toBe(
        true
      )
    }
    expect(CONTAINER_MIGRATION_FORWARD_STATES).not.toContain('rolling-back')
  })

  it('marks rollback as available only before cutover', () => {
    for (const state of [
      'planned',
      'quiescing',
      'moving-data',
      'deploying',
      'verifying',
      'awaiting-cutover',
    ] as const)
      expect(canRollbackContainerMigration(state)).toBe(true)
    for (const state of ['cutover', 'done', 'rolling-back', 'rolled-back'] as const)
      expect(canRollbackContainerMigration(state)).toBe(false)
  })

  it('reads the planned endpoint handoff and acknowledgement rule', () => {
    const plan = {
      ports: [{ portName: 'db', sourceHostPort: 40001, allowCidrs: ['203.0.113.0/24'] }],
      sourceAddress: '192.0.2.10',
      targetAddress: '192.0.2.20',
    }
    expect(plannedMigrationEndpoints(plan)).toEqual([
      {
        portName: 'db',
        sourceHostPort: 40001,
        targetHostPort: null,
        sourceAddress: '192.0.2.10',
        targetAddress: '192.0.2.20',
        allowCidrs: ['203.0.113.0/24'],
        changed: true,
        targetPortPending: true,
      },
    ])
    expect(migrationEndpointAckRequired(plan)).toBe(true)
    expect(migrationEndpointAckRequired({ ...plan, targetAddress: plan.sourceAddress })).toBe(false)
    expect(migrationEndpointAckRequired({ ...plan, ports: [] })).toBe(false)
  })

  it('previews the pre-creation endpoint change from cell capabilities', () => {
    const capabilities = (address: string) => ({
      standaloneContainersPublicTcp: { address, portRange: [40000, 49999] },
    })
    expect(publicTcpCapabilityAddress(capabilities('192.0.2.10'))).toBe('192.0.2.10')
    expect(publicTcpCapabilityAddress({ standaloneContainersPublicTcp: true })).toBeNull()
    expect(
      publicTcpCapabilityAddress({
        standaloneContainersPublicTcp: { address: '192.0.2.10', portRange: [49999, 40000] },
      })
    ).toBeNull()
    const rows = migrationPlanningEndpoints(
      [{ portName: 'db', hostPort: 40001, allowCidrs: ['203.0.113.0/24'] }],
      capabilities('192.0.2.10'),
      capabilities('192.0.2.20')
    )
    expect(rows).toEqual([
      {
        portName: 'db',
        sourceHostPort: 40001,
        targetHostPort: null,
        sourceAddress: '192.0.2.10',
        targetAddress: '192.0.2.20',
        allowCidrs: ['203.0.113.0/24'],
        changed: true,
        targetPortPending: true,
      },
    ])
    expect(migrationPlanningAckRequired(rows)).toBe(true)
    expect(migrationEndpointText('2001:db8::10', 40001)).toBe('[2001:db8::10]:40001')
    expect(
      migrationPlanningAckRequired(
        migrationPlanningEndpoints(
          [{ portName: 'db', hostPort: 40001, allowCidrs: [] }],
          capabilities('192.0.2.10'),
          capabilities('192.0.2.10')
        )
      )
    ).toBe(false)
  })

  it('formats conflict evidence without dropping nested structure', () => {
    expect(
      migrationConflictRows({ volumeName: 'data', nested: { preExisted: true }, phase: 'prepare' })
    ).toEqual([
      { key: 'nested', value: '{"preExisted":true}' },
      { key: 'phase', value: 'prepare' },
      { key: 'volumeName', value: 'data' },
    ])
  })

  it('reads only the newest cutover endpoint-change evidence', () => {
    const changes = cutoverEndpointChanges([
      stepFixture({ stepKey: 'cutover', attempt: 1, output: { endpointChanges: [] } }),
      stepFixture({
        stepKey: 'cutover',
        attempt: 2,
        output: {
          endpointChanges: [
            {
              portName: 'db',
              sourceHostPort: 40001,
              targetHostPort: 40009,
              sourceAddress: '192.0.2.10',
              targetAddress: '192.0.2.20',
            },
          ],
        },
      }),
    ])
    expect(changes).toEqual([
      {
        portName: 'db',
        sourceHostPort: 40001,
        targetHostPort: 40009,
        sourceAddress: '192.0.2.10',
        targetAddress: '192.0.2.20',
      },
    ])
    expect(
      cutoverEndpointChanges(
        [
          stepFixture({
            stepKey: 'cutover',
            attempt: 1,
            output: {
              endpointChanges: [{ portName: 'db', sourceHostPort: 40001, targetHostPort: 40009 }],
            },
          }),
        ],
        { sourceAddress: '192.0.2.10', targetAddress: '192.0.2.10' }
      )
    ).toEqual([
      {
        portName: 'db',
        sourceHostPort: 40001,
        targetHostPort: 40009,
        sourceAddress: '192.0.2.10',
        targetAddress: '192.0.2.10',
      },
    ])
  })
})

describe('container migration console flow', () => {
  it.each(CONTAINER_MIGRATION_STATES)('renders and monitors the %s state', async (state) => {
    currentMigration = migrationFixture({
      state,
      rollbackOriginState: state === 'rolling-back' || state === 'rolled-back' ? 'verifying' : null,
      terminalAt: state === 'done' || state === 'rolled-back' ? '2026-12-10T01:00:00Z' : null,
    })
    const w = mountPanel()
    await flushPromises()
    expect(w.get('[data-migration-monitor]').attributes('data-migration-state')).toBe(state)
    expect(w.get('[data-migration-id]').text()).toBe(MIGRATION_ID)
    expect(w.find('[data-migration-timeline]').exists()).toBe(true)
    expect(w.find('[data-open-rollback]').exists()).toBe(canRollbackContainerMigration(state))
    expect(w.find('[data-open-cutover]').exists()).toBe(state === 'awaiting-cutover')
    w.unmount()
  })

  it('shows the conflict code, message and operator-actionable details', async () => {
    currentMigration = migrationFixture({
      state: 'moving-data',
      errorCode: 'MIGRATION_TARGET_VOLUME_CONFLICT',
      errorMessage: 'the target volume data is non-empty or its state is unknown',
      conflict: {
        volumeName: 'data',
        volumeId: 'vol_1',
        phase: 'prepare',
        reason: 'E_VOLUME_RESTORE_CONFLICT',
      },
    })
    const w = mountPanel()
    await flushPromises()
    const conflict = w.get('[data-migration-conflict]')
    expect(conflict.text()).toContain('MIGRATION_TARGET_VOLUME_CONFLICT')
    expect(conflict.text()).toContain('non-empty or its state is unknown')
    expect(conflict.text()).toContain('volumeName')
    expect(conflict.text()).toContain('data')
    expect(conflict.text()).toContain('E_VOLUME_RESTORE_CONFLICT')
    expect(conflict.text()).toContain('Rollback remains available')
  })

  it('shows cell-operation identity and non-retryable step failure evidence', async () => {
    currentSteps = [
      stepFixture({
        status: 'FAILED',
        cellOpId: 'op_restore_1',
        error: {
          code: 'MIGRATION_RESTORE_APPLY_INCONCLUSIVE',
          message: 'apply is inconclusive',
          retryable: false,
          details: { volumeName: 'data', restoreId: 'rst_1', phase: 'apply' },
        },
      }),
    ]
    const w = mountPanel()
    await flushPromises()
    const row = w.get('[data-migration-steps]')
    expect(row.text()).toContain('cell operation op_restore_1')
    expect(row.text()).toContain('MIGRATION_RESTORE_APPLY_INCONCLUSIVE: apply is inconclusive')
    expect(row.text()).toContain('(non-retryable)')
    expect(row.text()).toContain('error details')
    expect(row.text()).toContain('"volumeName":"data"')
    expect(row.text()).toContain('"restoreId":"rst_1"')
  })

  it('follows the migration onto the target cell when cutover moves the container', async () => {
    currentMigration = migrationFixture({ state: 'cutover' })
    let sourceGone = false
    const missing = Object.assign(new Error('migration container not found'), { status: 404 })
    const targetPath = '/api/v1/cells/cell-2/teams/team-1/containers/pg'
    api.mockImplementation((path: string, options: Record<string, unknown> = {}) => {
      if (!options.method && path === `${PATH}/migrations/${MIGRATION_ID}`) {
        return sourceGone
          ? Promise.reject(missing)
          : Promise.resolve({ migration: currentMigration, steps: currentSteps })
      }
      if (!options.method && path === `${targetPath}/migrations/${MIGRATION_ID}`) {
        return Promise.resolve({ migration: currentMigration, steps: currentSteps })
      }
      return Promise.reject(new Error(`unexpected ${options.method ?? 'GET'} ${path}`))
    })
    const w = mountPanel()
    await flushPromises()
    expect(w.get('[data-migration-monitor]').attributes('data-migration-state')).toBe('cutover')

    sourceGone = true
    currentMigration = {
      ...currentMigration,
      state: 'done',
      terminalAt: '2026-12-10T01:00:00Z',
    }
    await pollTick?.()
    await flushPromises()

    expect(
      api.mock.calls.some(([path]) => path === `${targetPath}/migrations/${MIGRATION_ID}`)
    ).toBe(true)
    expect(w.get('[data-migration-monitor]').attributes('data-migration-state')).toBe('done')
    expect(w.find('[data-migration-read-error]').exists()).toBe(false)
    expect(w.find('[data-switch-target]').exists()).toBe(true)
  })

  it('keeps monitoring enabled after a transient first read failure', async () => {
    let reads = 0
    api.mockImplementation((path: string, options: Record<string, unknown> = {}) => {
      if (!options.method && path === `${PATH}/migrations/${MIGRATION_ID}`) {
        reads += 1
        if (reads === 1)
          return Promise.reject(
            Object.assign(new Error('plane temporarily unavailable'), { status: 503 })
          )
        return Promise.resolve({ migration: currentMigration, steps: currentSteps })
      }
      return Promise.reject(new Error(`unexpected ${options.method ?? 'GET'} ${path}`))
    })
    const w = mountPanel()
    await flushPromises()
    expect(w.get('[data-migration-read-error]').text()).toContain('plane temporarily unavailable')
    expect(pollingActive?.value).toBe(true)

    await pollTick?.()
    await flushPromises()
    expect(w.find('[data-migration-read-error]').exists()).toBe(false)
    expect(w.get('[data-migration-monitor]').exists()).toBe(true)
    expect(pollingActive?.value).toBe(true)
  })

  it('plans with an idempotency key, follows the returned migration and omits manual acknowledgement', async () => {
    routeQuery = {}
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        for (let index = 0; index < bytes.length; index++) bytes[index] = index
        return bytes
      },
    })
    api.mockImplementation((path: string, options: Record<string, unknown> = {}) => {
      if (options.method === 'POST' && path === `${PATH}/migrations`) {
        return Promise.resolve({
          migration: migrationFixture({ state: 'planned' }),
          resumed: false,
        })
      }
      if (!options.method && path === `${PATH}/migrations/${MIGRATION_ID}`) {
        return Promise.resolve({ migration: migrationFixture({ state: 'planned' }), steps: [] })
      }
      return Promise.reject(new Error(`unexpected ${options.method ?? 'GET'} ${path}`))
    })
    const w = mountPanel()
    await flushPromises()
    const target = w.get('select[data-target-cell]')
    expect(target.element).toBeInstanceOf(HTMLSelectElement)
    expect((target.element as HTMLSelectElement).value).toBe('')
    expect(
      Array.from((target.element as HTMLSelectElement).options)
        .map((option) => option.value)
        .filter((value) => value.length > 0)
    ).toEqual(['cell-2', 'cell-4'])
    expect(w.get('[data-plan-submit]').attributes('disabled')).toBeDefined()
    await target.setValue('cell-2')
    expect(w.get('[data-plan-submit]').attributes('disabled')).toBeUndefined()
    expect(w.get('[data-plan-endpoint-preview]').text()).toContain('192.0.2.10:40001')
    expect(w.get('[data-plan-endpoint-preview]').text()).toContain('192.0.2.20')
    expect(w.get('[data-plan-endpoint-preview]').text()).toContain('port assigned at cutover')
    await w.get('[data-plan-form]').trigger('submit')
    await flushPromises()
    const post = api.mock.calls.find(
      ([path, options]) => path === `${PATH}/migrations` && options?.method === 'POST'
    )
    expect(post).toBeTruthy()
    const body = post![1].body as Record<string, unknown>
    expect(body).toMatchObject({
      targetCellId: 'cell-2',
      cutoverMode: 'manual',
      sourceRetentionHours: 24,
    })
    expect(body.callerKey).toBe('console-00010203-0405-4607-8809-0a0b0c0d0e0f')
    expect(body).not.toHaveProperty('acknowledgeEndpointChange')
    expect(routerReplace).toHaveBeenCalledWith({ query: { migration: MIGRATION_ID } })
    expect(w.get('[data-migration-monitor]').attributes('data-migration-state')).toBe('planned')
  })

  it('reuses the caller key when an unchanged draft is retried after a transport failure', async () => {
    routeQuery = {}
    let posts = 0
    api.mockImplementation((path: string, options: Record<string, unknown> = {}) => {
      if (options.method === 'POST' && path === `${PATH}/migrations`) {
        posts += 1
        if (posts === 1) return Promise.reject(new Error('network disconnected'))
        return Promise.resolve({
          migration: migrationFixture({ state: 'planned' }),
          resumed: true,
        })
      }
      if (!options.method && path === `${PATH}/migrations/${MIGRATION_ID}`) {
        return Promise.resolve({ migration: migrationFixture({ state: 'planned' }), steps: [] })
      }
      return Promise.reject(new Error(`unexpected ${options.method ?? 'GET'} ${path}`))
    })
    const w = mountPanel()
    await flushPromises()
    await w.get('select[data-target-cell]').setValue('cell-2')
    await w.get('[data-plan-form]').trigger('submit')
    await flushPromises()
    expect(w.get('[data-plan-error]').text()).toContain('network disconnected')
    await w.get('[data-plan-form]').trigger('submit')
    await flushPromises()
    const keys = api.mock.calls
      .filter(([path, options]) => path === `${PATH}/migrations` && options?.method === 'POST')
      .map(([, options]) => (options.body as Record<string, unknown>).callerKey)
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBe(keys[1])
    expect(String(keys[0])).toMatch(/^console-/)
  })

  it('sends the endpoint-change acknowledgement for automatic cutover creation', async () => {
    routeQuery = {}
    api.mockImplementation((path: string, options: Record<string, unknown> = {}) => {
      if (options.method === 'POST' && path === `${PATH}/migrations`) {
        return Promise.resolve({
          migration: migrationFixture({ state: 'planned', cutoverMode: 'automatic' }),
          resumed: false,
        })
      }
      if (!options.method && path === `${PATH}/migrations/${MIGRATION_ID}`) {
        return Promise.resolve({
          migration: migrationFixture({ state: 'planned', cutoverMode: 'automatic' }),
          steps: [],
        })
      }
      return Promise.reject(new Error(`unexpected ${options.method ?? 'GET'} ${path}`))
    })
    const w = mountPanel()
    await flushPromises()
    await w.get('select[data-target-cell]').setValue('cell-2')
    await w.get('select[data-cutover-mode]').setValue('automatic')
    expect(w.get('[data-planning-endpoint-change]').text()).toContain('edge address changes')
    expect(w.get('[data-plan-submit]').attributes('disabled')).toBeDefined()
    await w.get('[data-automatic-ack]').setValue(true)
    expect(w.get('[data-plan-submit]').attributes('disabled')).toBeUndefined()
    await w.get('[data-plan-form]').trigger('submit')
    await flushPromises()
    const post = api.mock.calls.find(
      ([path, options]) => path === `${PATH}/migrations` && options?.method === 'POST'
    )
    expect(post?.[1].body).toMatchObject({
      targetCellId: 'cell-2',
      cutoverMode: 'automatic',
      acknowledgeEndpointChange: true,
    })
  })

  it('requires a fresh automatic acknowledgement when the target endpoint diff changes', async () => {
    routeQuery = {}
    const w = mountPanel()
    await flushPromises()
    await w.get('select[data-target-cell]').setValue('cell-2')
    await w.get('select[data-cutover-mode]').setValue('automatic')
    await w.get('[data-automatic-ack]').setValue(true)
    expect(w.get('[data-plan-submit]').attributes('disabled')).toBeUndefined()

    await w.get('select[data-target-cell]').setValue('cell-4')
    await flushPromises()
    expect((w.get('[data-automatic-ack]').element as HTMLInputElement).checked).toBe(false)
    expect(w.get('[data-plan-submit]').attributes('disabled')).toBeDefined()
    expect(w.get('[data-plan-endpoint-preview]').text()).toContain('192.0.2.30')
    expect(api.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false)
  })

  it('surfaces the exact plane refusal when planning is unavailable', async () => {
    routeQuery = {}
    api.mockImplementation((path: string, options: Record<string, unknown> = {}) => {
      if (options.method === 'POST' && path === `${PATH}/migrations`) {
        return Promise.reject(
          Object.assign(
            new Error(
              'Cross-cell container migration creation is unavailable: no migration was created'
            ),
            { status: 501, code: 'OF_CONTAINER_MIGRATION_UNAVAILABLE' }
          )
        )
      }
      return Promise.reject(new Error(`unexpected ${options.method ?? 'GET'} ${path}`))
    })
    const w = mountPanel()
    await flushPromises()
    await w.get('select[data-target-cell]').setValue('cell-2')
    await w.get('[data-plan-form]').trigger('submit')
    await flushPromises()
    expect(w.get('[data-plan-error]').text()).toContain('OF_CONTAINER_MIGRATION_UNAVAILABLE')
    expect(w.get('[data-plan-error]').text()).toContain('migration creation is unavailable')
    expect(w.find('[data-migration-monitor]').exists()).toBe(false)
  })

  it('opens a migration id explicitly when no container-scoped list exists', async () => {
    routeQuery = {}
    const w = mountPanel()
    await flushPromises()
    await w.get('input[aria-label="Migration id"]').setValue(MIGRATION_ID)
    await w.get('[data-migration-lookup]').trigger('submit')
    await flushPromises()
    expect(api.mock.calls.some(([path]) => path === `${PATH}/migrations/${MIGRATION_ID}`)).toBe(
      true
    )
    expect(w.get('[data-migration-monitor]').exists()).toBe(true)
  })

  it('binds manual cutover confirmation to the digest and requires endpoint acknowledgement', async () => {
    currentMigration = migrationFixture({ state: 'awaiting-cutover' })
    api.mockImplementation((path: string, options: Record<string, unknown> = {}) => {
      if (!options.method && path === `${PATH}/migrations/${MIGRATION_ID}`) {
        return Promise.resolve({ migration: currentMigration, steps: currentSteps })
      }
      if (options.method === 'POST' && path.endsWith('/confirm-cutover')) {
        currentMigration = { ...currentMigration, state: 'cutover' }
        return Promise.resolve({ migration: currentMigration })
      }
      return Promise.reject(new Error(`unexpected ${options.method ?? 'GET'} ${path}`))
    })
    const w = mountPanel()
    await flushPromises()
    await w.get('[data-open-cutover]').trigger('click')
    await flushPromises()
    expect(w.get('[data-cutover-endpoint-review]').text()).toContain('192.0.2.10:40001')
    expect(w.get('[data-cutover-endpoint-review]').text()).toContain('192.0.2.20')
    expect(w.get('[data-cutover-submit]').attributes('disabled')).toBeDefined()
    await w.get('[data-cutover-ack]').setValue(true)
    expect(w.get('[data-cutover-submit]').attributes('disabled')).toBeUndefined()
    await w.get('[data-cutover-form]').trigger('submit')
    await flushPromises()
    const post = api.mock.calls.find(([, options]) => options?.method === 'POST')
    expect(post?.[0]).toBe(`${PATH}/migrations/${MIGRATION_ID}/confirm-cutover`)
    expect(post?.[1].body).toEqual({ endpointDiffDigest: DIGEST, acknowledgeEndpointChange: true })
  })

  it('blocks backdrop, Escape and Cancel while cutover is in flight, then keeps the error and acknowledgement on failure', async () => {
    currentMigration = migrationFixture({ state: 'awaiting-cutover' })
    let rejectCutover: (error: Error) => void = () => {}
    const cutoverResult = new Promise<never>((_, reject) => {
      rejectCutover = reject
    })
    api.mockImplementation((path: string, options: Record<string, unknown> = {}) => {
      if (!options.method && path === `${PATH}/migrations/${MIGRATION_ID}`) {
        return Promise.resolve({ migration: currentMigration, steps: currentSteps })
      }
      if (options.method === 'POST' && path.endsWith('/confirm-cutover')) {
        return cutoverResult
      }
      return Promise.reject(new Error(`unexpected ${options.method ?? 'GET'} ${path}`))
    })
    const w = mountPanel()
    await flushPromises()
    await w.get('[data-open-cutover]').trigger('click')
    await flushPromises()
    await w.get('[data-cutover-ack]').setValue(true)
    const submitting = w.get('[data-cutover-form]').trigger('submit')
    await flushPromises()
    // The request is still in flight: none of the dismissal paths may close
    // the point-of-no-return dialog out from under it.
    expect(w.find('[data-cutover-form]').exists()).toBe(true)
    const cancel = w.findAll('button').find((b) => b.text() === 'Cancel')!
    expect(cancel.attributes('disabled')).toBeDefined()
    await cancel.trigger('click')
    await flushPromises()
    expect(w.find('[data-cutover-form]').exists()).toBe(true)
    await w.get('.dlg-backdrop').trigger('click')
    await flushPromises()
    expect(w.find('[data-cutover-form]').exists()).toBe(true)
    await w.get('.dlg').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(w.find('[data-cutover-form]').exists()).toBe(true)

    rejectCutover(new Error('cutover refused by plane'))
    await submitting
    await flushPromises()
    // Failure leaves the dialog open with the refusal and the typed
    // acknowledgement preserved, and dismissal works again.
    expect(w.get('[data-cutover-form]').text()).toContain('cutover refused by plane')
    expect((w.get('[data-cutover-ack]').element as HTMLInputElement).checked).toBe(true)
    expect(
      w
        .findAll('button')
        .find((b) => b.text() === 'Cancel')!
        .attributes('disabled')
    ).toBeUndefined()
    await w
      .findAll('button')
      .find((b) => b.text() === 'Cancel')!
      .trigger('click')
    await flushPromises()
    expect(w.find('[data-cutover-form]').exists()).toBe(false)
    w.unmount()
  })

  it('requests rollback with the operator reason before cutover', async () => {
    currentMigration = migrationFixture({ state: 'verifying' })
    api.mockImplementation((path: string, options: Record<string, unknown> = {}) => {
      if (!options.method && path === `${PATH}/migrations/${MIGRATION_ID}`) {
        return Promise.resolve({ migration: currentMigration, steps: currentSteps })
      }
      if (options.method === 'POST' && path.endsWith('/rollback')) {
        currentMigration = {
          ...currentMigration,
          state: 'rolling-back',
          rollbackOriginState: 'verifying',
        }
        return Promise.resolve({ migration: currentMigration })
      }
      return Promise.reject(new Error(`unexpected ${options.method ?? 'GET'} ${path}`))
    })
    const w = mountPanel()
    await flushPromises()
    await w.get('[data-open-rollback]').trigger('click')
    await w.get('input[aria-label="Rollback reason"]').setValue('target cell capacity changed')
    await w.get('[data-rollback-form]').trigger('submit')
    await flushPromises()
    const post = api.mock.calls.find(([, options]) => options?.method === 'POST')
    expect(post?.[0]).toBe(`${PATH}/migrations/${MIGRATION_ID}/rollback`)
    expect(post?.[1].body).toEqual({ reason: 'target cell capacity changed' })
    expect(w.get('[data-migration-monitor]').attributes('data-migration-state')).toBe(
      'rolling-back'
    )
  })

  it('offers the target-cell switch after a completed cutover', async () => {
    currentMigration = migrationFixture({
      state: 'done',
      terminalAt: '2026-12-10T01:00:00Z',
      sourceRetainUntil: '2026-12-11T01:00:00Z',
    })
    const w = mountPanel()
    await flushPromises()
    await w.get('[data-switch-target]').trigger('click')
    expect(activeCellId.value).toBe('cell-2')
  })
})
