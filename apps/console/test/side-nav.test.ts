import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import SideNav from '~/components/shell/SideNav.vue'
import { NAV_FOOTER, NAV_GROUPS, NAV_SETTINGS } from '~/utils/nav'

// SideNav relies on Nuxt auto-imports for the update hint; stub them out here.
vi.stubGlobal('useUpdateAvailable', () => ({ latest: ref<string | null>(null) }))
vi.stubGlobal('useUpdatePolling', () => {})
const caps = ref<Record<string, boolean> | null>({
  browser: true,
  containers: true,
  standaloneContainers: true,
  analyticsEngine: true,
})
vi.stubGlobal('useCellCapabilities', () => ({
  caps,
  has: (key: string) => caps.value?.[key] === true,
}))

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
      'General',
      ...NAV_SETTINGS.map((item) => item.key),
    ])
    expect(items[0]!.attributes('href')).toBe('/settings')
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

  it('hides opt-in sections the active cell has not enabled', () => {
    for (const value of [null, {}, { containers: false }, { standaloneContainers: false }]) {
      caps.value = value
      const nav = mountNav()
      expect(nav.find('[data-k="Apps"]').exists()).toBe(false)
      expect(nav.find('[data-k="BrowserRun"]').exists()).toBe(false)
      expect(nav.find('[data-k="Analytics"]').exists()).toBe(false)
      expect(nav.find('[data-k="Workflows"]').exists()).toBe(true)
    }
    // Worker-declared containers live on the worker; they add no nav entry.
    caps.value = { containers: true }
    expect(mountNav().find('[data-k="Apps"]').exists()).toBe(false)
    expect(mountNav().find('[data-k="Projects"]').exists()).toBe(false)
    caps.value = {
      browser: true,
      containers: true,
      standaloneContainers: true,
      analyticsEngine: true,
    }
  })

  it('shows Apps right after Workers and Projects for cells that run apps', () => {
    caps.value = { standaloneContainers: true }
    const nav = mountNav()
    expect(nav.find('[data-k="Apps"]').attributes('href')).toBe('/apps')
    expect(nav.find('[data-k="Projects"]').attributes('href')).toBe('/projects')
    const keys = nav.findAll('[data-k]').map((el) => el.attributes('data-k'))
    expect(keys.indexOf('Apps')).toBe(keys.indexOf('Workers') + 1)
    caps.value = {
      browser: true,
      containers: true,
      standaloneContainers: true,
      analyticsEngine: true,
    }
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

  it('renders counts only for entries that carry one', () => {
    // Counts are live data now (loaded by pages themselves), so nav entries
    // ship without hardcoded numbers and no .cnt badge renders.
    expect(mountNav().find('.cnt').exists()).toBe(false)
  })
})
