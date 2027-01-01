import { flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, onUnmounted, reactive, ref, shallowRef, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import I18nText from '~/components/I18nText.vue'
import BackupSystemSettings from '~/components/BackupSystemSettings.vue'
import VolumeBackups from '~/components/VolumeBackups.vue'
import VolumesPage from '~/pages/apps/[name]/volumes.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiIconButton from '~/components/ui/IconButton.vue'
import UiSkeleton from '~/components/ui/Skeleton.vue'
import UiDialog from '~/components/ui/Dialog.vue'
import { useAction } from '~/composables/useAction'
import { translate, useI18n } from '~/composables/useI18n'
import {
  policyFormFrom,
  policyPayload,
  policySummary,
  settingsPayload,
  unavailableReason,
  volumeBackupKindLabel,
  volumeBackupStatusLabel,
  volumeRestoreStatusLabel,
  type BackupableVolume,
  type VolumeBackup,
  type VolumeBackupPolicy,
} from '~/utils/volumeBackups'

const policy: VolumeBackupPolicy = {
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

const volume = (over: Partial<BackupableVolume> = {}): BackupableVolume => ({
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

const backup = (over: Partial<VolumeBackup> = {}): VolumeBackup => ({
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
  objectKey: 'p/volumes/team-1/vol_pg/backup.tar.zst.age',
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

const listing = (
  volumes: BackupableVolume[],
  readiness = { encryption: true, destinations: [{ id: 'dest1', name: 'r2' }] }
) => ({ volumes, readiness })

const api = vi.fn()

beforeEach(() => {
  api.mockReset()
  for (const [name, value] of Object.entries({
    computed,
    ref,
    shallowRef,
    watch,
    reactive,
    onMounted,
    onUnmounted,
    useAction,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
    useCopy: () => ({ copy: vi.fn() }),
    definePageMeta: () => undefined,
    useRoute: () => ({ params: {}, query: {} }),
    useCellSelection: () => ({
      activeCell: ref('cell-1'),
      cells: ref([
        { cellId: 'cell-1', clusterId: 'cell-1', status: 'ACTIVE' },
        { cellId: 'cell-2', clusterId: 'cell-2', status: 'ACTIVE' },
      ]),
    }),
    useStandaloneContainer: () => ({
      apiPath: ref('/api/v1/cells/cell-1/teams/team-1/containers/db'),
      detail: computed(() => ({ container: { activeDeploymentId: 'cd_dep1' } })),
    }),
    useLazyAsyncData: (_key: string, fn: () => Promise<unknown>) => {
      const data = shallowRef<unknown>(null)
      const refresh = async () => {
        data.value = await fn()
      }
      void refresh()
      return { data, pending: ref(false), error: ref(null), refresh }
    },
    consoleApi: api,
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => {
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
})

const mountIt = (c: Parameters<typeof mount>[0]) =>
  mount(c, {
    global: {
      components: { UiBanner, UiButton, UiIcon, UiIconButton, I18nText, UiSkeleton, UiDialog },
      stubs: { teleport: true },
    },
  })

describe('volume backups localization', () => {
  it('localizes policy summaries, unavailable reasons and validation errors', () => {
    const zh = (key: string, params?: Record<string, string | number>) =>
      translate('zh-CN', key, params)
    expect(policySummary(null, zh)).toBe(translate('zh-CN', 'volumeBackups.policy.none'))
    expect(policySummary(policy, zh)).toBe(
      translate('zh-CN', 'volumeBackups.policy.summaryStops', {
        cadence: translate('zh-CN', 'volumeBackups.policy.interval', { hours: 6 }),
        keep: translate('zh-CN', 'volumeBackups.policy.keepDays', { count: 7, days: 30 }),
        stops: translate('zh-CN', 'volumeBackups.policy.stopsContainer'),
      })
    )
    expect(policySummary(null, zh)).not.toBe('No policy')
    const ok = { encryption: true, destinations: [{ id: 'd', name: 'r2' }] }
    expect(unavailableReason(volume({ deleted: true }), ok, zh)).toBe(
      translate('zh-CN', 'volumeBackups.unavailable.deleted')
    )
    const bad = policyPayload(
      { ...policyFormFrom([volume()]), intervalHours: 0, retentionCount: 0, retentionDays: -1 },
      [],
      zh
    )
    expect(bad.errors[0]).toBe(translate('zh-CN', 'volumeBackups.error.selectVolume'))
    expect(bad.fieldErrors.intervalHours).toBe(
      translate('zh-CN', 'volumeBackups.error.intervalHours')
    )
    expect(bad.fieldErrors.retentionCount).not.toBe('Keep count must be 1–1000.')

    const settings = settingsPayload(
      { scheduleHours: 721, retentionCount: 0, retentionDays: 3651 },
      zh
    )
    expect(settings.fieldErrors).toEqual({
      scheduleHours: translate('zh-CN', 'backupSettings.error.scheduleHours'),
      retentionCount: translate('zh-CN', 'backupSettings.error.retentionCount'),
      retentionDays: translate('zh-CN', 'backupSettings.error.retentionDays'),
    })
    expect(volumeBackupStatusLabel('UPLOADING', zh)).toBe(
      translate('zh-CN', 'volumeBackups.status.UPLOADING')
    )
    expect(volumeBackupStatusLabel('FUTURE_STATE', zh)).toBe('future_state')
    expect(volumeBackupKindLabel('pre-deploy', zh)).toBe(
      translate('zh-CN', 'volumeBackups.kind.preDeploy')
    )
    expect(volumeBackupKindLabel('future-kind', zh)).toBe('future-kind')
    expect(volumeRestoreStatusLabel('APPLY_PENDING', zh)).toBe(
      translate('zh-CN', 'volumeRestore.status.APPLY_PENDING')
    )
    expect(volumeRestoreStatusLabel('FUTURE_STATE', zh)).toBe('future state')
  })

  it('renders the volumes table, banners and policy dialog in the active locale', async () => {
    useI18n().setLocale('zh-CN')
    api.mockResolvedValue(
      listing([volume({ policy, usedBytes: 2048, usedBytesAt: '2026-12-07T10:00:00.000Z' })], {
        encryption: false,
        destinations: [],
      })
    )
    const w = mountIt(VolumeBackups)
    await flushPromises()
    expect(w.get('input[aria-label]').attributes('aria-label')).toBe(
      translate('zh-CN', 'volumeBackups.selectAll')
    )
    expect(w.get('thead').text()).toContain(translate('zh-CN', 'volumeBackups.col.container'))
    expect(w.get('[data-volume="vol_pg"] [data-policy]').text()).toBe(
      translate('zh-CN', 'volumeBackups.policy.summaryStops', {
        cadence: translate('zh-CN', 'volumeBackups.policy.interval', { hours: 6 }),
        keep: translate('zh-CN', 'volumeBackups.policy.keepDays', { count: 7, days: 30 }),
        stops: translate('zh-CN', 'volumeBackups.policy.stopsContainer'),
      })
    )
    expect(w.get('[data-not-ready="encryption"]').text()).toContain(
      translate('zh-CN', 'volumeBackups.notReady.encryption', {
        env: 'OPENFLARE_BACKUP_AGE_RECIPIENTS',
        example: 'age1…',
      })
    )
    expect(w.get('[data-not-ready="destination"]').text()).toContain(
      translate('zh-CN', 'backups.tab.destinations')
    )

    api.mockResolvedValue(listing([volume({ policy })]))
    const dialog = mountIt(VolumeBackups)
    await flushPromises()
    await dialog.get('input[aria-label]').setValue(true)
    await dialog
      .findAll('button')
      .find((button) => button.text().startsWith(translate('zh-CN', 'volumeBackups.setPolicy')))!
      .trigger('click')
    await flushPromises()
    expect(dialog.get('form').text()).toContain(translate('zh-CN', 'volumeBackups.policy.schedule'))
    expect(dialog.find('input[aria-label="Interval hours"]').exists()).toBe(false)
    const interval = dialog.get(
      `input[aria-label="${translate('zh-CN', 'volumeBackups.policy.intervalHoursAria')}"]`
    )
    await interval.setValue(0)
    await dialog.get('[data-policy-form]').trigger('submit')
    await flushPromises()
    expect(dialog.text()).toContain(translate('zh-CN', 'volumeBackups.error.intervalHours'))

    api.mockImplementation(async (path: string) =>
      path.endsWith('/history') ? { backups: [] } : listing([volume({ policy })])
    )
    const history = mountIt(VolumeBackups)
    await flushPromises()
    await history
      .findAll('button')
      .find((button) => button.text() === translate('zh-CN', 'volumeBackups.history'))!
      .trigger('click')
    await flushPromises()
    const panel = history.get('[data-history]')
    expect(panel.text()).toContain(translate('zh-CN', 'volumeBackups.history.filterAll'))
    expect(panel.text()).toContain(translate('zh-CN', 'volumeBackups.history.empty'))
    expect(panel.text()).not.toContain('No backups yet.')
  })

  it('renders backup entry kind and status in the active locale', async () => {
    useI18n().setLocale('zh-CN')
    api.mockImplementation(async (path: string) =>
      path.endsWith('/history')
        ? { backups: [backup({ status: 'UPLOADING', kind: 'pre-deploy' })] }
        : listing([volume({ policy })])
    )
    const w = mountIt(VolumeBackups)
    await flushPromises()
    await w
      .findAll('button')
      .find((button) => button.text() === translate('zh-CN', 'volumeBackups.history'))!
      .trigger('click')
    await flushPromises()
    const entry = w.get('[data-backup="vbk_1"]')
    expect(entry.text()).toContain(translate('zh-CN', 'volumeBackups.status.UPLOADING'))
    expect(entry.text()).toContain(translate('zh-CN', 'volumeBackups.kind.preDeploy'))
    expect(entry.text()).not.toContain('uploading')
    expect(entry.text()).not.toContain('pre-deploy')
  })

  it('renders system backup settings and field validation in the active locale', async () => {
    useI18n().setLocale('zh-CN')
    api.mockResolvedValue({
      settings: {
        scheduleHours: 24,
        retentionCount: 14,
        retentionDays: null,
        updatedAt: '2026-12-07T10:00:00.000Z',
      },
    })
    const w = mountIt(BackupSystemSettings)
    await flushPromises()
    expect(w.text()).toContain(translate('zh-CN', 'backupSettings.scopeTitle'))
    expect(w.text()).toContain(translate('zh-CN', 'backupSettings.includedDatabase'))
    expect(w.text()).toContain(translate('zh-CN', 'backupSettings.excludedCellData'))
    expect(w.text()).toContain('scripts/restore.sh')
    expect(w.text()).toContain('.env')
    expect(w.text()).toContain(translate('zh-CN', 'backups.tab.apps'))
    expect(w.text()).not.toContain('What a system backup contains')

    const scheduleLabel = translate('zh-CN', 'backupSettings.scheduleHoursAria')
    const schedule = w.get(`input[aria-label="${scheduleLabel}"]`)
    expect(schedule.attributes('placeholder')).toBe(
      translate('zh-CN', 'backupSettings.placeholderDefault')
    )
    await schedule.setValue(721)
    await w.get('[data-backup-settings] form').trigger('submit')
    await flushPromises()
    expect(w.get(`#${schedule.attributes('id')}-error`).text()).toBe(
      translate('zh-CN', 'backupSettings.error.scheduleHours')
    )
    expect(api.mock.calls.some((call) => call[1]?.method === 'PUT')).toBe(false)
  })

  it('renders app volume backup details in the active locale', async () => {
    useI18n().setLocale('zh-CN')
    api.mockImplementation(async (path: string) =>
      path === '/api/v1/backups/volumes?volumeIds=vol_pg,vol_x'
        ? listing([volume({ policy, lastBackup: backup({ status: 'UPLOADING' }) })])
        : {
            volumes: [
              {
                volumeId: 'vol_pg',
                name: 'data',
                mountPath: '/var/lib/postgresql/data',
                sizeGb: 10,
                readOnly: false,
              },
              { volumeId: 'vol_x', name: 'cache', mountPath: '/cache', sizeGb: 1, readOnly: true },
            ],
          }
    )
    const w = mountIt(VolumesPage)
    await flushPromises()
    expect(w.get('thead').text()).toContain(translate('zh-CN', 'appVolumes.col.backupPolicy'))
    expect(w.text()).toContain(translate('zh-CN', 'appVolumes.retainedHint'))
    const rows = w.findAll('tr[data-volume]')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.text()).toContain(translate('zh-CN', 'appVolumes.mode.readWrite'))
    expect(rows[0]!.get('[data-backup-policy]').text()).toContain(
      translate('zh-CN', 'volumeBackups.policy.interval', { hours: 6 })
    )
    expect(rows[0]!.get('[data-backup-last]').text()).toContain(
      translate('zh-CN', 'volumeBackups.status.UPLOADING')
    )
    expect(rows[1]!.text()).toContain(translate('zh-CN', 'appVolumes.mode.readOnly'))
    expect(rows[1]!.get('[data-backup-last]').text()).toBe(translate('zh-CN', 'appVolumes.never'))
    expect(w.text()).not.toContain('Backup policy')
  })

  it('renders unavailable backup columns in the active locale when the backup read fails', async () => {
    useI18n().setLocale('zh-CN')
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/backups/volumes?volumeIds=vol_pg')
        throw new Error('backup scope denied')
      return {
        volumes: [
          {
            volumeId: 'vol_pg',
            name: 'data',
            mountPath: '/var/lib/postgresql/data',
            sizeGb: 10,
            readOnly: false,
          },
        ],
      }
    })
    const w = mountIt(VolumesPage)
    await flushPromises()
    expect(w.get('[data-backup-policy]').text()).toBe(translate('zh-CN', 'appVolumes.unavailable'))
    expect(w.get('[data-backup-last]').text()).toBe(translate('zh-CN', 'appVolumes.unavailable'))
  })
})
