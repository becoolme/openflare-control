import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import SideNav from '~/components/shell/SideNav.vue'
import { NAV_FOOTER, NAV_GROUPS } from '~/utils/nav'

// SideNav reads the Nuxt auto-imported update composables; outside a Nuxt app
// they are stubbed so the nav renders, and `latestUpdate` drives the badge.
const latestUpdate = ref<string | null>(null)
vi.stubGlobal('useUpdateAvailable', () => ({ latest: latestUpdate }))
vi.stubGlobal('useUpdatePolling', () => {})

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

  it('flags Settings only when a platform update is available', () => {
    latestUpdate.value = null
    expect(mountNav().find('[data-k="Settings"]').text()).not.toContain('update')
    latestUpdate.value = 'v9.9.9'
    expect(mountNav().find('[data-k="Settings"]').text()).toContain('update')
    latestUpdate.value = null
  })
})
