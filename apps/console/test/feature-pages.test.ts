import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed } from 'vue'
import FeatureOffPage from '~/pages/feature-off.vue'
import NotFoundPage from '~/pages/[...slug].vue'
import { useI18n } from '~/composables/useI18n'

let featureQuery: unknown = 'apps'

beforeEach(() => {
  useI18n().setLocale('en')
  featureQuery = 'apps'
  vi.stubGlobal('computed', computed)
  vi.stubGlobal('useRoute', () => ({ query: { feature: featureQuery } }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  useI18n().setLocale('en')
})

describe('feature outcome pages', () => {
  it('names the disabled feature and links to its settings section', () => {
    const wrapper = mount(FeatureOffPage)
    expect(wrapper.text()).toContain(
      'The apps feature is turned off for this installation or active team.'
    )
    expect(wrapper.get('a[href="/settings/features"]').text()).toBe('Open feature settings')
  })

  it('does not trust an unknown feature query value', () => {
    featureQuery = `apps";alert(1);//`
    const wrapper = mount(FeatureOffPage)
    expect(wrapper.text()).toContain(
      'The selected feature is turned off for this installation or active team.'
    )
    expect(wrapper.text()).not.toContain('alert')
  })

  it('renders the shared not-found page members are sent to', () => {
    const wrapper = mount(NotFoundPage)
    expect(wrapper.text()).toContain('Page not found')
    expect(wrapper.get('a[href="/workers"]').text()).toBe('Back to Workers')
  })
})
