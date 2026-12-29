import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import VolumeBackups from '~/components/VolumeBackups.vue'
import type { VolumeRestore } from '~/types/generated/plane-openapi.v1'
import BackupSystemSettings from '~/components/BackupSystemSettings.vue'
import BackupsPage from '~/pages/backups.vue'
import VolumesPage from '~/pages/apps/[name]/volumes.vue'
import UiBanner from '~/components/ui/Banner.vue'
import UiButton from '~/components/ui/Button.vue'
import UiIcon from '~/components/ui/Icon.vue'
import UiIconButton from '~/components/ui/IconButton.vue'
import UiSkeletonRows from '~/components/ui/SkeletonRows.vue'
import UiErrorState from '~/components/ui/ErrorState.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import {
  backupFailure,
  policyFormFrom,
  policyPayload,
  policySummary,
  restorableBackup,
  restoreApplyCommand,
  restoreCommand,
  restoreEvidence,
  settingsPayload,
  unavailableReason,
  type BackupableVolume,
  type VolumeBackup,
} from '~/utils/volumeBackups'
import {
  activeCellRows,
  api,
  backup,
  cellRows,
  copy,
  installVolumeBackupHarness,
  listing,
  mountIt,
  policy,
  route,
  volume,
} from './volume-backups-harness'

installVolumeBackupHarness()

const restoreRecord = (over: Partial<VolumeRestore> = {}): VolumeRestore => ({
  id: 'vres_1',
  backupId: 'vbk_1',
  volumeId: 'vol_pg',
  teamId: 'team-1',
  sourceCellId: 'cell-1',
  targetCellId: 'cell-1',
  containerId: 'ctr_pg',
  volumeName: 'data',
  containerName: 'db',
  status: 'READY',
  destinationId: 'dest1',
  objectKey: 'p/volumes/team-1/vol_pg/backup.tar.zst.age',
  bytes: 2048,
  sha256: 'a'.repeat(64),
  payloadKind: 'volume-tar',
  payloadFacts: {},
  validation: 'volume-shape',
  applyMode: 'swap-existing',
  recipientPublicKey: 'age1' + 'q'.repeat(58),
  preRestoreGraceDays: 7,
  prepareOpId: '00000000-0000-4000-8000-000000000001',
  applyOpId: null,
  stageId: 'stage-swap',
  prepareResult: { bytes: 1024, fileCount: 2, phase: 'prepare', validation: 'volume-shape' },
  applyResult: null,
  confirmedBy: null,
  confirmedAt: null,
  error: null,
  errorCode: null,
  createdAt: '2026-12-07T10:02:00.000Z',
  startedAt: null,
  preparedAt: '2026-12-07T10:03:00.000Z',
  applyStartedAt: null,
  finishedAt: null,
  ...over,
})

describe('volume backup helpers', () => {
  it('summarises policies', () => {
    expect(policySummary(null)).toBe('No policy')
    expect(policySummary({ ...policy, enabled: false })).toBe('Disabled')
    expect(policySummary(policy)).toBe('every 6h · keep 7 / 30d · stops container')
    expect(
      policySummary({
        ...policy,
        intervalHours: null,
        dailyAtUtc: 3,
        retentionDays: 0,
        stopContainer: false,
      })
    ).toBe('daily 03:00 UTC · keep 7')
    expect(policySummary({ ...policy, beforeDeploy: true })).toBe(
      'every 6h · keep 7 / 30d · stops container · backup before deploys'
    )
    expect(policySummary({ ...policy, beforeDeploy: true, beforeDeployMode: 'image-major' })).toBe(
      'every 6h · keep 7 / 30d · stops container · backup before major upgrades'
    )
  })

  it('explains why a volume cannot be backed up', () => {
    const ok = { encryption: true, destinations: [{ id: 'd', name: 'r2' }] }
    expect(unavailableReason(volume(), ok)).toBeNull()
    expect(unavailableReason(volume({ deleted: true }), ok)).toBe('Volume deleted')
    expect(unavailableReason(volume({ capability: false }), ok)).toMatch(/does not support/)
    expect(unavailableReason(volume(), { ...ok, encryption: false })).toMatch(/age recipients/)
    expect(unavailableReason(volume(), { ...ok, destinations: [] })).toMatch(/S3 destination/)
  })

  it('defaults the dialog from the selection', () => {
    expect(policyFormFrom([volume()]).stopContainer).toBe(true)
    expect(policyFormFrom([volume({ defaultStopContainer: false })]).stopContainer).toBe(false)
    const f = policyFormFrom([
      volume({ policy: { ...policy, intervalHours: null, dailyAtUtc: 4 } }),
    ])
    expect(f).toMatchObject({ cadence: 'daily', dailyAtUtc: 4, retentionDays: 30 })
  })

  it('validates and builds the policy body with exactly one cadence', () => {
    const form = policyFormFrom([volume()])
    const ok = policyPayload(form, ['vol_pg'])
    expect(ok.body).toEqual({
      volumeIds: ['vol_pg'],
      enabled: true,
      intervalHours: 24,
      stopContainer: true,
      beforeDeploy: false,
      beforeDeployMode: 'always',
      retentionCount: 7,
      retentionDays: 0,
      destinationId: null,
    })
    const daily = policyPayload({ ...form, cadence: 'daily', dailyAtUtc: 2, destinationId: 'd1' }, [
      'vol_pg',
    ])
    expect(daily.body).toMatchObject({ dailyAtUtc: 2, destinationId: 'd1' })
    expect(daily.body).not.toHaveProperty('intervalHours')
    const bad = policyPayload(
      { ...form, intervalHours: 0, retentionCount: 0, retentionDays: -1 },
      []
    )
    expect(bad.body).toBeNull()
    expect(bad.errors).toHaveLength(4)
    expect(bad.fieldErrors).toEqual({
      intervalHours: 'Interval must be 1–720 hours.',
      retentionCount: 'Keep count must be 1–1000.',
      retentionDays: 'Keep days must be 0–3650 (0 = no age limit).',
    })
    const badDaily = policyPayload({ ...form, cadence: 'daily', dailyAtUtc: 24 }, ['v'])
    expect(badDaily.errors).toEqual(['Daily hour must be 0–23 (UTC).'])
    expect(badDaily.fieldErrors).toEqual({ dailyAtUtc: 'Daily hour must be 0–23 (UTC).' })
  })

  it('validates system settings, blank meaning the env default', () => {
    expect(
      settingsPayload({ scheduleHours: '', retentionCount: null, retentionDays: 0 }).body
    ).toEqual({
      scheduleHours: null,
      retentionCount: null,
      retentionDays: 0,
    })
    expect(
      settingsPayload({ scheduleHours: 24, retentionCount: 14, retentionDays: 30 }).body
    ).toEqual({
      scheduleHours: 24,
      retentionCount: 14,
      retentionDays: 30,
    })
    const invalid = settingsPayload({ scheduleHours: 1.5, retentionCount: 0, retentionDays: 9999 })
    expect(invalid.errors).toHaveLength(3)
    expect(invalid.fieldErrors).toEqual({
      scheduleHours: 'Interval must be 0–720 hours (0 turns scheduled backups off).',
      retentionCount: 'Keep count must be 1–1000.',
      retentionDays: 'Keep days must be 0–3650 (0 = no age limit).',
    })
  })

  it('builds staged prepare and apply commands only for intact successful backups', () => {
    const cmd = restoreCommand(backup({ downloadUrl: "https://s3/x?sig=a'b" }))!
    expect(cmd).toContain('./scripts/restore-volume.sh')
    expect(cmd).toContain(`'https://s3/x?sig=a'\\''b'`)
    expect(cmd).toContain(`--sha256 ${'a'.repeat(64)}`)
    expect(cmd).toContain('--volume-id vol_pg')
    expect(cmd).toContain('--prepare')
    expect(cmd).toContain('--plan-out')
    expect(cmd).toContain('restore-plan-vbk_1.json')
    expect(restoreCommand(backup())).toContain("'2026-12-07T10-00-00-000Z-vbk_1.tar.zst.age'")
    expect(restoreCommand(backup({ status: 'FAILED' }))).toBeNull()
    expect(restoreCommand(backup({ deletedAt: '2026-12-08T00:00:00Z' }))).toBeNull()
    expect(restoreCommand(backup({ sha256: null }))).toBeNull()
    expect(restoreApplyCommand(backup())).toContain('--apply')
    expect(restoreApplyCommand(backup())).toContain('restore-plan-vbk_1.json')
    expect(restoreApplyCommand(backup())).toContain('--confirm')
  })

  it('admits only successful backups with complete object metadata as restore sources', () => {
    expect(restorableBackup(backup())).toBe(true)
    expect(restorableBackup(backup({ status: 'FAILED' }))).toBe(false)
    expect(restorableBackup(backup({ deletedAt: '2026-12-08T00:00:00Z' }))).toBe(false)
    expect(restorableBackup(backup({ objectKey: null }))).toBe(false)
    expect(restorableBackup(backup({ destinationId: null }))).toBe(false)
    expect(restorableBackup(backup({ sha256: null }))).toBe(false)
    expect(restorableBackup(backup({ bytes: null }))).toBe(false)
  })

  it('extracts staged-restore verification evidence without trusting the shape', () => {
    expect(
      restoreEvidence({
        bytes: 15_204_352,
        fileCount: 1_204,
        preRestoreVolume: 'of-prerestore-vol-01-01',
      })
    ).toEqual({ bytes: 15_204_352, fileCount: 1_204, preRestoreVolume: 'of-prerestore-vol-01-01' })
    expect(restoreEvidence(null)).toEqual({ bytes: null, fileCount: null, preRestoreVolume: null })
    expect(restoreEvidence({ bytes: '15204352', fileCount: 0, preRestoreVolume: 7 })).toEqual({
      bytes: null,
      fileCount: 0,
      preRestoreVolume: null,
    })
  })

  it('splits the error code off the failure message', () => {
    expect(
      backupFailure({
        error: 'E_VOLUME_BACKUP_NO_SPACE: 1 GiB free',
        errorCode: 'E_VOLUME_BACKUP_NO_SPACE',
      })
    ).toEqual({ code: 'E_VOLUME_BACKUP_NO_SPACE', message: '1 GiB free' })
    expect(backupFailure({ error: 'boom', errorCode: null })).toEqual({
      code: null,
      message: 'boom',
    })
    expect(backupFailure({ error: null, errorCode: null })).toBeNull()
  })
})

// ------------------------------------------------------------ components

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function clickHistory(w: ReturnType<typeof mountIt>, volumeId: string) {
  await w
    .get(`[data-volume="${volumeId}"]`)
    .findAll('button')
    .find((b) => b.text() === 'History')!
    .trigger('click')
  await flushPromises()
}

async function closeHistory(w: ReturnType<typeof mountIt>) {
  await w.get('.dlg-backdrop').trigger('click')
  await flushPromises()
}

describe('Backups → Apps', () => {
  it('renders the loading skeleton with all 12 table columns', async () => {
    api.mockReturnValue(new Promise(() => {}))
    const w = mount(VolumeBackups, {
      global: {
        components: {
          UiBanner,
          UiButton,
          UiErrorState,
          UiErrorInline,
          UiIcon,
          UiIconButton,
          UiSkeletonRows,
        },
        stubs: { teleport: true },
      },
    })
    const rows = w.findAll('tr.sk-row')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows[0]!.findAll('td')).toHaveLength(12)
  })

  it('scrolls the volumes table inside a wrapper instead of on the table', async () => {
    api.mockResolvedValue(listing([volume()]))
    const w = mountIt(VolumeBackups)
    await flushPromises()
    const wrap = w
      .findAll('div')
      .find((el) => (el.element as HTMLElement).style.overflowX === 'auto')
    expect(wrap).toBeDefined()
    expect(wrap!.find('table.vb-tbl').exists()).toBe(true)
    const source = readFileSync(join(process.cwd(), 'app/components/VolumeBackups.vue'), 'utf8')
    expect(source).not.toMatch(/\.vb-tbl\s*\{[^}]*overflow-x/)
  })

  it('lists volumes with policy, capability, deleted label and failure code', async () => {
    api.mockResolvedValue(
      listing([
        volume({
          policy,
          lastBackup: backup({
            status: 'FAILED',
            error: 'E_VOLUME_BACKUP_IO: read failed',
            errorCode: 'E_VOLUME_BACKUP_IO',
          }),
        }),
        volume({
          volumeId: 'vol_gone',
          name: 'old',
          deleted: true,
          purged: true,
          capability: false,
        }),
      ])
    )
    const w = mountIt(VolumeBackups)
    await flushPromises()
    const pg = w.get('[data-volume="vol_pg"]')
    expect(pg.get('[data-policy]').text()).toBe('every 6h · keep 7 / 30d · stops container')
    expect(pg.get('[data-last]').text()).toContain('E_VOLUME_BACKUP_IO')
    expect(pg.get('[data-last]').text()).toContain('read failed')
    const gone = w.get('[data-volume="vol_gone"]')
    expect(gone.text()).toContain('Volume deleted')
    expect(gone.text()).toContain('unsupported')
    expect(gone.get('input[type="checkbox"]').attributes('disabled')).toBeDefined()
    expect(w.find('[data-not-ready]').exists()).toBe(false)
  })

  it('shows readiness banners and disables actions without encryption or a destination', async () => {
    api.mockResolvedValue(listing([volume()], { encryption: false, destinations: [] }))
    const w = mountIt(VolumeBackups)
    await flushPromises()
    expect(w.find('[data-not-ready="encryption"]').exists()).toBe(true)
    expect(w.find('[data-not-ready="destination"]').exists()).toBe(true)
    const run = w.findAll('button').find((b) => b.text() === 'Run now')!
    expect(run.attributes('disabled')).toBeDefined()
    await w.get('input[aria-label="Select db/data"]').setValue(true)
    const set = w.findAll('button').find((b) => b.text().startsWith('Set backup policy'))!
    expect(set.attributes('disabled')).toBeDefined()
  })

  it('saves a batch policy for the selected volumes', async () => {
    api.mockImplementation(async (path: string, opts?: { method?: string }) =>
      opts?.method === 'PUT'
        ? { policies: {} }
        : listing([
            volume(),
            volume({
              volumeId: 'vol_web',
              containerName: 'web',
              templateId: 'nginx',
              defaultStopContainer: false,
            }),
          ])
    )
    const w = mountIt(VolumeBackups)
    await flushPromises()
    await w.get('input[aria-label="Select all volumes"]').setValue(true)
    await w
      .findAll('button')
      .find((b) => b.text() === 'Set backup policy (2)')!
      .trigger('click')
    // A postgres volume in the selection turns stop-container on.
    expect(
      (w.get('input[aria-label="Stop the container during backup"]').element as HTMLInputElement)
        .checked
    ).toBe(true)
    await w.get('select[aria-label="Schedule kind"]').setValue('daily')
    await w.get('input[aria-label="Daily hour UTC"]').setValue(2)
    await w.get('input[aria-label="Keep days"]').setValue(14)
    await w.get('[data-policy-form]').trigger('submit')
    await flushPromises()
    const put = api.mock.calls.find((c) => c[1]?.method === 'PUT')!
    expect(put[0]).toBe('/api/v1/backups/volumes/policies')
    expect(JSON.parse(put[1].body)).toEqual({
      volumeIds: ['vol_pg', 'vol_web'],
      enabled: true,
      dailyAtUtc: 2,
      stopContainer: true,
      beforeDeploy: false,
      beforeDeployMode: 'always',
      retentionCount: 7,
      retentionDays: 14,
      destinationId: null,
    })
    expect(w.find('[data-policy-form]').exists()).toBe(false)
  })

  it('attaches policy validation errors to their fields and focuses the first one', async () => {
    api.mockImplementation(async () => listing([volume()]))
    const focused: HTMLInputElement[] = []
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(function (
      this: HTMLInputElement
    ) {
      focused.push(this)
    })
    const w = mountIt(VolumeBackups)
    await flushPromises()
    await w.get('input[aria-label="Select db/data"]').setValue(true)
    await w
      .findAll('button')
      .find((b) => b.text().startsWith('Set backup policy'))!
      .trigger('click')
    await flushPromises()

    await w.get('input[aria-label="Interval hours"]').setValue(0)
    await w.get('input[aria-label="Keep count"]').setValue(0)
    await w.get('input[aria-label="Keep days"]').setValue(-1)
    const policyForm = w.get('[data-policy-form]')
    expect(policyForm.attributes('novalidate')).toBeDefined()
    await policyForm.trigger('submit')
    await flushPromises()

    const interval = w.get('input[aria-label="Interval hours"]')
    const keepCount = w.get('input[aria-label="Keep count"]')
    const keepDays = w.get('input[aria-label="Keep days"]')
    expect(interval.attributes('aria-invalid')).toBe('true')
    expect(interval.attributes('aria-describedby')).toBe(`${interval.attributes('id')}-error`)
    expect(w.get(`[id="${interval.attributes('id')}-error"]`).text()).toContain('1–720 hours')
    expect(keepCount.attributes('aria-invalid')).toBe('true')
    expect(keepCount.attributes('aria-describedby')).toBe(`${keepCount.attributes('id')}-error`)
    expect(w.get(`[id="${keepCount.attributes('id')}-error"]`).text()).toContain('1–1000')
    expect(keepDays.attributes('aria-invalid')).toBe('true')
    expect(keepDays.attributes('aria-describedby')).toBe(`${keepDays.attributes('id')}-error`)
    expect(w.get(`[id="${keepDays.attributes('id')}-error"]`).text()).toContain('0–3650')
    expect(focused[0]).toBe(interval.element)
    expect(api.mock.calls.some((c) => c[1]?.method === 'PUT')).toBe(false)

    await w.get('select[aria-label="Schedule kind"]').setValue('daily')
    await w.get('input[aria-label="Daily hour UTC"]').setValue(24)
    await policyForm.trigger('submit')
    await flushPromises()
    const daily = w.get('input[aria-label="Daily hour UTC"]')
    expect(daily.attributes('aria-invalid')).toBe('true')
    expect(daily.attributes('aria-describedby')).toBe(`${daily.attributes('id')}-error`)
    expect(w.get(`[id="${daily.attributes('id')}-error"]`).text()).toContain('0–23')
    expect(focused[1]).toBe(daily.element)
    expect(api.mock.calls.some((c) => c[1]?.method === 'PUT')).toBe(false)
    focusSpy.mockRestore()
  })

  it('removes a policy only after confirming the volume count', async () => {
    api.mockImplementation(async (path: string, opts?: { method?: string }) =>
      opts?.method === 'DELETE' ? {} : listing([volume({ policy })])
    )
    const w = mountIt(VolumeBackups)
    await flushPromises()
    await w.get('input[aria-label="Select db/data"]').setValue(true)
    await w
      .findAll('button')
      .find((b) => b.text().startsWith('Set backup policy'))!
      .trigger('click')
    await w
      .findAll('button')
      .find((b) => b.text() === 'Remove policy')!
      .trigger('click')
    await flushPromises()
    expect(
      api.mock.calls.some(
        ([path, opts]) => path === '/api/v1/backups/volumes/policies' && opts?.method === 'DELETE'
      )
    ).toBe(false)
    expect(w.text()).toContain('Remove the backup policy from 1 volume?')
    expect(w.text()).toContain('existing backups are kept')
    await w
      .findAll('button')
      .find((b) => b.text() === 'Confirm remove policy')!
      .trigger('click')
    await flushPromises()
    const del = api.mock.calls.find(
      ([path, opts]) => path === '/api/v1/backups/volumes/policies' && opts?.method === 'DELETE'
    )!
    expect(JSON.parse(del[1].body)).toEqual({ volumeIds: ['vol_pg'] })
  })

  it('surfaces a refused run with its error', async () => {
    api.mockImplementation(async (path: string, opts?: { method?: string }) => {
      if (opts?.method === 'POST')
        throw new Error('OF_VOLUME_BACKUP_BUSY: a backup of this volume is already running')
      return listing([volume()])
    })
    const w = mountIt(VolumeBackups)
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text() === 'Run now')!
      .trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/v1/backups/volumes/vol_pg/run',
      expect.objectContaining({ method: 'POST' })
    )
    expect(w.text()).toContain('OF_VOLUME_BACKUP_BUSY')
  })

  it('opens the history with key, sha256, error code and staged restore commands', async () => {
    api.mockImplementation(async (path: string) =>
      path.endsWith('/history')
        ? {
            backups: [
              backup({ id: 'vbk_2', downloadUrl: 'https://s3.example/obj?X-Amz-Signature=abc' }),
              backup({
                id: 'vbk_3',
                status: 'FAILED',
                objectKey: null,
                sha256: null,
                error: 'E_VOLUME_BACKUP_NO_SPACE: disk full',
                errorCode: 'E_VOLUME_BACKUP_NO_SPACE',
              }),
            ],
          }
        : listing([volume()])
    )
    const w = mountIt(VolumeBackups)
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text() === 'History')!
      .trigger('click')
    await flushPromises()
    const done = w.get('[data-backup="vbk_2"]')
    expect(done.text()).toContain('p/volumes/team-1/vol_pg/')
    expect(done.text()).toContain('a'.repeat(64))
    await done
      .findAll('button')
      .find((b) => b.text().includes('Copy prepare command'))!
      .trigger('click')
    expect(copy.mock.calls[0]![0]).toContain("'https://s3.example/obj?X-Amz-Signature=abc'")
    expect(copy.mock.calls[0]![0]).toContain('--prepare')
    await done
      .findAll('button')
      .find((b) => b.text().includes('Copy apply command'))!
      .trigger('click')
    expect(copy.mock.calls[1]![0]).toContain('--apply')
    expect(copy.mock.calls[1]![0]).toContain('restore-plan-vbk_2.json')
    const failed = w.get('[data-backup="vbk_3"]')
    expect(failed.text()).toContain('E_VOLUME_BACKUP_NO_SPACE')
    expect(failed.text()).toContain('disk full')
    expect(failed.text()).not.toContain('Copy prepare command')
  })

  it('resumes only swap-existing restores in the console apply flow', async () => {
    api.mockImplementation(async (path: string) => {
      if (path.endsWith('/history')) return { backups: [backup()] }
      if (path.endsWith('/restores'))
        return {
          restores: [
            restoreRecord({
              id: 'vres_require',
              applyMode: 'require-empty',
              stageId: 'stage-empty',
            }),
            restoreRecord({ id: 'vres_swap', stageId: 'stage-swap' }),
          ],
        }
      return listing([volume()])
    })
    const w = mountIt(VolumeBackups)
    await flushPromises()
    await clickHistory(w, 'vol_pg')
    await w.get('[data-restore-open="vbk_1"]').trigger('click')
    await flushPromises()

    expect(w.get('[data-restore-stage-id]').text()).toBe('stage-swap')
    expect(w.text()).not.toContain('stage-empty')
    expect(w.find('[data-restore-other-backup]').exists()).toBe(false)
  })

  it('discloses when the volume already has an active restore for another backup', async () => {
    api.mockImplementation(async (path: string) => {
      if (path.endsWith('/history')) return { backups: [backup()] }
      if (path.endsWith('/restores'))
        return {
          restores: [
            restoreRecord({ id: 'vres_other', backupId: 'vbk_other', stageId: 'stage-other' }),
          ],
        }
      return listing([volume()])
    })
    const w = mountIt(VolumeBackups)
    await flushPromises()
    await clickHistory(w, 'vol_pg')
    await w.get('[data-restore-open="vbk_1"]').trigger('click')
    await flushPromises()

    expect(w.get('[data-restore-other-backup]').text()).toContain('vbk_other')
    expect(w.get('[data-restore-stage-id]').text()).toBe('stage-other')
    expect(w.find('[data-restore-prepare-form]').exists()).toBe(false)
  })

  it('loads older history pages and filters without dropping signed links', async () => {
    const historyPaths: string[] = []
    api.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/v1/backups/volumes/vol_pg/history')) {
        historyPaths.push(path)
        if (path.includes('cursor=cur1')) {
          return {
            backups: [
              backup({
                id: 'vbk_2',
                createdAt: '2026-12-01T10:00:00.000Z',
                downloadUrl: 'https://s3.example/older?X-Amz-Signature=old',
              }),
              backup({ id: 'vbk_1', downloadUrl: 'https://s3.example/new?X-Amz-Signature=new' }),
            ],
            nextCursor: null,
          }
        }
        if (path.includes('filter=protected')) {
          return {
            backups: [
              backup({
                id: 'vbk_protected',
                protected: true,
                downloadUrl: 'https://s3.example/protected?X-Amz-Signature=prot',
              }),
            ],
            nextCursor: null,
          }
        }
        return {
          backups: [
            backup({ id: 'vbk_1', downloadUrl: 'https://s3.example/new?X-Amz-Signature=new' }),
          ],
          nextCursor: 'cur1',
        }
      }
      return listing([volume()])
    })
    const w = mountIt(VolumeBackups)
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text() === 'History')!
      .trigger('click')
    await flushPromises()
    expect(w.get('[data-backup="vbk_1"]').exists()).toBe(true)

    await w
      .findAll('button')
      .find((b) => b.text() === 'Load older backups')!
      .trigger('click')
    await flushPromises()
    expect(historyPaths[1]).toContain('cursor=cur1')
    expect(w.get('[data-backup="vbk_1"]').exists()).toBe(true)
    expect(w.get('[data-backup="vbk_2"]').exists()).toBe(true)
    expect(w.findAll('[data-backup="vbk_1"]')).toHaveLength(1)
    await w
      .get('[data-backup="vbk_2"]')
      .findAll('button')
      .find((b) => b.text().includes('Copy prepare command'))!
      .trigger('click')
    expect(copy.mock.calls[0]![0]).toContain("'https://s3.example/older?X-Amz-Signature=old'")

    await w.get('select[aria-label="Filter backup history"]').setValue('protected')
    await flushPromises()
    expect(historyPaths.at(-1)).toContain('filter=protected')
    expect(w.get('[data-backup="vbk_protected"]').exists()).toBe(true)
    expect(w.find('[data-backup="vbk_1"]').exists()).toBe(false)
    expect(w.get('[data-backup="vbk_protected"]').text()).toContain('protected')
  })

  it('ignores a stale older-page response after the filter changes', async () => {
    const more = deferred<{ backups: VolumeBackup[]; nextCursor: string | null }>()
    const filtered = deferred<{ backups: VolumeBackup[]; nextCursor: string | null }>()
    api.mockImplementation((path: string) => {
      if (path.includes('filter=protected')) return filtered.promise
      if (path.includes('cursor=cur1')) return more.promise
      if (path.startsWith('/api/v1/backups/volumes/vol_pg/history')) {
        return Promise.resolve({
          backups: [backup({ id: 'vbk_1' })],
          nextCursor: 'cur1',
        })
      }
      return Promise.resolve(listing([volume()]))
    })
    const w = mountIt(VolumeBackups)
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text() === 'History')!
      .trigger('click')
    await flushPromises()

    await w
      .findAll('button')
      .find((b) => b.text() === 'Load older backups')!
      .trigger('click')
    expect(
      w
        .findAll('button')
        .find((b) => b.text().includes('Loading older backups'))!
        .attributes('disabled')
    ).toBeDefined()

    await w.get('select[aria-label="Filter backup history"]').setValue('protected')
    await flushPromises()
    filtered.resolve({
      backups: [backup({ id: 'vbk_protected', protected: true })],
      nextCursor: null,
    })
    await flushPromises()
    expect(w.get('[data-backup="vbk_protected"]').exists()).toBe(true)

    more.resolve({
      backups: [backup({ id: 'vbk_stale', createdAt: '2026-11-01T00:00:00.000Z' })],
      nextCursor: null,
    })
    await flushPromises()
    expect(w.find('[data-backup="vbk_stale"]').exists()).toBe(false)
    expect(w.get('[data-backup="vbk_protected"]').exists()).toBe(true)
  })

  it('keeps loaded history when an older page fails and retries from the same cursor', async () => {
    let olderAttempts = 0
    api.mockImplementation(async (path: string) => {
      if (path.includes('cursor=cur1')) {
        olderAttempts += 1
        if (olderAttempts === 1) throw new Error('older page unavailable')
        return {
          backups: [backup({ id: 'vbk_2', createdAt: '2026-12-01T00:00:00.000Z' })],
          nextCursor: null,
        }
      }
      if (path.startsWith('/api/v1/backups/volumes/vol_pg/history')) {
        return { backups: [backup({ id: 'vbk_1' })], nextCursor: 'cur1' }
      }
      return listing([volume()])
    })
    const w = mountIt(VolumeBackups)
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text() === 'History')!
      .trigger('click')
    await flushPromises()

    await w
      .findAll('button')
      .find((b) => b.text() === 'Load older backups')!
      .trigger('click')
    await flushPromises()
    expect(w.get('[data-history]').text()).toContain('older page unavailable')
    expect(w.get('[data-backup="vbk_1"]').exists()).toBe(true)

    await w
      .findAll('button')
      .find((b) => b.text() === 'Load older backups')!
      .trigger('click')
    await flushPromises()
    expect(olderAttempts).toBe(2)
    expect(w.get('[data-backup="vbk_1"]').exists()).toBe(true)
    expect(w.get('[data-backup="vbk_2"]').exists()).toBe(true)
    expect(w.get('[data-history]').text()).not.toContain('older page unavailable')
    expect(w.findAll('button').some((b) => b.text() === 'Load older backups')).toBe(false)
  })

  it('keeps only the latest history response when switching volumes rapidly', async () => {
    const requests: Array<{
      volumeId: string
      response: Deferred<{ backups: VolumeBackup[] }>
    }> = []
    api.mockImplementation((path: string) => {
      if (path.endsWith('/history')) {
        const response = deferred<{ backups: VolumeBackup[] }>()
        requests.push({ volumeId: decodeURIComponent(path.split('/').at(-2)!), response })
        return response.promise
      }
      return Promise.resolve(
        listing([
          volume({ volumeId: 'vol_a', containerName: 'db', name: 'data' }),
          volume({ volumeId: 'vol_b', containerName: 'web', name: 'assets' }),
        ])
      )
    })
    const w = mountIt(VolumeBackups)
    await flushPromises()

    await clickHistory(w, 'vol_a')
    await closeHistory(w)
    await clickHistory(w, 'vol_b')
    await closeHistory(w)
    await clickHistory(w, 'vol_a')
    expect(requests.map((r) => r.volumeId)).toEqual(['vol_a', 'vol_b', 'vol_a'])

    requests[2]!.response.resolve({
      backups: [backup({ id: 'vbk_a_latest', volumeId: 'vol_a' })],
    })
    await flushPromises()
    expect(w.get('[data-backup="vbk_a_latest"]').exists()).toBe(true)

    requests[0]!.response.resolve({ backups: [backup({ id: 'vbk_a_stale', volumeId: 'vol_a' })] })
    requests[1]!.response.resolve({ backups: [backup({ id: 'vbk_b_stale', volumeId: 'vol_b' })] })
    await flushPromises()
    expect(w.get('[data-backup="vbk_a_latest"]').exists()).toBe(true)
    expect(w.find('[data-backup="vbk_a_stale"]').exists()).toBe(false)
    expect(w.find('[data-backup="vbk_b_stale"]').exists()).toBe(false)
  })

  it('invalidates a pending history response when the dialog closes', async () => {
    const requests: Array<Deferred<{ backups: VolumeBackup[] }>> = []
    api.mockImplementation((path: string) => {
      if (path.endsWith('/history')) {
        const response = deferred<{ backups: VolumeBackup[] }>()
        requests.push(response)
        return response.promise
      }
      return Promise.resolve(listing([volume()]))
    })
    const w = mountIt(VolumeBackups)
    await flushPromises()

    await clickHistory(w, 'vol_pg')
    expect(w.find('[data-history]').exists()).toBe(true)
    await closeHistory(w)
    expect(w.find('[data-history]').exists()).toBe(false)

    await clickHistory(w, 'vol_pg')
    expect(requests).toHaveLength(2)
    requests[0]!.reject(new Error('stale history failure'))
    await flushPromises()
    expect(w.get('[data-history]').text()).not.toContain('stale history failure')
    expect(w.get('[data-history]').text()).toContain('Loading…')

    requests[1]!.resolve({ backups: [backup({ id: 'vbk_fresh' })] })
    await flushPromises()
    expect(w.get('[data-backup="vbk_fresh"]').exists()).toBe(true)
  })

  it('shows a history network error for the current request', async () => {
    api.mockImplementation(async (path: string) => {
      if (path.endsWith('/history')) throw new Error('history service unavailable')
      return listing([volume()])
    })
    const w = mountIt(VolumeBackups)
    await flushPromises()
    await clickHistory(w, 'vol_pg')
    expect(w.get('[data-history]').text()).toContain('history service unavailable')
    expect(w.get('[data-history]').text()).not.toContain('Loading…')
  })

  it('protects and unprotects a backup, refreshing the volume list each time', async () => {
    let protectedFlag = false
    let listRequests = 0
    api.mockImplementation(async (path: string, opts?: { method?: string; body?: string }) => {
      if (path.endsWith('/history'))
        return { backups: [backup({ id: 'vbk_2', protected: protectedFlag })] }
      if (path.endsWith('/protection')) {
        protectedFlag = JSON.parse(opts!.body!).protected
        return { backup: backup({ id: 'vbk_2', protected: protectedFlag }) }
      }
      if (path === '/api/v1/backups/volumes') listRequests += 1
      return listing([volume()])
    })
    const w = mountIt(VolumeBackups)
    await flushPromises()
    expect(listRequests).toBe(1)
    await clickHistory(w, 'vol_pg')
    let entry = w.get('[data-backup="vbk_2"]')
    expect(entry.find('[data-protected]').exists()).toBe(false)
    await entry
      .findAll('button')
      .find((b) => b.text() === 'Protect from retention')!
      .trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/v1/backups/volumes/vol_pg/backups/vbk_2/protection',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ protected: true }) })
    )
    expect(listRequests).toBe(2)
    entry = w.get('[data-backup="vbk_2"]')
    expect(entry.find('[data-protected]').exists()).toBe(true)
    expect(entry.text()).toContain('Unprotect')

    await entry
      .findAll('button')
      .find((b) => b.text() === 'Unprotect')!
      .trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/v1/backups/volumes/vol_pg/backups/vbk_2/protection',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ protected: false }) })
    )
    expect(listRequests).toBe(3)
    entry = w.get('[data-backup="vbk_2"]')
    expect(entry.find('[data-protected]').exists()).toBe(false)
    expect(entry.text()).toContain('Protect from retention')
  })
})

describe('Backups → System settings', () => {
  it('loads and saves the schedule and retention', async () => {
    api.mockImplementation(async (path: string, opts?: { method?: string; body?: string }) =>
      opts?.method === 'PUT'
        ? { settings: JSON.parse(opts.body!) }
        : {
            settings: {
              scheduleHours: 24,
              retentionCount: 14,
              retentionDays: null,
              updatedAt: null,
            },
          }
    )
    const w = mountIt(BackupSystemSettings)
    await flushPromises()
    expect(w.text()).toContain('Not included')
    expect(
      (w.get('input[aria-label="Schedule interval hours"]').element as HTMLInputElement).value
    ).toBe('24')
    await w.get('input[aria-label="Retention days"]').setValue(30)
    await w.get('[data-backup-settings] form').trigger('submit')
    await flushPromises()
    const put = api.mock.calls.find((c) => c[1]?.method === 'PUT')!
    expect(put[0]).toBe('/api/v1/backups/settings')
    expect(JSON.parse(put[1].body)).toEqual({
      scheduleHours: 24,
      retentionCount: 14,
      retentionDays: 30,
    })
  })

  it('attaches out-of-range values to their fields without calling the API', async () => {
    api.mockResolvedValue({
      settings: { scheduleHours: null, retentionCount: null, retentionDays: null, updatedAt: null },
    })
    const focused: HTMLInputElement[] = []
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(function (
      this: HTMLInputElement
    ) {
      focused.push(this)
    })
    const w = mountIt(BackupSystemSettings)
    await flushPromises()
    await w.get('input[aria-label="Schedule interval hours"]').setValue(721)
    await w.get('input[aria-label="Retention count"]').setValue(0)
    await w.get('input[aria-label="Retention days"]').setValue(3651)
    const settingsForm = w.get('[data-backup-settings] form')
    expect(settingsForm.attributes('novalidate')).toBeDefined()
    await settingsForm.trigger('submit')
    await flushPromises()

    const schedule = w.get('input[aria-label="Schedule interval hours"]')
    const count = w.get('input[aria-label="Retention count"]')
    const days = w.get('input[aria-label="Retention days"]')
    expect(schedule.attributes('aria-invalid')).toBe('true')
    expect(schedule.attributes('aria-describedby')).toBe(`${schedule.attributes('id')}-error`)
    expect(w.get(`#${schedule.attributes('id')}-error`).text()).toContain('0–720 hours')
    expect(count.attributes('aria-invalid')).toBe('true')
    expect(count.attributes('aria-describedby')).toBe(`${count.attributes('id')}-error`)
    expect(w.get(`#${count.attributes('id')}-error`).text()).toContain('1–1000')
    expect(days.attributes('aria-invalid')).toBe('true')
    expect(days.attributes('aria-describedby')).toBe(`${days.attributes('id')}-error`)
    expect(w.get(`#${days.attributes('id')}-error`).text()).toContain('0–3650')
    expect(focused[0]).toBe(schedule.element)
    expect(api.mock.calls.some((c) => c[1]?.method === 'PUT')).toBe(false)
    focusSpy.mockRestore()
  })
})

describe('backups page tabs', () => {
  const page = () =>
    mount(BackupsPage, {
      global: {
        components: { UiBanner, UiButton, UiErrorState, UiErrorInline, UiIcon, UiIconButton },
        stubs: {
          teleport: true,
          VolumeBackups: defineComponent({ setup: () => () => h('div', { 'data-apps-tab': '' }) }),
          BackupSystemSettings: defineComponent({
            setup: () => () => h('div', { 'data-system-tab': '' }),
          }),
        },
      },
    })

  it('defaults to the system tab and keeps the system backup list there', async () => {
    api.mockResolvedValue({ backups: [], destinations: [] })
    const w = page()
    await flushPromises()
    expect(w.find('[data-system-tab]').exists()).toBe(true)
    expect(w.find('[data-apps-tab]').exists()).toBe(false)
    expect(w.text()).not.toContain('Offsite destinations')
    expect(w.text()).toContain('System snapshots, app volumes and off-site destinations')
    expect(w.text()).toContain('Back up now')
  })

  it('shows and copies the independent artifact sha256 needed by restore', async () => {
    const sha256 = 'ab'.repeat(32)
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/backups') {
        return {
          backups: [
            {
              id: 'backup-1',
              kind: 'manual',
              status: 'done',
              requestedAt: null,
              finishedAt: null,
              artifactFile: 'backup.tar.gz.age',
              artifactBytes: 1024,
              artifactSha256: sha256,
              encrypted: true,
              uploads: [],
              error: null,
            },
          ],
        }
      }
      return { destinations: [] }
    })
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    const w = page()
    await flushPromises()
    expect(w.text()).toContain(`sha256 ${sha256.slice(0, 12)}`)
    await w.get('[aria-label="Copy artifact sha256"]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith(sha256)
  })

  it('polls backups only while a job is active', async () => {
    vi.useFakeTimers()
    let backupFetches = 0
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/backups') {
        backupFetches += 1
        return {
          backups:
            backupFetches === 1
              ? [
                  {
                    id: 'backup-1',
                    kind: 'manual',
                    status: 'running',
                    requestedAt: null,
                    finishedAt: null,
                    artifactFile: null,
                    artifactBytes: null,
                    artifactSha256: null,
                    uploads: [],
                    error: null,
                  },
                ]
              : [],
        }
      }
      return { destinations: [] }
    })
    page()
    await flushPromises()
    expect(backupFetches).toBe(1)
    await vi.advanceTimersByTimeAsync(3000)
    await flushPromises()
    expect(backupFetches).toBe(2)
    await vi.advanceTimersByTimeAsync(9000)
    await flushPromises()
    expect(backupFetches).toBe(2)
    vi.useRealTimers()
  })

  it('shows offsite destinations on their own tab from ?tab=destinations', async () => {
    route.query = { tab: 'destinations' }
    api.mockResolvedValue({ backups: [], destinations: [] })
    const w = page()
    await flushPromises()
    expect(w.text()).toContain('Offsite destinations')
    expect(w.text()).toContain('No offsite destinations')
    expect(w.find('[data-system-tab]').exists()).toBe(false)
    expect(w.find('[data-apps-tab]').exists()).toBe(false)
    expect(w.text()).not.toContain('Back up now')
  })

  it('keeps the empty destination message hidden while the first request loads', async () => {
    route.query = { tab: 'destinations' }
    const response = deferred<{ destinations: unknown[] }>()
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/backups') return { backups: [] }
      return response.promise
    })
    const w = page()
    await flushPromises()

    expect(w.find('[data-stub="UiSkeleton"]').exists()).toBe(true)
    expect(w.text()).not.toContain('No offsite destinations')
    response.resolve({ destinations: [] })
    await flushPromises()
    expect(w.text()).toContain('No offsite destinations')
  })

  it('distinguishes a destination load failure from an empty list and retries it', async () => {
    route.query = { tab: 'destinations' }
    let destinationFetches = 0
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/backups') return { backups: [] }
      destinationFetches += 1
      if (destinationFetches === 1) throw new Error('destination service unavailable')
      return { destinations: [] }
    })
    const w = page()
    await flushPromises()

    expect(w.text()).toContain('destination service unavailable')
    expect(w.text()).not.toContain('No offsite destinations')

    await w
      .findAll('button')
      .find((button) => button.text() === 'Retry')!
      .trigger('click')
    await flushPromises()
    expect(destinationFetches).toBe(2)
    expect(w.text()).toContain('No offsite destinations')
  })

  it('edits a destination in place, sending only changed fields and omitting a blank secret key', async () => {
    route.query = { tab: 'destinations' }
    const dest = {
      id: 'dest1',
      name: 'offsite',
      endpoint: 'https://acct.r2.cloudflarestorage.com',
      bucket: 'bk-backups',
      accessKey: 'AKIAFAKE',
      region: 'auto',
      prefix: 'nightly',
      enabled: true,
    }
    let current = { ...dest }
    api.mockImplementation(async (path: string, opts?: { method?: string; body?: string }) => {
      if (path === '/api/v1/backup-destinations' && opts?.method === 'PATCH') return {}
      if (path.startsWith('/api/v1/backup-destinations/') && opts?.method === 'PATCH') {
        current = { ...current, ...JSON.parse(opts.body!) }
        return { destination: current }
      }
      if (path === '/api/v1/backup-destinations') return { destinations: [current] }
      return { backups: [] }
    })
    const w = page()
    await flushPromises()
    const row = () => w.get('[data-destination-row]')
    expect(row().text()).toContain('offsite')

    const forLabel = (label: string) => w.findAll('label').find((l) => l.text() === label)!
    const field = (label: string) => w.get(`input[id="${forLabel(label).attributes('for')}"]`)
    const openEdit = async () => {
      await row()
        .findAll('button')
        .find((b) => b.text() === 'Edit')!
        .trigger('click')
      await flushPromises()
    }
    const patches = () =>
      api.mock.calls.filter((c) => c[1]?.method === 'PATCH') as Array<[string, { body: string }]>
    const submitDestForm = async (ww: ReturnType<typeof page>) => {
      await ww.get('form').trigger('submit')
    }

    // Endpoint-only edit: the blank secret key and every unchanged field are
    // omitted, so the stored secret and endpoint survive the round-trip.
    await openEdit()
    expect((field('Endpoint').element as HTMLInputElement).value).toBe(dest.endpoint)
    expect((field('Name').element as HTMLInputElement).value).toBe('offsite')
    expect((field('Access key').element as HTMLInputElement).value).toBe('AKIAFAKE')
    expect((field('Secret key').element as HTMLInputElement).value).toBe('')
    expect(field('Secret key').attributes('required')).toBeUndefined()
    expect(w.text()).toContain('Leave blank to keep the current secret key.')
    await field('Endpoint').setValue('https://other.r2.cloudflarestorage.com')
    await submitDestForm(w)
    await flushPromises()
    expect(patches()).toHaveLength(1)
    expect(patches()[0]![0]).toBe('/api/v1/backup-destinations/dest1')
    expect(JSON.parse(patches()[0]![1].body)).toEqual({
      endpoint: 'https://other.r2.cloudflarestorage.com',
    })
    expect(current.endpoint).toBe('https://other.r2.cloudflarestorage.com')
    expect(w.find('form').exists()).toBe(false)
    expect(row().text()).toContain('https://other.r2.cloudflarestorage.com')

    // Secret-only edit: a typed secret is sent, everything else omitted.
    await openEdit()
    await field('Secret key').setValue('rotated-secret')
    await submitDestForm(w)
    await flushPromises()
    expect(patches()).toHaveLength(2)
    expect(JSON.parse(patches()[1]![1].body)).toEqual({ secretKey: 'rotated-secret' })

    // Saving with no changes makes no PATCH call.
    await openEdit()
    await submitDestForm(w)
    await flushPromises()
    expect(w.text()).toContain('No changes to save.')
    expect(patches()).toHaveLength(2)
  })

  it('does not re-submit a masked legacy endpoint when editing other fields', async () => {
    route.query = { tab: 'destinations' }
    const dest = {
      id: 'dest-legacy',
      name: 'legacy',
      // The API masks userinfo in legacy endpoints; sending this value back
      // as-is would be rejected for embedding credentials.
      endpoint: 'https://***@acct.r2.cloudflarestorage.com',
      bucket: 'bk-backups',
      accessKey: 'AKIAFAKE',
      region: 'auto',
      prefix: 'nightly',
      enabled: true,
    }
    api.mockImplementation(async (path: string, opts?: { method?: string; body?: string }) => {
      if (path.startsWith('/api/v1/backup-destinations/') && opts?.method === 'PATCH') {
        return { destination: { ...dest, ...JSON.parse(opts.body!) } }
      }
      if (path === '/api/v1/backup-destinations') return { destinations: [dest] }
      return { backups: [] }
    })
    const w = page()
    await flushPromises()
    await w
      .get('[data-destination-row]')
      .findAll('button')
      .find((b) => b.text() === 'Edit')!
      .trigger('click')
    await flushPromises()
    const bucketFor = w
      .findAll('label')
      .find((l) => l.text() === 'Bucket')!
      .attributes('for')
    const bucket = w.get(`input[id="${bucketFor}"]`)
    await bucket.setValue('bk-renamed')
    await w.get('form').trigger('submit')
    await flushPromises()
    const patch = api.mock.calls.find((c) => c[1]?.method === 'PATCH') as
      [string, { body: string }] | undefined
    expect(patch).toBeDefined()
    expect(JSON.parse(patch![1].body)).toEqual({ bucket: 'bk-renamed' })
  })

  it('switches to the apps tab from ?tab=apps', async () => {
    route.query = { tab: 'apps' }
    api.mockResolvedValue({ backups: [], destinations: [] })
    const w = page()
    await flushPromises()
    expect(w.find('[data-apps-tab]').exists()).toBe(true)
    expect(w.find('[data-system-tab]').exists()).toBe(false)
    expect(w.text()).not.toContain('Back up now')
  })
})

describe('container volumes page', () => {
  const pageVolumes = [
    {
      volumeId: 'vol_pg',
      name: 'data',
      mountPath: '/var/lib/postgresql/data',
      sizeGb: 10,
      readOnly: false,
    },
    { volumeId: 'vol_x', name: 'cache', mountPath: '/cache', sizeGb: 1, readOnly: false },
  ]

  function mockVolumePage(backups: BackupableVolume[]) {
    api.mockImplementation(async (path: string, opts?: { method?: string }) => {
      if (path === '/api/v1/backups/volumes?volumeIds=vol_pg,vol_x') return listing(backups)
      if (path.endsWith('/restore-elsewhere') && opts?.method === 'POST') {
        return { migration: { migrationId: 'cmig_restore' }, recoveryPoint: null, volumes: [] }
      }
      return { volumes: pageVolumes }
    })
  }

  it('shows each volume’s backup policy and last backup with a link to Backups', async () => {
    route.params = { name: 'db' }
    route.query = { team: 'team-1' }
    api.mockImplementation(async (path: string) =>
      path === '/api/v1/backups/volumes?volumeIds=vol_pg,vol_x'
        ? listing([volume({ policy, lastBackup: backup() })])
        : {
            volumes: [
              {
                volumeId: 'vol_pg',
                name: 'data',
                mountPath: '/var/lib/postgresql/data',
                sizeGb: 10,
                readOnly: false,
              },
              { volumeId: 'vol_x', name: 'cache', mountPath: '/cache', sizeGb: 1, readOnly: false },
            ],
          }
    )
    const w = mountIt(VolumesPage)
    await flushPromises()
    const rows = w.findAll('tr[data-volume]')
    expect(rows[0]!.get('[data-backup-policy]').text()).toBe(
      'every 6h · keep 7 / 30d · stops container'
    )
    expect(rows[0]!.get('[data-backup-last]').text()).toContain('done')
    expect(rows[1]!.get('[data-backup-policy]').text()).toBe('—')
    expect(rows[1]!.get('[data-backup-last]').text()).toBe('never')
    expect(w.text()).toContain('read-only; volumes are declared when creating the app')
    expect(w.get('[data-backups-link]').attributes('href')).toBe('/backups?tab=apps')
    expect(w.find('[data-lost-restore]').exists()).toBe(false)
  })

  it('on a lost cell requires the exact oldest backup recovery point before restoring', async () => {
    route.params = { name: 'db' }
    route.query = { team: 'team-1' }
    cellRows.value = activeCellRows('LOST')
    const older = '2026-12-07T10:01:00.123Z'
    const newer = '2026-12-08T11:02:00.456Z'
    mockVolumePage([
      volume({
        volumeId: 'vol_pg',
        name: 'data',
        lastSuccessAt: older,
        lastSuccessBackup: backup({
          id: 'vbk_pg',
          volumeId: 'vol_pg',
          volumeName: 'data',
          sha256: 'b'.repeat(64),
          finishedAt: newer,
          recoveryPoint: older,
        }),
      }),
      volume({
        volumeId: 'vol_x',
        name: 'cache',
        mountPath: '/cache',
        lastSuccessAt: newer,
        lastSuccessBackup: backup({
          id: 'vbk_cache',
          volumeId: 'vol_x',
          volumeName: 'cache',
          sha256: 'c'.repeat(64),
          recoveryPoint: newer,
        }),
      }),
    ])
    const w = mountIt(VolumesPage)
    await flushPromises()

    const card = w.get('[data-lost-restore]')
    expect(card.text()).toContain('Restore on another cell')
    expect(card.text()).toContain('backup recovery point')
    expect(w.get('[data-restore-recovery-point]').text()).toBe(older)
    expect(api.mock.calls.some(([path, opts]) => path.endsWith('/restore-elsewhere') && opts)).toBe(
      false
    )

    await w.get('[data-restore-elsewhere-open]').trigger('click')
    await flushPromises()
    const target = w.get('[data-restore-target-cell]')
    expect(target.findAll('option').map((option) => option.attributes('value'))).toEqual(['cell-2'])
    const input = w.get('[data-restore-confirm-input]')
    await input.setValue(newer)
    expect(w.get('[data-restore-submit]').attributes('disabled')).toBeDefined()

    await input.setValue(older)
    expect(w.get('[data-restore-submit]').attributes('disabled')).toBeUndefined()
    await w.get('.dlg-backdrop form').trigger('submit')
    await flushPromises()
    const post = api.mock.calls.find(
      ([path, opts]) => path.endsWith('/restore-elsewhere') && opts?.method === 'POST'
    ) as [string, { body: string }] | undefined
    expect(post).toBeDefined()
    expect(post![0]).toBe('/api/v1/cells/cell-1/teams/team-1/containers/db/restore-elsewhere')
    expect(JSON.parse(post![1].body)).toEqual({
      targetCellId: 'cell-2',
      deploymentId: 'cd_dep1',
      confirmDataLossSince: older,
      backups: [
        { volumeId: 'vol_pg', backupId: 'vbk_pg', sha256: 'b'.repeat(64) },
        { volumeId: 'vol_x', backupId: 'vbk_cache', sha256: 'c'.repeat(64) },
      ],
    })
    expect(w.find('.dlg-backdrop').exists()).toBe(false)
  })

  it('shows a clear unavailable reason instead of enabling restore when a volume has no backup', async () => {
    route.params = { name: 'db' }
    route.query = { team: 'team-1' }
    cellRows.value = activeCellRows('LOST')
    mockVolumePage([
      volume({
        volumeId: 'vol_pg',
        name: 'data',
        lastSuccessAt: '2026-12-07T10:01:00.000Z',
        lastSuccessBackup: backup({ id: 'vbk_pg', volumeId: 'vol_pg' }),
      }),
      volume({ volumeId: 'vol_x', name: 'cache', mountPath: '/cache', lastSuccessAt: null }),
    ])
    const w = mountIt(VolumesPage)
    await flushPromises()

    expect(w.get('[data-restore-unavailable]').text()).toContain(
      'every volume needs a completed backup'
    )
    expect(w.text()).toContain('no completed backup')
    expect(w.get('[data-restore-elsewhere-open]').attributes('disabled')).toBeDefined()
    expect(api.mock.calls.some(([path, opts]) => path.endsWith('/restore-elsewhere') && opts)).toBe(
      false
    )
  })

  it('surfaces conservative capture bounds on legacy or online backups', async () => {
    route.params = { name: 'db' }
    route.query = { team: 'team-1' }
    cellRows.value = activeCellRows('LOST')
    const point = '2026-12-07T10:00:00.000Z'
    mockVolumePage([
      volume({
        volumeId: 'vol_pg',
        name: 'data',
        lastSuccessAt: '2026-12-07T10:01:00.000Z',
        lastSuccessBackup: backup({
          id: 'vbk_legacy',
          volumeId: 'vol_pg',
          recoveryPoint: point,
          recoveryPointBasis: 'legacy-bound',
          recoveryPointUncertain: true,
          capturedAt: null,
          capturedUntil: null,
          captureConsistency: null,
        }),
      }),
      volume({
        volumeId: 'vol_x',
        name: 'cache',
        mountPath: '/cache',
        lastSuccessAt: '2026-12-07T10:05:00.000Z',
        lastSuccessBackup: backup({
          id: 'vbk_cache2',
          volumeId: 'vol_x',
          volumeName: 'cache',
          recoveryPoint: '2026-12-07T10:05:00.000Z',
        }),
      }),
    ])
    const w = mountIt(VolumesPage)
    await flushPromises()
    expect(w.get('[data-restore-recovery-point]').text()).toBe(point)
    expect(w.find('[data-restore-entry-uncertain]').exists()).toBe(true)
    expect(w.get('[data-restore-uncertain-note]').text()).toContain('conservative lower bound')
  })

  it('batches exact backup lookups for apps with more than 200 volumes', async () => {
    route.params = { name: 'db' }
    route.query = { team: 'team-1' }
    const manyVolumes = Array.from({ length: 201 }, (_, i) => ({
      volumeId: `vol_${String(i).padStart(3, '0')}`,
      name: `v${i}`,
      mountPath: `/v/${i}`,
      sizeGb: 1,
      readOnly: false,
    }))
    api.mockImplementation(async (path: string) => {
      if (path === '/api/v1/backups/volumes?volumeIds=vol_200')
        return listing([volume({ volumeId: 'vol_200', name: 'v200', policy })])
      if (path.startsWith('/api/v1/backups/volumes?volumeIds='))
        return listing([volume({ volumeId: 'vol_000', name: 'v0', policy })])
      return { volumes: manyVolumes }
    })
    const w = mountIt(VolumesPage)
    await flushPromises()

    const lookups = api.mock.calls
      .map(([path]) => String(path))
      .filter((path) => path.startsWith('/api/v1/backups/volumes?volumeIds='))
    expect(lookups).toHaveLength(2)
    expect(lookups[0]).toBe(
      `/api/v1/backups/volumes?volumeIds=${manyVolumes
        .slice(0, 200)
        .map((v) => v.volumeId)
        .join(',')}`
    )
    expect(lookups[1]).toBe('/api/v1/backups/volumes?volumeIds=vol_200')
    const rows = w.findAll('tr[data-volume]')
    expect(rows).toHaveLength(201)
    expect(rows[0]!.get('[data-backup-policy]').text()).toContain('every 6h')
    expect(rows[200]!.get('[data-backup-policy]').text()).toContain('every 6h')
  })
})
