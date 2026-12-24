import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DoPreDeploySnapshots from '~/components/DoPreDeploySnapshots.vue'
import Dialog from '~/components/ui/Dialog.vue'
import Icon from '~/components/ui/Icon.vue'
import Button from '~/components/ui/Button.vue'
import Num from '~/components/ui/Num.vue'
import Skeleton from '~/components/ui/Skeleton.vue'
import SkeletonRows from '~/components/ui/SkeletonRows.vue'
import Banner from '~/components/ui/Banner.vue'
import KeyValueRow from '~/components/ui/KeyValueRow.vue'
import I18nText from '~/components/I18nText.vue'
import { useI18n } from '~/composables/useI18n'

const api = vi.fn()
const opWait = vi.fn()
const toastOk = vi.fn()
const toastErr = vi.fn()

const snapshot = {
  epoch: 7,
  seq: 42,
  manifest: 'do/' + 'a'.repeat(64) + '/7/snap-42.json',
  files: 3,
  bytes: 4096,
  snapshotAtMs: 1_700_000_000_000,
  pinnedAtMs: 1_700_000_001_000,
  expiresAtMs: 1_700_086_401_000,
  replacedVersion: 'version-old',
  version: 'version-new',
  writesLostMs: 65_000,
  writesLostMsAtMs: 1_700_000_065_000,
}
const confirmation = {
  confirmationRequired: true,
  writesLostMs: 65_000,
  snapshotAtMs: snapshot.snapshotAtMs,
  replacedVersion: snapshot.replacedVersion,
  version: snapshot.version,
}
const restored = {
  epoch: snapshot.epoch,
  seq: snapshot.seq,
  manifest: snapshot.manifest,
  writesLostMs: 65_001,
  replacedVersion: snapshot.replacedVersion,
  version: snapshot.version,
  fencedEpoch: 7,
  resumedEpoch: 8,
  backupKept: true,
}

const props = {
  cell: 'cell-1',
  team: 'team-1',
  worker: 'api',
  className: 'Counter',
  supported: true as boolean | null,
}
const base = '/api/v1/cells/cell-1/teams/team-1/workers/api/durable-object-classes/Counter'

function mountIt(supported: boolean | null = true) {
  return mount(DoPreDeploySnapshots, {
    props: { ...props, supported },
    global: {
      components: {
        UiDialog: Dialog,
        UiIcon: Icon,
        UiButton: Button,
        UiNum: Num,
        UiSkeleton: Skeleton,
        UiSkeletonRows: SkeletonRows,
        UiBanner: Banner,
        UiKeyValueRow: KeyValueRow,
        I18nText,
      },
      stubs: { teleport: true },
    },
  })
}

function mockHappyOps() {
  api.mockImplementation(async (path: string, options: { body?: { confirm?: boolean } } = {}) => {
    if (path === `${base}/pre-deploy-snapshots`) return { opId: 'list-op' }
    if (path === `${base}/pre-deploy-restore`)
      return { opId: options.body?.confirm === true ? 'confirm-op' : 'estimate-op' }
    throw new Error(`unexpected path ${path}`)
  })
  opWait.mockImplementation(async (_cell: string, opId: string) => {
    if (opId === 'list-op') return { id: opId, status: 'DONE', result: { snapshots: [snapshot] } }
    if (opId === 'estimate-op') return { id: opId, status: 'DONE', result: confirmation }
    if (opId === 'confirm-op') return { id: opId, status: 'DONE', result: restored }
    throw new Error(`unexpected op ${opId}`)
  })
}

beforeEach(() => {
  useI18n().setLocale('en')
  api.mockReset()
  opWait.mockReset()
  toastOk.mockReset()
  toastErr.mockReset()
  vi.stubGlobal('consoleApi', api)
  vi.stubGlobal('waitForOp', opWait)
  vi.stubGlobal('useToasts', () => ({ ok: toastOk, err: toastErr }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  useI18n().setLocale('en')
})

describe('DoPreDeploySnapshots', () => {
  it('submits the list op on a capable cell and renders the validated snapshots', async () => {
    mockHappyOps()
    const wrapper = mountIt()
    await flushPromises()

    expect(api).toHaveBeenCalledWith(`${base}/pre-deploy-snapshots`, {
      method: 'POST',
      body: {},
    })
    expect(opWait).toHaveBeenCalledWith('cell-1', 'list-op', 20_000)
    expect(wrapper.text()).toContain('2023-11-14 22:13:20 UTC')
    expect(wrapper.text()).toContain('7 / 42')
    expect(wrapper.text()).toContain('version-old')
    expect(wrapper.text()).toContain('version-new')
    expect(wrapper.text()).toContain('1.1 min')
    expect(
      wrapper.find('td[title="Write-loss estimate observed at 2023-11-14 22:14:25 UTC"]').exists()
    ).toBe(true)
  })

  it('does not submit an op while the capability is unknown or absent', async () => {
    mockHappyOps()
    const loading = mountIt(null)
    await flushPromises()
    expect(api).not.toHaveBeenCalled()
    expect(loading.text()).toContain('Checking cell capability')
    loading.unmount()

    const unsupported = mountIt(false)
    await flushPromises()
    expect(api).not.toHaveBeenCalled()
    expect(unsupported.text()).toContain('not available on this cell')
  })

  it('runs the estimate first, then the typed confirmed restore', async () => {
    mockHappyOps()
    const wrapper = mountIt()
    await flushPromises()
    api.mockClear()

    await wrapper.get('[data-test="do-pre-deploy-restore-7-42"]').trigger('click')
    await flushPromises()

    expect(api).toHaveBeenCalledWith(`${base}/pre-deploy-restore`, {
      method: 'POST',
      body: { epoch: 7, seq: 42 },
    })
    expect(wrapper.text()).toContain('Writes after that time are discarded')
    expect(wrapper.get('[data-test="do-pre-deploy-dialog"]').text()).toContain('7 / 42')
    expect(wrapper.text()).toContain('1.1 min (65000 ms)')
    const submit = wrapper.get('[data-test="do-pre-deploy-confirm-submit"]')
    expect(submit.attributes('disabled')).toBeDefined()

    await wrapper.get('[data-test="do-pre-deploy-confirm-name"]').setValue('Counter')
    await wrapper.get('[data-test="do-pre-deploy-dialog"]').trigger('submit')
    await flushPromises()

    expect(api).toHaveBeenCalledWith(`${base}/pre-deploy-restore`, {
      method: 'POST',
      body: { epoch: 7, seq: 42, confirm: true },
    })
    expect(wrapper.emitted('restored')).toHaveLength(1)
    expect(toastOk).toHaveBeenCalledWith('Durable Object snapshot restored')
    expect(wrapper.find('[data-test="do-pre-deploy-restored"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Snapshot 7 / 42 was restored')
    // A successful restore refreshes the active snapshot list.
    expect(api).toHaveBeenCalledWith(`${base}/pre-deploy-snapshots`, {
      method: 'POST',
      body: {},
    })
  })

  it('warns when the restore receipt has no resumed placement epoch', async () => {
    mockHappyOps()
    opWait.mockImplementation(async (_cell: string, opId: string) => {
      if (opId === 'list-op') return { id: opId, status: 'DONE', result: { snapshots: [snapshot] } }
      if (opId === 'estimate-op') return { id: opId, status: 'DONE', result: confirmation }
      if (opId === 'confirm-op') {
        const withoutResume = { ...restored } as Record<string, unknown>
        delete withoutResume.resumedEpoch
        return { id: opId, status: 'DONE', result: withoutResume }
      }
      throw new Error(`unexpected op ${opId}`)
    })
    const wrapper = mountIt()
    await flushPromises()

    await wrapper.get('[data-test="do-pre-deploy-restore-7-42"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="do-pre-deploy-confirm-name"]').setValue('Counter')
    await wrapper.get('[data-test="do-pre-deploy-dialog"]').trigger('submit')
    await flushPromises()

    expect(wrapper.find('[data-test="do-pre-deploy-restored"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="do-pre-deploy-not-resumed"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('did not resume under a new placement epoch')
  })

  it('warns when the restore receipt says the replaced generation was not kept', async () => {
    mockHappyOps()
    opWait.mockImplementation(async (_cell: string, opId: string) => {
      if (opId === 'list-op') return { id: opId, status: 'DONE', result: { snapshots: [snapshot] } }
      if (opId === 'estimate-op') return { id: opId, status: 'DONE', result: confirmation }
      if (opId === 'confirm-op')
        return { id: opId, status: 'DONE', result: { ...restored, backupKept: false } }
      throw new Error(`unexpected op ${opId}`)
    })
    const wrapper = mountIt()
    await flushPromises()

    await wrapper.get('[data-test="do-pre-deploy-restore-7-42"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="do-pre-deploy-confirm-name"]').setValue('Counter')
    await wrapper.get('[data-test="do-pre-deploy-dialog"]').trigger('submit')
    await flushPromises()

    expect(wrapper.find('[data-test="do-pre-deploy-restored"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="do-pre-deploy-backup-not-kept"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('could not keep the replaced generation')
  })

  it('rejects an estimate that does not describe the selected pin', async () => {
    mockHappyOps()
    opWait.mockImplementation(async (_cell: string, opId: string) => {
      if (opId === 'list-op') return { id: opId, status: 'DONE', result: { snapshots: [snapshot] } }
      if (opId === 'estimate-op')
        return {
          id: opId,
          status: 'DONE',
          result: { ...confirmation, snapshotAtMs: confirmation.snapshotAtMs + 1 },
        }
      throw new Error(`unexpected op ${opId}`)
    })
    const wrapper = mountIt()
    await flushPromises()

    await wrapper.get('[data-test="do-pre-deploy-restore-7-42"]').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain(
      'The cell reported success without a valid write-loss estimate.'
    )
    expect(wrapper.text()).not.toContain('1.1 min (65000 ms)')
    expect(
      wrapper.get('[data-test="do-pre-deploy-confirm-submit"]').attributes('disabled')
    ).toBeDefined()
  })

  it('does not present a restore receipt for different pin metadata as success', async () => {
    mockHappyOps()
    opWait.mockImplementation(async (_cell: string, opId: string) => {
      if (opId === 'list-op') return { id: opId, status: 'DONE', result: { snapshots: [snapshot] } }
      if (opId === 'estimate-op') return { id: opId, status: 'DONE', result: confirmation }
      if (opId === 'confirm-op')
        return { id: opId, status: 'DONE', result: { ...restored, manifest: 'do/other.json' } }
      throw new Error(`unexpected op ${opId}`)
    })
    const wrapper = mountIt()
    await flushPromises()

    await wrapper.get('[data-test="do-pre-deploy-restore-7-42"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="do-pre-deploy-confirm-name"]').setValue('Counter')
    await wrapper.get('[data-test="do-pre-deploy-dialog"]').trigger('submit')
    await flushPromises()

    expect(wrapper.text()).toContain('The cell reported success without a valid restore receipt.')
    expect(wrapper.find('[data-test="do-pre-deploy-check-restore"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="do-pre-deploy-restored"]').exists()).toBe(false)
    expect(wrapper.emitted('restored')).toBeUndefined()
    expect(toastOk).not.toHaveBeenCalled()
  })

  it('keeps a failed confirmed restore in the dialog instead of presenting it as success', async () => {
    mockHappyOps()
    opWait.mockImplementation(async (_cell: string, opId: string) => {
      if (opId === 'list-op') return { id: opId, status: 'DONE', result: { snapshots: [snapshot] } }
      if (opId === 'estimate-op') return { id: opId, status: 'DONE', result: confirmation }
      if (opId === 'confirm-op')
        return { id: opId, status: 'FAILED', error: 'pinned snapshot expired' }
      throw new Error(`unexpected op ${opId}`)
    })
    const wrapper = mountIt()
    await flushPromises()

    await wrapper.get('[data-test="do-pre-deploy-restore-7-42"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="do-pre-deploy-confirm-name"]').setValue('Counter')
    await wrapper.get('[data-test="do-pre-deploy-dialog"]').trigger('submit')
    await flushPromises()

    expect(wrapper.text()).toContain('pinned snapshot expired')
    expect(wrapper.text()).toContain('Inspect the cell before retrying')
    expect(wrapper.find('[data-test="do-pre-deploy-dialog"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="do-pre-deploy-restored"]').exists()).toBe(false)
    expect(wrapper.emitted('restored')).toBeUndefined()
    expect(toastOk).not.toHaveBeenCalled()
  })

  it('does not invite a duplicate when polling the confirmed outcome fails', async () => {
    mockHappyOps()
    let confirmPolls = 0
    opWait.mockImplementation(async (_cell: string, opId: string) => {
      if (opId === 'list-op') return { id: opId, status: 'DONE', result: { snapshots: [snapshot] } }
      if (opId === 'estimate-op') return { id: opId, status: 'DONE', result: confirmation }
      if (opId === 'confirm-op') {
        confirmPolls += 1
        if (confirmPolls === 1) throw new Error('plane unreachable')
        return { id: opId, status: 'DONE', result: restored }
      }
      throw new Error(`unexpected op ${opId}`)
    })
    const wrapper = mountIt()
    await flushPromises()

    await wrapper.get('[data-test="do-pre-deploy-restore-7-42"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="do-pre-deploy-confirm-name"]').setValue('Counter')
    await wrapper.get('[data-test="do-pre-deploy-dialog"]').trigger('submit')
    await flushPromises()

    expect(wrapper.text()).toContain('outcome is unknown')
    expect(
      wrapper.get('[data-test="do-pre-deploy-confirm-submit"]').attributes('disabled')
    ).toBeDefined()
    expect(
      api.mock.calls.filter(
        ([path, options]) =>
          path === `${base}/pre-deploy-restore` &&
          (options as { body?: { confirm?: boolean } }).body?.confirm === true
      )
    ).toHaveLength(1)

    await wrapper.get('[data-test="do-pre-deploy-check-restore"]').trigger('click')
    await flushPromises()

    expect(wrapper.emitted('restored')).toHaveLength(1)
    expect(wrapper.find('[data-test="do-pre-deploy-restored"]').exists()).toBe(true)
  })

  it('does not attribute a late restore receipt after the class target changes', async () => {
    mockHappyOps()
    let finishConfirm!: (value: { id: string; status: string; result: typeof restored }) => void
    const confirmOutcome = new Promise<{ id: string; status: string; result: typeof restored }>(
      (resolve) => {
        finishConfirm = resolve
      }
    )
    opWait.mockImplementation(async (_cell: string, opId: string) => {
      if (opId === 'list-op') return { id: opId, status: 'DONE', result: { snapshots: [snapshot] } }
      if (opId === 'estimate-op') return { id: opId, status: 'DONE', result: confirmation }
      if (opId === 'confirm-op') return confirmOutcome
      throw new Error(`unexpected op ${opId}`)
    })
    const wrapper = mountIt()
    await flushPromises()

    await wrapper.get('[data-test="do-pre-deploy-restore-7-42"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="do-pre-deploy-confirm-name"]').setValue('Counter')
    await wrapper.get('[data-test="do-pre-deploy-dialog"]').trigger('submit')
    await flushPromises()
    expect(opWait).toHaveBeenCalledWith('cell-1', 'confirm-op', 60_000)

    await wrapper.setProps({ className: 'OtherCounter' })
    finishConfirm({ id: 'confirm-op', status: 'DONE', result: restored })
    await flushPromises()

    expect(wrapper.emitted('restored')).toBeUndefined()
    expect(toastOk).not.toHaveBeenCalled()
    expect(wrapper.find('[data-test="do-pre-deploy-restored"]').exists()).toBe(false)
  })

  it('does not invite a duplicate while a confirmed restore is still pending', async () => {
    mockHappyOps()
    let confirmPolls = 0
    opWait.mockImplementation(async (_cell: string, opId: string) => {
      if (opId === 'list-op') return { id: opId, status: 'DONE', result: { snapshots: [snapshot] } }
      if (opId === 'estimate-op') return { id: opId, status: 'DONE', result: confirmation }
      if (opId === 'confirm-op') {
        confirmPolls += 1
        return confirmPolls === 1
          ? { id: opId, status: 'PENDING' }
          : { id: opId, status: 'DONE', result: restored }
      }
      throw new Error(`unexpected op ${opId}`)
    })
    const wrapper = mountIt()
    await flushPromises()

    await wrapper.get('[data-test="do-pre-deploy-restore-7-42"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="do-pre-deploy-confirm-name"]').setValue('Counter')
    await wrapper.get('[data-test="do-pre-deploy-dialog"]').trigger('submit')
    await flushPromises()

    expect(wrapper.text()).toContain('Do not submit it again')
    expect(
      wrapper.get('[data-test="do-pre-deploy-confirm-submit"]').attributes('disabled')
    ).toBeDefined()
    expect(
      api.mock.calls.filter(
        ([path, options]) =>
          path === `${base}/pre-deploy-restore` &&
          (options as { body?: { confirm?: boolean } }).body?.confirm === true
      )
    ).toHaveLength(1)

    await wrapper.get('[data-test="do-pre-deploy-check-restore"]').trigger('click')
    await flushPromises()

    expect(opWait).toHaveBeenCalledWith('cell-1', 'confirm-op', 15_000)
    expect(wrapper.emitted('restored')).toHaveLength(1)
    expect(wrapper.find('[data-test="do-pre-deploy-restored"]').exists()).toBe(true)
  })
})
