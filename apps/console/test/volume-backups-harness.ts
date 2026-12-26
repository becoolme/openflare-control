import { flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, onUnmounted, reactive, ref, shallowRef, watch, type Ref } from 'vue'
import { afterEach, beforeEach, vi } from 'vitest'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiIconButton from '~/components/ui/IconButton.vue'
import I18nText from '~/components/I18nText.vue'
import { useAction } from '~/composables/useAction'
import type { BackupableVolume, VolumeBackup, VolumeBackupPolicy } from '~/utils/volumeBackups'

export const policy: VolumeBackupPolicy = {
  enabled: true,
  intervalHours: 6,
  dailyAtUtc: null,
  stopContainer: true,
  beforeDeploy: false,
  beforeDeployMode: 'always',
  retentionCount: 7,
  retentionDays: 30,
  destinationId: null,
  nextRunAt: null,
  updatedAt: '2026-12-07T10:00:00.000Z',
  updatedBy: null,
}

export const backup = (over: Partial<VolumeBackup> = {}): VolumeBackup => ({
  id: 'vbk_1',
  volumeId: 'vol_pg',
  teamId: 'team-1',
  cellId: 'cell-1',
  containerId: 'ctr_pg',
  volumeName: 'data',
  containerName: 'db',
  kind: 'manual',
  status: 'DONE',
  destinationId: 'dest1',
  objectKey: 'p/volumes/team-1/vol_pg/2026-12-07T10-00-00-000Z-vbk_1.tar.zst.age',
  bytes: 2048,
  sha256: 'a'.repeat(64),
  capturedAt: '2026-12-07T10:00:00.000Z',
  capturedUntil: '2026-12-07T10:01:00.000Z',
  captureConsistency: 'offline',
  recoveryPoint: '2026-12-07T10:00:00.000Z',
  recoveryPointBasis: 'captured',
  recoveryPointUncertain: false,
  stoppedContainer: true,
  error: null,
  errorCode: null,
  createdAt: '2026-12-07T10:00:00.000Z',
  startedAt: null,
  finishedAt: '2026-12-07T10:01:00.000Z',
  deletedAt: null,
  protected: false,
  protectedAt: null,
  protectedBy: null,
  payloadKind: 'volume-tar',
  payloadFacts: {
    description: 'Raw archive of a container volume mount path (tar + zstd + age).',
    needsLiveContainer: false,
    restartAfterWrite: true,
    consistencyMode: 'crash-consistent',
    restore: { strategy: 'volume-swap', validation: 'volume-shape', stage: 'docker-volume' },
  },
  ...over,
})

export const volume = (over: Partial<BackupableVolume> = {}): BackupableVolume => ({
  volumeId: 'vol_pg',
  teamId: 'team-1',
  cellId: 'cell-1',
  containerId: 'ctr_pg',
  containerName: 'db',
  name: 'data',
  sizeGb: 10,
  mountPath: '/var/lib/postgresql/data',
  templateId: 'postgres',
  deleted: false,
  purged: false,
  capability: true,
  defaultStopContainer: true,
  policy: null,
  lastBackup: null,
  lastSuccessAt: null,
  lastSuccessBackup: null,
  active: false,
  ...over,
})

export const api = vi.fn()
export const copy = vi.fn()
export const route = reactive<{ params: Record<string, string>; query: Record<string, string> }>({
  params: {},
  query: {},
})
export const activeCell = ref('cell-1')
export const cellRows = ref<Record<string, unknown>[]>([])
const asyncData = new Map<string, Ref<unknown>>()

export function activeCellRows(status = 'ACTIVE') {
  return [
    { cellId: 'cell-1', clusterId: 'cell-1', status },
    { cellId: 'cell-2', clusterId: 'cell-2', status: 'ACTIVE' },
    { cellId: 'cell-3', clusterId: 'cell-3', status: 'DRAINING' },
  ]
}

export function installVolumeBackupHarness() {
  beforeEach(() => {
    api.mockReset()
    copy.mockReset()
    route.params = {}
    route.query = {}
    activeCell.value = 'cell-1'
    cellRows.value = activeCellRows()
    asyncData.clear()
    for (const [name, value] of Object.entries({
      computed,
      ref,
      shallowRef,
      watch,
      reactive,
      onMounted,
      onUnmounted,
      definePageMeta: () => undefined,
      useAction,
      useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
      useCopy: () => ({ copy }),
      useRoute: () => route,
      useCellSelection: () => ({ activeCell, cells: cellRows }),
      useStandaloneContainer: () => ({
        apiPath: ref('/api/v1/cells/cell-1/teams/team-1/containers/db'),
        detail: computed(() => ({ container: { activeDeploymentId: 'cd_dep1' } })),
      }),
      useLazyAsyncData: (key: string, fn: () => Promise<unknown>) => {
        const data = shallowRef<unknown>(null)
        const pending = ref(false)
        const error = ref<Error | null>(null)
        const refresh = async () => {
          pending.value = true
          error.value = null
          try {
            data.value = await fn()
          } catch (e) {
            error.value = e as Error
          } finally {
            pending.value = false
          }
        }
        void refresh()
        asyncData.set(key, data)
        return { data, pending, error, refresh }
      },
      consoleApi: api,
    }))
      vi.stubGlobal(name, value)
  })
  afterEach(() => vi.unstubAllGlobals())
}

export const mountIt = (c: Parameters<typeof mount>[0]) =>
  mount(c, {
    global: {
      components: {
        UiBanner,
        UiButton,
        UiErrorState,
        UiErrorInline,
        UiIcon,
        UiIconButton,
        I18nText,
      },
      stubs: { teleport: true },
    },
  })

export const listing = (
  volumes: BackupableVolume[],
  readiness = { encryption: true, destinations: [{ id: 'dest1', name: 'r2' }] }
) => ({
  volumes,
  readiness,
})

export { flushPromises }
