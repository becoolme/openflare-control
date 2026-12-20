import { flushPromises, mount } from '@vue/test-utils'
import { computed, onMounted, onUnmounted, reactive, ref, shallowRef, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import I18nText from '~/components/I18nText.vue'
import VolumeBackups from '~/components/VolumeBackups.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiIconButton from '~/components/ui/IconButton.vue'
import { useAction } from '~/composables/useAction'
import { translate, useI18n } from '~/composables/useI18n'
import {
  policyFormFrom,
  policyPayload,
  policySummary,
  unavailableReason,
  type BackupableVolume,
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
  active: false,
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
    useRoute: () => ({ params: {}, query: {} }),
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
      components: { UiBanner, UiButton, UiIcon, UiIconButton, I18nText },
      stubs: { teleport: true },
    },
  })

describe('volume backups localization', () => {
  it('localizes policy summaries, unavailable reasons and validation errors', () => {
    const zh = (key: string, params?: Record<string, string | number>) =>
      translate('zh-CN', key, params)
    expect(policySummary(null, zh)).toBe(translate('zh-CN', 'volumeBackups.policy.none'))
    expect(policySummary(policy, zh)).toBe(
      translate('zh-CN', 'volumeBackups.policy.interval', { hours: 6 }) +
        ' · ' +
        translate('zh-CN', 'volumeBackups.policy.keepDays', { count: 7, days: 30 }) +
        translate('zh-CN', 'volumeBackups.policy.stopsContainer')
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
      translate('zh-CN', 'volumeBackups.policy.interval', { hours: 6 }) +
        ' · ' +
        translate('zh-CN', 'volumeBackups.policy.keepDays', { count: 7, days: 30 }) +
        translate('zh-CN', 'volumeBackups.policy.stopsContainer')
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
})
