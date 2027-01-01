import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ComposeImportReview from '~/components/ComposeImportReview.vue'
import ContainerSpecForm from '~/components/ContainerSpecForm.vue'
import I18nText from '~/components/I18nText.vue'
import UiBadge from '~/components/ui/Badge.vue'
import UiButton from '~/components/ui/Button.vue'
import LegacyContainerPage from '~/pages/containers/[...path].vue'
import { translate, useI18n } from '~/composables/useI18n'
import { emptySpecDraft } from '~/utils/standaloneContainers'

const route: { params: Record<string, string>; query: Record<string, string> } = {
  params: {},
  query: {},
}

beforeEach(() => {
  const action = {
    pending: ref(false),
    error: ref(null),
    errorDetail: ref(null),
    run: vi.fn((fn: () => Promise<unknown>) => fn()),
  }
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    onMounted,
    onBeforeUnmount,
    useAction: () => action,
    useRoute: () => route,
    navigateTo: vi.fn(),
    definePageMeta: () => undefined,
  }))
    vi.stubGlobal(name, value)
})

afterEach(() => {
  useI18n().setLocale('en')
  vi.unstubAllGlobals()
})

const components = { I18nText, UiBadge, UiButton }

const zh = (key: string, params?: Record<string, string | number>) =>
  translate('zh-CN', key, params)

describe('container copy localization', () => {
  it('renders the compose import form in the active locale', async () => {
    useI18n().setLocale('zh-CN')
    const w = mount(ComposeImportReview, {
      props: { cell: 'cell-1', team: 'team-1' },
      global: { components },
    })
    await flushPromises()
    const text = w.text()
    expect(text).toContain(zh('composeImport.intro'))
    expect(text).toContain(zh('composeImport.reviewImport'))
    expect(w.get('[data-compose-project]').attributes('placeholder')).toBe(
      zh('composeImport.projectPlaceholder')
    )
    expect(text).not.toContain('Review import')
  })

  it('renders the container spec form labels and aria labels in the active locale', () => {
    useI18n().setLocale('zh-CN')
    const spec = ref({ ...emptySpecDraft() })
    const Host = defineComponent({
      setup: () => () => h(ContainerSpecForm, { modelValue: spec.value, teamId: null }),
    })
    const w = mount(Host, { global: { components } })
    const text = w.text()
    expect(text).toContain(zh('containerSpec.image'))
    expect(text).toContain(zh('containerSpec.addPort'))
    expect(text).toContain(zh('containerSpec.readonlyHint', { tmp: '/tmp' }))
    expect(w.find(`[aria-label="${zh('containerSpec.imageReference')}"]`).exists()).toBe(true)
    expect(text).not.toContain('Add port')
    expect(text).not.toContain('Health check')
  })

  it('renders the legacy container redirect states in the active locale', () => {
    useI18n().setLocale('zh-CN')
    route.params = { path: '' }
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1'), resolving: ref(false) }))
    vi.stubGlobal('useLazyAsyncData', () => ({
      data: ref(null),
      pending: ref(false),
      error: ref(null),
      refresh: vi.fn(),
    }))
    const w = mount(LegacyContainerPage, {
      global: { components: { I18nText }, stubs: { teleport: true } },
    })
    const text = w.text()
    expect(text).toContain(zh('legacyContainer.noClass'))
    expect(text).toContain(zh('legacyContainer.workers'))
    expect(text).not.toContain('No container class given')
  })
})
