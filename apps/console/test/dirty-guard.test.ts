import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, nextTick, ref } from 'vue'
import DirtyGuardDialog from '~/components/DirtyGuardDialog.vue'
import TopBar from '~/components/shell/TopBar.vue'
import UiButton from '~/components/ui/Button.vue'
import {
  answerDirtyDiscard,
  confirmDirtyDiscard,
  dirtyGuardActive,
  dirtyGuardConfirmOpen,
  isHashOnlyNavigation,
  useDirtyGuard,
} from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import { en } from '~/locales/en'
import { zhCN } from '~/locales/zh-CN'

const routerPush = vi.hoisted(() => vi.fn())
vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-router')>()
  return {
    ...actual,
    useRouter: () => ({
      push: routerPush,
      replace: vi.fn(),
      currentRoute: ref({ path: '/', meta: {} }),
    }),
  }
})

const wrappers: { unmount: () => void }[] = []

function dispatchBeforeUnload() {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event
}

function DirtyHost(dirty = ref(false), options?: { contextSensitive?: boolean }) {
  return defineComponent({
    setup() {
      useDirtyGuard(dirty, options)
      return () => null
    },
  })
}

function mountDirtyHost(dirty = ref(false), options?: { contextSensitive?: boolean }) {
  const wrapper = mount(DirtyHost(dirty, options), { attachTo: document.body })
  wrappers.push(wrapper)
  return { wrapper, dirty }
}

function mountGuardDialog() {
  const wrapper = mount(DirtyGuardDialog, {
    attachTo: document.body,
    global: { components: { UiButton }, stubs: { teleport: true } },
  })
  wrappers.push(wrapper)
  return wrapper
}

function alertDialogText() {
  return document.body.querySelector('[role="alertdialog"]')?.textContent ?? ''
}

function dialogButton(text: string) {
  return Array.from(document.body.querySelectorAll('[role="alertdialog"] button')).find(
    (button) => button.textContent === text
  ) as HTMLButtonElement | undefined
}

afterEach(() => {
  answerDirtyDiscard(false)
  while (wrappers.length) wrappers.pop()!.unmount()
  document.body.innerHTML = ''
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('useDirtyGuard', () => {
  it('arms beforeunload only while registered work is dirty', async () => {
    const { wrapper, dirty } = mountDirtyHost()
    expect(dirtyGuardActive.value).toBe(false)
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)

    dirty.value = true
    await nextTick()
    expect(dirtyGuardActive.value).toBe(true)
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true)

    dirty.value = false
    await nextTick()
    expect(dirtyGuardActive.value).toBe(false)
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)

    dirty.value = true
    await nextTick()
    wrapper.unmount()
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)
  })

  it('never prompts while clean', async () => {
    mountGuardDialog()
    await expect(confirmDirtyDiscard()).resolves.toBe(true)
    await flushPromises()
    expect(dirtyGuardConfirmOpen.value).toBe(false)
    expect(alertDialogText()).toBe('')
  })

  it('uses one localized alert dialog for cancellation and confirmation', async () => {
    mountGuardDialog()
    const { dirty } = mountDirtyHost(ref(true))
    await nextTick()

    const cancelled = confirmDirtyDiscard()
    await flushPromises()
    expect(dirtyGuardConfirmOpen.value).toBe(true)
    expect(alertDialogText()).toContain(en['common.discardUnsavedTitle'])
    expect(alertDialogText()).toContain(en['dirtyGuard.discardChanges'])
    dialogButton('Cancel')?.click()
    await expect(cancelled).resolves.toBe(false)
    expect(dirty.value).toBe(true)
    expect(dirtyGuardConfirmOpen.value).toBe(false)

    useI18n().setLocale('zh-CN')
    const confirmed = confirmDirtyDiscard()
    await flushPromises()
    expect(alertDialogText()).toContain(zhCN['dirtyGuard.discardChanges'])
    dialogButton(zhCN['common.discard'])?.click()
    await expect(confirmed).resolves.toBe(true)
    expect(dirtyGuardConfirmOpen.value).toBe(false)
  })

  it('shares one prompt between concurrent discard checks', async () => {
    mountGuardDialog()
    mountDirtyHost(ref(true))
    await nextTick()

    const first = confirmDirtyDiscard()
    const second = confirmDirtyDiscard()
    await flushPromises()
    expect(document.body.querySelectorAll('[role="alertdialog"]')).toHaveLength(1)
    dialogButton('Discard')?.click()
    await expect(first).resolves.toBe(true)
    await expect(second).resolves.toBe(true)
  })

  it('only uses context-sensitive dirty state for team and cell switches', async () => {
    mountGuardDialog()
    mountDirtyHost(ref(true), { contextSensitive: false })
    await nextTick()

    await expect(confirmDirtyDiscard({ contextSwitch: true })).resolves.toBe(true)
    await flushPromises()
    expect(dirtyGuardConfirmOpen.value).toBe(false)

    const navigation = confirmDirtyDiscard()
    await flushPromises()
    expect(alertDialogText()).toContain(en['dirtyGuard.discardChanges'])
    dialogButton('Cancel')?.click()
    await expect(navigation).resolves.toBe(false)
  })

  it('identifies hash-only navigation as state-preserving', () => {
    const from = { path: '/workers/app', hash: '#one', query: { team: 'team-1' } }
    expect(isHashOnlyNavigation({ ...from, hash: '#two' }, from)).toBe(true)
    expect(
      isHashOnlyNavigation(
        { ...from, hash: '#two', query: { team: 'team-1', view: 'a' } },
        { ...from, query: { view: 'a', team: 'team-1' } }
      )
    ).toBe(true)
    expect(isHashOnlyNavigation({ ...from, query: { team: 'team-2' } }, from)).toBe(false)
    expect(isHashOnlyNavigation({ ...from, path: '/workers/other' }, from)).toBe(false)
  })
})

describe('dirty route middleware', () => {
  it('cancels or allows in-app navigation through the shared confirmation', async () => {
    vi.stubGlobal('defineNuxtRouteMiddleware', (middleware: unknown) => middleware)
    const { default: middleware } = await import('~/middleware/dirty-guard.global')
    mountGuardDialog()
    const from = { path: '/workers/app', hash: '', query: { team: 'team-1' } }
    const leaving = { path: '/workers', hash: '', query: {} }

    await expect(middleware(leaving, from)).resolves.toBeUndefined()
    expect(dirtyGuardConfirmOpen.value).toBe(false)

    mountDirtyHost(ref(true))
    await nextTick()
    const cancelled = middleware(leaving, from)
    await flushPromises()
    expect(alertDialogText()).toContain(en['dirtyGuard.discardChanges'])
    dialogButton('Cancel')?.click()
    await expect(cancelled).resolves.toBe(false)

    await expect(middleware({ ...from, hash: '#settings' }, from)).resolves.toBeUndefined()
    expect(dirtyGuardConfirmOpen.value).toBe(false)

    const confirmed = middleware(leaving, from)
    await flushPromises()
    dialogButton('Discard')?.click()
    await expect(confirmed).resolves.toBeUndefined()
  })

  it('only prompts on same-page query moves for query-sensitive state', async () => {
    vi.stubGlobal('defineNuxtRouteMiddleware', (middleware: unknown) => middleware)
    const { default: middleware } = await import('~/middleware/dirty-guard.global')
    mountGuardDialog()
    const from = { path: '/d1/db', hash: '', query: { tab: 'console' } }
    const tabSwitch = { path: '/d1/db', hash: '', query: { tab: 'tables' } }

    // Page-level input (the SQL console) survives a tab switch: no prompt.
    mountDirtyHost(ref(true), { querySensitive: false })
    await nextTick()
    await expect(middleware(tabSwitch, from)).resolves.toBeUndefined()
    expect(dirtyGuardConfirmOpen.value).toBe(false)

    // A query-driven reset (the insert panel) is still protected in-page.
    const querySensitive = ref(true)
    mountDirtyHost(querySensitive)
    await nextTick()
    const blocked = middleware(tabSwitch, from)
    await flushPromises()
    expect(alertDialogText()).toContain(en['dirtyGuard.discardChanges'])
    dialogButton('Cancel')?.click()
    await expect(blocked).resolves.toBe(false)

    // Leaving the page entirely still prompts for page-level input too.
    querySensitive.value = false
    await nextTick()
    const leaving = middleware({ path: '/d1', hash: '', query: {} }, from)
    await flushPromises()
    expect(alertDialogText()).toContain(en['dirtyGuard.discardChanges'])
    dialogButton('Discard')?.click()
    await expect(leaving).resolves.toBeUndefined()
  })
})

describe('dirty guard in the shell context selectors', () => {
  const cells = ref([
    { cellId: 'cell-1', status: 'ACTIVE' },
    { cellId: 'cell-2', status: 'ACTIVE' },
  ])
  const teams = ref([
    { teamId: 'team-1', name: 'Team 1' },
    { teamId: 'team-2', name: 'Team 2' },
  ])
  const cellId = ref<string | null>('cell-1')
  const teamId = ref<string | null>('team-1')
  const activeCell = computed(() => cellId.value ?? cells.value[0]?.cellId ?? '')
  const activeTeam = computed(() => teamId.value ?? teams.value[0]?.teamId ?? '')

  beforeEach(() => {
    cells.value = [
      { cellId: 'cell-1', status: 'ACTIVE' },
      { cellId: 'cell-2', status: 'ACTIVE' },
    ]
    teams.value = [
      { teamId: 'team-1', name: 'Team 1' },
      { teamId: 'team-2', name: 'Team 2' },
    ]
    cellId.value = 'cell-1'
    teamId.value = 'team-1'
    vi.stubGlobal('useCellSelection', () => ({
      cells,
      cellId,
      activeCell,
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }))
    vi.stubGlobal('useTeamSelection', () => ({
      teams,
      teamId,
      activeTeam,
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }))
    vi.stubGlobal('useConsoleAuth', () => ({
      principal: ref(null),
      legacyBasicAuth: ref(false),
      refresh: vi.fn(),
      signOut: vi.fn(),
    }))
    vi.stubGlobal('useToasts', () => ({ err: vi.fn() }))
    vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
    vi.stubGlobal('useTheme', () => ({ theme: ref('light'), toggleTheme: vi.fn() }))
    vi.stubGlobal(
      'consoleApi',
      vi.fn(async () => ({ workers: [] }))
    )
  })

  function mountShellWithDirtyWork(dirty = ref(true), options?: { contextSensitive?: boolean }) {
    const Host = defineComponent({
      components: { TopBar },
      setup() {
        useDirtyGuard(dirty, options)
      },
      template: '<TopBar :crumbs="[]" />',
    })
    mountGuardDialog()
    const wrapper = mount(Host, {
      attachTo: document.body,
      global: { components: { UiButton }, stubs: { teleport: true } },
    })
    wrappers.push(wrapper)
    return { wrapper, dirty }
  }

  it('keeps team and cell selections unchanged when the discard confirmation is cancelled', async () => {
    const { wrapper } = mountShellWithDirtyWork()
    await flushPromises()

    const teamSelect = wrapper.get('select[aria-label="Team"]')
    await teamSelect.setValue('team-2')
    await flushPromises()
    expect(alertDialogText()).toContain(en['dirtyGuard.discardChanges'])
    dialogButton('Cancel')?.click()
    await flushPromises()
    expect(teamId.value).toBe('team-1')
    expect((teamSelect.element as HTMLSelectElement).value).toBe('team-1')

    const cellSelect = wrapper.get('select[aria-label="Cell"]')
    await cellSelect.setValue('cell-2')
    await flushPromises()
    dialogButton('Cancel')?.click()
    await flushPromises()
    expect(cellId.value).toBe('cell-1')
    expect((cellSelect.element as HTMLSelectElement).value).toBe('cell-1')

    await teamSelect.setValue('team-2')
    await flushPromises()
    dialogButton('Discard')?.click()
    await flushPromises()
    expect(teamId.value).toBe('team-2')

    await cellSelect.setValue('cell-2')
    await flushPromises()
    dialogButton('Discard')?.click()
    await flushPromises()
    expect(cellId.value).toBe('cell-2')
  })

  it('does not apply a deferred selection whose option disappeared before confirmation', async () => {
    const { wrapper } = mountShellWithDirtyWork()
    await flushPromises()

    await wrapper.get('select[aria-label="Team"]').setValue('team-2')
    await flushPromises()
    teams.value = teams.value.filter((team) => team.teamId !== 'team-2')
    await flushPromises()
    dialogButton('Discard')?.click()
    await flushPromises()

    expect(teamId.value).toBe('team-1')
  })

  it('does not prompt a context switch for dirty state that survives the switch', async () => {
    const { wrapper } = mountShellWithDirtyWork(ref(true), { contextSensitive: false })
    await flushPromises()

    await wrapper.get('select[aria-label="Team"]').setValue('team-2')
    await flushPromises()
    expect(dirtyGuardConfirmOpen.value).toBe(false)
    expect(teamId.value).toBe('team-2')
    expect(dirtyGuardActive.value).toBe(true)
  })

  it('does not prompt for a clean page or when the effective context is unchanged', async () => {
    const clean = mountDirtyHost(ref(false))
    const { wrapper } = mountShellWithDirtyWork(ref(false))
    await flushPromises()

    await wrapper.get('select[aria-label="Team"]').setValue('team-2')
    expect(dirtyGuardConfirmOpen.value).toBe(false)
    expect(teamId.value).toBe('team-2')

    teamId.value = null
    await nextTick()
    const select = wrapper.get('select[aria-label="Team"]')
    clean.dirty.value = true
    await nextTick()
    await select.setValue('team-1')
    await flushPromises()
    // team-1 is already the effective fallback team; writing the explicit
    // cookie is not a context switch and must not prompt.
    expect(dirtyGuardConfirmOpen.value).toBe(false)
  })
})
