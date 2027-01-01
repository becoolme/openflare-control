import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, reactive } from 'vue'
import SettingsPage from '~/pages/settings.vue'
import UiTab from '~/components/ui/Tab.vue'
import UiTabs from '~/components/ui/Tabs.vue'

const route = reactive({ path: '/settings', query: {}, hash: '' })

const NuxtLinkProbe = defineComponent({
  name: 'NuxtLink',
  props: { to: { type: [String, Object], required: true } },
  setup(props, { slots, attrs }) {
    return () => h('a', { ...attrs, href: '#settings-section' }, slots.default?.())
  },
})

function mountPage() {
  return mount(SettingsPage, {
    global: {
      components: { UiTabs, UiTab, NuxtLink: NuxtLinkProbe },
    },
  })
}

beforeEach(() => {
  route.query = {}
  route.hash = ''
  vi.stubGlobal('computed', computed)
  vi.stubGlobal('useRoute', () => route)
  vi.stubGlobal('definePageMeta', () => undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('settings sections', () => {
  it('opens the account section by default and exposes all four sections', async () => {
    const page = mountPage()
    await flushPromises()

    expect(page.get('.sub').attributes('role')).toBe('navigation')
    expect(page.get('.sub').attributes('aria-label')).toBe('Settings sections')
    expect(page.findAll('[data-settings-tab]').map((tab) => tab.text())).toEqual([
      'Account',
      'Team',
      'Platform',
      'Integrations',
    ])
    expect(page.get('[data-settings-tab="account"]').attributes('aria-current')).toBe('page')
    expect(page.find('[data-settings-section="account"]').exists()).toBe(true)
    expect(page.find('[data-stub="SecurityTwoFactor"]').exists()).toBe(true)
    expect(page.find('[data-stub="SecuritySessions"]').exists()).toBe(true)
    expect(page.find('[data-settings-section="platform"]').exists()).toBe(false)
    expect(page.find('[data-settings-section="integrations"]').exists()).toBe(false)

    const targets = page.findAllComponents(NuxtLinkProbe).map((link) => link.props('to'))
    expect(targets).toEqual([
      { path: '/settings', query: { tab: 'account' }, hash: '' },
      { path: '/settings', query: { tab: 'team' }, hash: '' },
      { path: '/settings', query: { tab: 'platform' }, hash: '' },
      { path: '/settings', query: { tab: 'integrations' }, hash: '' },
    ])
  })

  it('opens platform controls only in the platform section', async () => {
    route.query = { tab: 'platform' }
    const page = mountPage()
    await flushPromises()

    expect(page.get('[data-settings-tab="platform"]').attributes('aria-current')).toBe('page')
    expect(page.find('[data-settings-section="platform"]').exists()).toBe(true)
    expect(page.find('[data-stub="SettingsPlatform"]').exists()).toBe(true)
    expect(page.find('[data-stub="SecurityStepUp"]').exists()).toBe(true)
    expect(page.find('[data-stub="RuntimeSettings"]').exists()).toBe(true)
    expect(page.find('[data-settings-section="account"]').exists()).toBe(false)
  })

  it('opens team members expanded in the team section', async () => {
    route.query = { tab: 'team' }
    const page = mountPage()
    await flushPromises()

    expect(page.find('[data-settings-section="team"]').exists()).toBe(true)
    expect(page.find('[data-stub="TeamMembers"]').attributes('open')).toBe('')
  })

  it('uses the GitHub fragment and callback marker as integration deep links', async () => {
    route.hash = '#github'
    let page = mountPage()
    await flushPromises()
    expect(page.find('[data-settings-section="integrations"]').exists()).toBe(true)
    expect(page.find('[data-stub="SettingsIntegrations"]').exists()).toBe(true)
    page.unmount()

    route.hash = ''
    route.query = { githubApp: 'created' }
    page = mountPage()
    await flushPromises()
    expect(page.find('[data-settings-section="integrations"]').exists()).toBe(true)
    page.unmount()

    route.query = { githubApp: ['created', 'ignored'] }
    page = mountPage()
    await flushPromises()
    expect(page.find('[data-settings-section="integrations"]').exists()).toBe(true)
  })

  it('keeps an explicit tab ahead of a legacy fragment and ignores unknown values', async () => {
    route.query = { tab: 'team' }
    route.hash = '#github'
    let page = mountPage()
    await flushPromises()
    expect(page.find('[data-settings-section="team"]').exists()).toBe(true)
    page.unmount()

    route.query = { tab: 'not-a-section' }
    route.hash = ''
    page = mountPage()
    await flushPromises()
    expect(page.find('[data-settings-section="account"]').exists()).toBe(true)
  })
})
