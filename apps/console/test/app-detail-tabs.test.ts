import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AppDetailShell from '~/pages/apps/[name].vue'
import UiTab from '~/components/ui/Tab.vue'
import UiTabs from '~/components/ui/Tabs.vue'
import { normalizeStandaloneContainer } from '~/utils/standaloneContainers'

const refresh = vi.fn()

beforeEach(() => {
  refresh.mockReset()
  const container = normalizeStandaloneContainer({
    name: 'shop',
    teamId: 'team-1',
    containerId: 'ctr_1',
    status: 'ACTIVE',
    image: 'example/shop:latest',
    hostnames: [],
    stack: { id: 'stack_shop' },
  })
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    definePageMeta: () => undefined,
    useRoute: () => ({
      name: 'apps-name-deployments',
      params: { name: 'shop' },
      query: { team: 'team-1' },
    }),
    useStandaloneContainer: () => ({
      detail: ref({ container }),
      pending: ref(false),
      error: ref(null),
      notFound: ref(false),
      unsupported: ref(false),
      refresh,
    }),
    useCellSelection: () => ({ activeCell: ref('cell-1'), resolving: ref(false) }),
    useCopy: () => ({ copy: vi.fn() }),
  }))
    vi.stubGlobal(name, value)
})
afterEach(() => vi.unstubAllGlobals())

describe('app detail tab groups', () => {
  it('groups the detail navigation into overview, deploy, configure and observe', async () => {
    const wrapper = mount(AppDetailShell, {
      global: {
        components: { UiTabs, UiTab },
        stubs: { NuxtPage: true },
      },
    })
    await flushPromises()

    const groups = wrapper.findAll('.app-tab-group')
    expect(groups).toHaveLength(4)
    expect(groups.map((group) => group.get('.app-tab-group-label').text())).toEqual([
      'Overview',
      'Deploy',
      'Configure',
      'Observe',
    ])
    expect(groups.map((group) => group.attributes('aria-label'))).toEqual([
      'Overview',
      'Deploy',
      'Configure',
      'Observe',
    ])
    expect(groups[0]!.findAll('a').map((link) => link.text())).toEqual(['Overview', 'Services'])
    expect(groups[1]!.findAll('a').map((link) => link.text())).toEqual(['Deployments', 'Migration'])
    expect(groups[2]!.findAll('a').map((link) => link.text())).toEqual([
      'Variables',
      'Domains',
      'Security',
      'Volumes',
      'Settings',
    ])
    expect(groups[3]!.findAll('a').map((link) => link.text())).toEqual(['Usage & metering', 'Logs'])
    expect(groups[1]!.get('a.on').attributes('aria-current')).toBe('page')
  })
})
