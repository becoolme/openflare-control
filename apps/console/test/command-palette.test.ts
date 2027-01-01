import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import TopBar from '~/components/shell/TopBar.vue'
import { useI18n } from '~/composables/useI18n'
import {
  PALETTE_PAGES,
  paletteScore,
  paletteTerms,
  rankMatches,
  suggestedPages,
  visibleCommands,
  visiblePages,
  type PaletteAccess,
} from '~/utils/palette'
import { NAV_GROUPS, NAV_SETTINGS } from '~/utils/nav'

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

const access = (overrides: Partial<PaletteAccess> = {}): PaletteAccess => ({
  featureOn: () => true,
  routeFeatures: () => [],
  admin: false,
  principal: true,
  ...overrides,
})

describe('palette catalog', () => {
  it('lists every side-navigation page so new entries are searchable', () => {
    const targets = PALETTE_PAGES.map((page) => page.to)
    for (const group of NAV_GROUPS)
      for (const item of group.items) expect(targets).toContain(item.to)
    for (const item of NAV_SETTINGS) expect(targets).toContain(item.to)
    expect(targets).toContain('/settings?tab=team')
    expect(new Set(targets).size).toBe(targets.length)
  })

  it('keeps admin pages and commands from members', () => {
    const memberPages = visiblePages(access()).map((page) => page.to)
    expect(memberPages).not.toContain('/audit')
    expect(memberPages).toContain('/workers')
    expect(visiblePages(access({ admin: true })).map((page) => page.to)).toContain('/audit')
    const memberCommands = visibleCommands(access()).map((command) => command.id)
    expect(memberCommands).not.toContain('checkUpdates')
    expect(memberCommands).toContain('signOut')
    expect(visibleCommands(access({ principal: false })).map((c) => c.id)).not.toContain('signOut')
  })

  it('drops entries whose feature or route feature is off', () => {
    const off = access({ featureOn: (id) => id !== 'apps' })
    expect(visiblePages(off).map((page) => page.to)).not.toContain('/apps')
    expect(visibleCommands(off).map((command) => command.id)).not.toContain('deployApp')
    const routeOff = access({
      featureOn: (id) => id !== 'queues',
      routeFeatures: (path) => (path === '/queues' ? ['queues'] : []),
    })
    expect(visiblePages(routeOff).map((page) => page.to)).not.toContain('/queues')
  })

  it('matches every term and ranks prefix matches first', () => {
    expect(paletteTerms('  Edge   RULES ')).toEqual(['edge', 'rules'])
    expect(paletteScore(['r2'], 'R2 Object Storage')).toBe(2)
    expect(paletteScore(['bucket'], 'R2 Object Storage', 'bucket object')).toBe(1)
    expect(paletteScore(['bucket', 'kv'], 'R2 Object Storage', 'bucket')).toBe(0)
    const ranked = rankMatches(['Live tail', 'Logs', 'Audit log'], ['log'], (label) => ({
      label,
    }))
    expect(ranked).toEqual(['Logs', 'Audit log'])
  })

  it('suggests related pages before the defaults on a dead end', () => {
    const pages = visiblePages(access())
    const label = (page: (typeof pages)[number]) => page.id
    expect(suggestedPages('/kv/missing', pages, label).map((p) => p.to)[0]).toBe('/kv')
    expect(suggestedPages('', pages, label).map((p) => p.to)).toEqual([
      '/workers',
      '/projects',
      '/storage',
      '/observability/logs',
    ])
  })
})

describe('command palette', () => {
  const kind = ref<'member' | 'admin'>('member')
  const toggleTheme = vi.fn()
  const signOut = vi.fn(async () => true)
  let workers: { name: string; teamId: string }[] = []

  beforeEach(() => {
    useI18n().setLocale('en')
    kind.value = 'member'
    workers = []
    routerPush.mockReset()
    toggleTheme.mockReset()
    signOut.mockClear()
    vi.stubGlobal('useCellSelection', () => ({
      cells: ref([{ cellId: 'cell-1', status: 'ACTIVE' }]),
      cellId: ref('cell-1'),
      activeCell: ref('cell-1'),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }))
    vi.stubGlobal('useTeamSelection', () => ({
      teams: ref([{ teamId: 'team-1', name: 'Team 1' }]),
      teamId: ref('team-1'),
      activeTeam: ref('team-1'),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }))
    vi.stubGlobal('useConsoleAuth', () => ({
      principal: ref({ kind: kind.value, login: 'alice' }),
      legacyBasicAuth: ref(false),
      refresh: vi.fn(),
      signOut,
    }))
    vi.stubGlobal('useToasts', () => ({ err: vi.fn() }))
    vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
    vi.stubGlobal('useTheme', () => ({ theme: ref('light'), toggleTheme }))
    vi.stubGlobal(
      'consoleApi',
      vi.fn(async () => ({ workers }))
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  async function openPalette() {
    const w = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    await w.get('button.search').trigger('click')
    await flushPromises()
    const dialog = document.body.querySelector<HTMLElement>('.dlg')!
    const input = dialog.querySelector<HTMLInputElement>('input')!
    const search = async (value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()
    }
    const group = (id: string) =>
      [...dialog.querySelectorAll(`[data-test="palette-group-${id}"] .pal-label`)].map(
        (el) => el.textContent
      )
    return { w, dialog, input, search, group }
  }

  it('shows every page, grouped, with no fixed cap', async () => {
    const { w, group } = await openPalette()
    const pages = group('pages')
    expect(pages.length).toBeGreaterThan(12)
    expect(pages).toContain('Firewall rules')
    expect(pages).toContain('Notifications')
    expect(pages).toContain('Team')
    expect(pages).not.toContain('Audit log')
    expect(group('commands')).toContain('Invite a team member')
    w.unmount()
  })

  it('offers admin pages and commands to an admin', async () => {
    kind.value = 'admin'
    const { w, group } = await openPalette()
    expect(group('pages')).toContain('Audit log')
    expect(group('commands')).toContain('Check for updates')
    w.unmount()
  })

  it('finds pages by alias and runs in-place commands', async () => {
    const { w, dialog, search, group } = await openPalette()
    await search('bucket')
    expect(group('pages')).toEqual(['R2 Object Storage'])

    await search('theme')
    expect(group('commands')).toEqual(['Switch light or dark theme'])
    dialog.querySelector<HTMLElement>('[data-test="palette-group-commands"] .pal-item')!.click()
    await flushPromises()
    expect(toggleTheme).toHaveBeenCalledOnce()
    expect(routerPush).not.toHaveBeenCalled()
    expect(document.body.querySelector('.dlg')).toBeNull()
    w.unmount()
  })

  it('caps the Worker group and says how many more match', async () => {
    workers = Array.from({ length: 60 }, (_, i) => ({ name: `svc-${i}`, teamId: 'team-1' }))
    const { w, dialog, search, group } = await openPalette()
    expect(group('workers')).toHaveLength(8)
    expect(dialog.querySelector('[data-test="palette-more"]')?.textContent).toContain('52 more')

    await search('svc')
    expect(group('workers')).toHaveLength(50)
    expect(dialog.querySelector('[data-test="palette-more"]')?.textContent).toContain('10 more')

    await search('svc-59')
    expect(group('workers')).toEqual(['Team 1 / svc-59'])
    expect(dialog.querySelector('[data-test="palette-more"]')).toBeNull()
    w.unmount()
  })
})
