import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'
import FeatureOffPage from '~/pages/feature-off.vue'
import NotFoundPage from '~/pages/[...slug].vue'
import UiButton from '~/components/ui/Button.vue'
import { useI18n } from '~/composables/useI18n'

let featureQuery: unknown = 'apps'
let routePath = '/not-found'
let featureOn: Record<string, boolean> = {}
const paletteOpen = ref(false)
const principal = ref<{ kind: string; login: string } | null>(null)

beforeEach(() => {
  useI18n().setLocale('en')
  featureQuery = 'apps'
  routePath = '/not-found'
  featureOn = {}
  paletteOpen.value = false
  principal.value = { kind: 'member', login: 'alice' }
  vi.stubGlobal('computed', computed)
  vi.stubGlobal('useRoute', () => ({ path: routePath, query: { feature: featureQuery } }))
  vi.stubGlobal('useState', () => paletteOpen)
  vi.stubGlobal('useConsoleAuth', () => ({ principal, legacyBasicAuth: ref(false) }))
  vi.stubGlobal('useFeatures', () => ({ on: (id: string) => featureOn[id] !== false }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  useI18n().setLocale('en')
})

const mountPage = (page: typeof FeatureOffPage) =>
  mount(page, { global: { components: { UiButton } } })
const suggestionHrefs = (wrapper: ReturnType<typeof mount>) =>
  wrapper.findAll('.way-forward-list a').map((a) => a.attributes('href'))

describe('feature outcome pages', () => {
  it('names the disabled feature and links to its settings section', () => {
    const wrapper = mountPage(FeatureOffPage)
    expect(wrapper.text()).toContain(
      'The Apps feature is turned off for this installation or active team.'
    )
    expect(wrapper.get('a[href="/settings/features"]').text()).toBe('Open feature settings')
  })

  it('does not trust an unknown feature query value', () => {
    featureQuery = `apps";alert(1);//`
    const wrapper = mountPage(FeatureOffPage)
    expect(wrapper.text()).toContain(
      'The selected feature is turned off for this installation or active team.'
    )
    expect(wrapper.text()).not.toContain('alert')
  })

  it('offers pages that are still on instead of the disabled one', () => {
    featureOn = { apps: false }
    const wrapper = mountPage(FeatureOffPage)
    const hrefs = suggestionHrefs(wrapper)
    expect(hrefs).not.toContain('/apps')
    expect(hrefs).not.toContain('/projects')
    expect(hrefs).toContain('/workers')
  })

  it('renders the shared not-found page members are sent to, without echoing /not-found', () => {
    const wrapper = mountPage(NotFoundPage)
    expect(wrapper.text()).toContain('Page not found')
    expect(wrapper.text()).toContain('The page you are looking for does not exist.')
    expect(wrapper.find('[data-test="not-found-path"]').exists()).toBe(false)
    expect(suggestionHrefs(wrapper)).toEqual([
      '/workers',
      '/projects',
      '/storage',
      '/observability/logs',
    ])
  })

  it('names the missing address and suggests pages that share a word with it', () => {
    routePath = '/r2/buckets/old'
    const wrapper = mountPage(NotFoundPage)
    expect(wrapper.get('[data-test="not-found-path"]').text()).toBe('/r2/buckets/old')
    expect(suggestionHrefs(wrapper)[0]).toBe('/r2')
  })

  it('hides admin pages from members and opens the palette from Search', async () => {
    routePath = '/audit-trail'
    const wrapper = mountPage(NotFoundPage)
    expect(suggestionHrefs(wrapper)).not.toContain('/audit')
    await wrapper.get('[data-test="way-forward-search"]').trigger('click')
    expect(paletteOpen.value).toBe(true)

    principal.value = { kind: 'admin', login: 'root' }
    const admin = mountPage(NotFoundPage)
    expect(suggestionHrefs(admin)[0]).toBe('/audit')
  })
})
