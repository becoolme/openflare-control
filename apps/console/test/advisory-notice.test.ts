import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, onMounted, ref, watch } from 'vue'
import AdvisoryNotice from '~/components/AdvisoryNotice.vue'
import Banner from '~/components/ui/Banner.vue'
import type { SystemAdvisory } from '~/composables/useConsoleApi'

function advisory(overrides: Partial<SystemAdvisory> = {}): SystemAdvisory {
  return {
    id: 'adv-1',
    title: 'Unsafe advisory',
    summary: 'Summary',
    severity: 'high',
    announce: 'banner',
    affects: '*',
    digests: [],
    fixedIn: '1.0.1',
    remediation: null,
    url: 'https://example.test/advisory',
    publishedAt: null,
    matchedBy: 'version',
    dismissed: false,
    ...overrides,
  }
}

function mountNotice(active: SystemAdvisory[]) {
  vi.stubGlobal('useAdvisories', () => ({
    active: computed(() => active),
    error: ref(null),
    refresh: vi.fn(async () => undefined),
    dismiss: vi.fn(async () => undefined),
  }))
  return mount(AdvisoryNotice, {
    global: { components: { UiBanner: Banner }, stubs: { teleport: true } },
  })
}

beforeEach(() => {
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    onMounted,
    useToasts: () => ({ ok: vi.fn(), err: vi.fn() }),
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('AdvisoryNotice link safety', () => {
  it('renders a link for an https advisory URL', async () => {
    const wrapper = mountNotice([advisory()])
    await flushPromises()
    const link = wrapper.get('[data-advisory-banners] a')
    expect(link.attributes('href')).toBe('https://example.test/advisory')
    wrapper.unmount()
  })

  it('renders no link for a script-scheme URL in a banner or modal', async () => {
    const wrapper = mountNotice([
      advisory({ id: 'adv-banner', url: 'javascript:alert(1)' }),
      advisory({
        id: 'adv-modal',
        announce: 'modal',
        summary: 'Modal summary',
        url: 'data:text/html,<script>alert(1)</script>',
      }),
    ])
    await flushPromises()
    expect(wrapper.find('[data-advisory-banners] a').exists()).toBe(false)
    expect(wrapper.find('[data-advisory-modal] a').exists()).toBe(false)
    expect(wrapper.html()).not.toContain('javascript:')
    expect(wrapper.html()).not.toContain('data:text/html')
    wrapper.unmount()
  })
})
