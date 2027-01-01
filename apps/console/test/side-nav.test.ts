import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import SideNav from '~/components/shell/SideNav.vue'
import {
  NAV_FOOTER,
  NAV_GROUPS,
  NAV_SETTINGS,
  NAV_SETTINGS_SECTIONS,
  type NavItem,
} from '~/utils/nav'

// SideNav relies on Nuxt auto-imports for feature state, auth and the update
// hint; stub them out here.
const featureOn = ref<Record<string, boolean>>({})
const principal = ref<{ kind: 'admin' | 'member'; login: string } | null>(null)
const legacyBasicAuth = ref(false)
const extensionItems = ref<NavItem[]>([])

beforeEach(() => {
  featureOn.value = { apps: true, browserRun: true, analytics: true }
  principal.value = { kind: 'admin', login: 'admin' }
  legacyBasicAuth.value = false
  extensionItems.value = []
  vi.stubGlobal('useUpdateAvailable', () => ({ latest: ref<string | null>(null) }))
  vi.stubGlobal('useUpdatePolling', () => {})
  vi.stubGlobal('useFeatures', () => ({
    on: (id: string) => featureOn.value[id] !== false,
    status: (id: string) => (featureOn.value[id] === false ? 'off' : 'on'),
    resolving: ref(false),
    error: ref(null),
    loaded: ref(true),
    resolve: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
  }))
  vi.stubGlobal('useConsoleAuth', () => ({
    principal,
    legacyBasicAuth,
    refresh: vi.fn(async () => undefined),
  }))
  vi.stubGlobal('useExtensions', () => ({
    items: extensionItems,
    loaded: ref(true),
    error: ref(null),
    resolve: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const NuxtLink = defineComponent({
  inheritAttrs: false,
  props: { to: { type: [String, Object], required: true } },
  setup(props, { slots, attrs }) {
    return () => h('a', { ...attrs, href: String(props.to), 'data-link': '' }, slots.default?.())
  },
})

const mountNav = (active?: string) =>
  mount(SideNav, { props: { active }, global: { components: { NuxtLink } } })

describe('ShellSideNav', () => {
  it('renders every design entry in order', () => {
    const keys = mountNav()
      .findAll('.nv')
      .map((item) => item.attributes('data-k'))
    expect(keys).toEqual(
      [...NAV_GROUPS.flatMap((group) => group.items), ...NAV_FOOTER].map((item) => item.key)
    )
  })

  it('groups the edge security pages under a Security heading', () => {
    const nav = mountNav()
    expect(nav.text()).toContain('Security')
    const links = [
      ['SecurityFirewall', 'Firewall rules', '/security/firewall'],
      ['SecurityRateLimits', 'Rate limiting', '/security/rate-limits'],
      ['SecurityIpLists', 'IP lists', '/security/ip-lists'],
      ['SecurityEvents', 'Security events', '/security/events'],
      ['SecurityAnalytics', 'Security analytics', '/security/analytics'],
    ]
    for (const [key, label, href] of links) {
      const item = nav.get(`[data-k="${key}"]`)
      expect(item.text()).toBe(label)
      expect(item.attributes('href')).toBe(href)
    }
    expect(nav.find('[data-k="EdgeRules"]').exists()).toBe(false)
  })

  it('opens the Settings pages in a popover from the Settings row', async () => {
    const nav = mountNav('Audit')
    expect(nav.find('.nv-pop').exists()).toBe(false)
    const trigger = nav.find('button[data-k="Settings"]')
    expect(trigger.classes()).toContain('on')
    expect(trigger.attributes('aria-expanded')).toBe('false')
    await trigger.trigger('click')
    expect(trigger.attributes('aria-expanded')).toBe('true')
    const items = nav.findAll('.nv-pop [role="menuitem"]')
    expect(items.map((item) => item.attributes('data-k'))).toEqual([
      ...NAV_SETTINGS_SECTIONS.map((item) => item.key),
      ...NAV_SETTINGS.map((item) => item.key),
    ])
    expect(items[0]!.attributes('href')).toBe('/settings?tab=account')
    const audit = nav.find('.nv-pop [data-k="Audit"]')
    expect(audit.attributes('aria-current')).toBe('page')
    expect(audit.attributes('href')).toBe('/audit')
    await audit.trigger('click')
    expect(nav.find('.nv-pop').exists()).toBe(false)
    expect(mountNav('Workers').find('button[data-k="Settings"]').classes()).not.toContain('on')
    expect(nav.find('[data-k="Notifications"]').exists()).toBe(true)
  })

  it('restores focus to the Settings button when Escape closes its menu', async () => {
    const nav = mount(SideNav, {
      attachTo: document.body,
      props: { active: 'Audit' },
      global: { components: { NuxtLink } },
    })
    const trigger = nav.get('button[data-k="Settings"]')
    trigger.element.focus()
    await trigger.trigger('click')
    const firstItem = nav.get('.nv-pop [role="menuitem"]')
    firstItem.element.focus()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(nav.find('.nv-pop').exists()).toBe(false)
    expect(document.activeElement).toBe(trigger.element)
    nav.unmount()
  })

  it('renders dynamic extension entries with their literal labels and fixed icon', () => {
    extensionItems.value = [
      {
        key: 'Extension:example:home',
        icon: 'Extension',
        literalLabel: true,
        label: 'Example extension',
        to: '/ext/example/',
        hardNav: true,
        feature: 'extensions',
      },
    ]
    const nav = mountNav('Extension:example:home')
    const item = nav.find('[data-k="Extension:example:home"]')
    expect(item.exists()).toBe(true)
    expect(item.attributes('href')).toBe('/ext/example/')
    // The extension UI is proxied outside the SPA: a client-side NuxtLink
    // would land on the catch-all page instead of the server route.
    expect(item.attributes('data-link')).toBeUndefined()
    expect(item.text()).toContain('Example extension')
    expect(item.attributes('aria-current')).toBe('page')
    expect(nav.text()).toContain('Extensions')
  })

  it('renders no extensions group when no extension contributes an entry', () => {
    const nav = mountNav()
    expect(nav.find('[data-k^="Extension:"]').exists()).toBe(false)
    expect(nav.text()).not.toContain('Extensions')
    nav.unmount()
  })

  it('hides feature-owned sections while their feature is not on', () => {
    featureOn.value = { apps: false, browserRun: true, analytics: true }
    let nav = mountNav()
    expect(nav.find('[data-k="Apps"]').exists()).toBe(false)
    expect(nav.find('[data-k="Projects"]').exists()).toBe(false)
    expect(nav.find('[data-k="BrowserRun"]').exists()).toBe(true)
    expect(nav.find('[data-k="Analytics"]').exists()).toBe(true)

    featureOn.value = { apps: true, browserRun: false, analytics: false }
    nav = mountNav()
    expect(nav.find('[data-k="Apps"]').exists()).toBe(true)
    expect(nav.find('[data-k="BrowserRun"]').exists()).toBe(false)
    expect(nav.find('[data-k="Analytics"]').exists()).toBe(false)
    expect(nav.find('[data-k="Workflows"]').exists()).toBe(true)
  })

  it('shows Apps right after Workers and Projects when the apps feature is on', () => {
    const nav = mountNav()
    expect(nav.find('[data-k="Apps"]').attributes('href')).toBe('/apps')
    expect(nav.find('[data-k="Projects"]').attributes('href')).toBe('/projects')
    const keys = nav.findAll('[data-k]').map((el) => el.attributes('data-k'))
    expect(keys.indexOf('Apps')).toBe(keys.indexOf('Workers') + 1)
  })

  it('keeps the settings sections but hides admin pages from member principals', async () => {
    principal.value = { kind: 'member', login: 'member' }
    const nav = mountNav('Audit')
    await nav.get('button[data-k="Settings"]').trigger('click')
    expect(
      nav.findAll('.nv-pop [role="menuitem"]').map((item) => item.attributes('data-k'))
    ).toEqual(NAV_SETTINGS_SECTIONS.map((item) => item.key))
  })

  it('shows the admin settings pages to legacy basic-auth operators', async () => {
    principal.value = null
    legacyBasicAuth.value = true
    const nav = mountNav('Audit')
    await nav.get('button[data-k="Settings"]').trigger('click')
    expect(
      nav.findAll('.nv-pop [role="menuitem"]').map((item) => item.attributes('data-k'))
    ).toEqual([
      ...NAV_SETTINGS_SECTIONS.map((item) => item.key),
      ...NAV_SETTINGS.map((item) => item.key),
    ])
  })

  it('has no Containers entry any more', () => {
    const keys = mountNav()
      .findAll('[data-k]')
      .map((el) => el.attributes('data-k'))
    expect(keys).not.toContain('Containers')
    expect(keys).toContain('Apps')
  })

  it('routes sections with pages through NuxtLink and keeps the rest as placeholders', () => {
    const nav = mountNav()
    expect(nav.find('[data-k="Workers"]').attributes()).toMatchObject({
      href: '/workers',
      'data-link': '',
    })
    expect(nav.find('[data-k="Overview"]').exists()).toBe(false)
  })

  it('marks only the active section', () => {
    const nav = mountNav('KV')
    const active = nav.findAll('[aria-current="page"]')
    expect(active).toHaveLength(1)
    expect(active[0]!.attributes('data-k')).toBe('KV')
    expect(active[0]!.classes()).toContain('on')
  })

  it('marks the Platform settings entry with the update dot too', async () => {
    vi.stubGlobal('useUpdateAvailable', () => ({ latest: ref<string | null>('v1.1.0') }))
    const nav = mountNav('Workers')
    const trigger = nav.get('button[data-k="Settings"]')
    expect(trigger.find('.upd-dot').exists()).toBe(true)
    await trigger.trigger('click')
    const platform = nav.get('.nv-pop [data-k="SettingsPlatform"]')
    expect(platform.find('.upd-dot').exists()).toBe(true)
    expect(platform.get('.upd-dot').attributes('aria-label')).toBe('Update available: v1.1.0')
  })

  it('renders counts only for entries that carry one', () => {
    // Counts are live data now (loaded by pages themselves), so nav entries
    // ship without hardcoded numbers and no .cnt badge renders.
    expect(mountNav().find('.cnt').exists()).toBe(false)
  })
})
