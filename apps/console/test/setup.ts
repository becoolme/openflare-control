import { config } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import UiSelect from '../app/components/ui/Select.vue'
import UiDialog from '../app/components/ui/Dialog.vue'
import UiSegment from '../app/components/ui/Segment.vue'
import UiSegmented from '../app/components/ui/Segmented.vue'
import UiListState from '../app/components/ui/ListState.vue'
import UiField from '../app/components/ui/Field.vue'
import UiFormGrid from '../app/components/ui/FormGrid.vue'
import UiFormActions from '../app/components/ui/FormActions.vue'
import UiTabList from '../app/components/ui/TabList.vue'
import UiToggle from '../app/components/ui/Toggle.vue'
import UiPageHeader from '../app/components/ui/PageHeader.vue'
import UiPanelHeader from '../app/components/ui/PanelHeader.vue'
import UiCardHeader from '../app/components/ui/CardHeader.vue'
import UiDialogActions from '../app/components/ui/DialogActions.vue'

/**
 * Nuxt auto-registers NuxtLink and every app component, but these unit tests
 * mount components outside a Nuxt app — without registration every render
 * warns about unresolved components (the compiler hoists the resolution even
 * for branches that never render). This setup mirrors Nuxt's global
 * registration with render-nothing stubs: behavior-identical to the previous
 * unresolved state, but silent. Explicit imports and per-mount registrations
 * still take precedence, so tests that exercise real children are unaffected.
 */
const NuxtLinkStub = defineComponent({
  inheritAttrs: false,
  props: { to: { type: [String, Object], required: true } },
  setup(props, { slots, attrs }) {
    return () => h('a', { ...attrs, href: String(props.to), 'data-link': '' }, slots.default?.())
  },
})

const pascal = (part: string) =>
  part
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('')

// Mirrors Nuxt's path-derived component names: components/ui/Button.vue is
// resolvable as UiButton, components/GitSourcePicker.vue as GitSourcePicker.
const modules = import.meta.glob('../app/components/**/*.vue')
const stubs: Record<string, ReturnType<typeof defineComponent>> = { NuxtLink: NuxtLinkStub }
for (const path of Object.keys(modules)) {
  const rel = path.replace('../app/components/', '').replace(/\.vue$/, '')
  const parts = rel.split('/').filter((p) => p !== 'index')
  const name = parts.map(pascal).join('')
  if (!name || stubs[name]) continue
  stubs[name] = defineComponent({
    name,
    setup() {
      return () => h('div', { 'data-stub': name })
    },
  })
}
// UiSelect wraps a native <select>: tests read and drive the real control, so
// it is registered for real rather than stubbed like the other components.
stubs.UiSelect = UiSelect
// UiDialog carries the dialog body tests fill in and submit — like UiSelect it
// must render for real. Tests that exercised the old hand-written teleports
// already stub teleport per-file, so the slot content renders inline there
// exactly as before.
stubs.UiDialog = UiDialog
// The range pickers are real segmented buttons the tests click by data-range.
stubs.UiSegmented = UiSegmented
stubs.UiSegment = UiSegment
stubs.UiListState = UiListState
// Form layout components wrap the controls tests fill in: render them for real.
stubs.UiField = UiField
stubs.UiFormGrid = UiFormGrid
stubs.UiFormActions = UiFormActions
stubs.UiPageHeader = UiPageHeader
stubs.UiPanelHeader = UiPanelHeader
stubs.UiCardHeader = UiCardHeader
stubs.UiDialogActions = UiDialogActions
stubs.UiTabList = UiTabList
stubs.UiToggle = UiToggle
config.global.components = { ...config.global.components, ...stubs }

// Nuxt also auto-imports useFeatures. Defaults are all on: tests that care
// about a disabled or unresolved feature replace this with vi.stubGlobal.
Object.assign(globalThis, {
  useFeatures: () => ({
    on: () => true,
    status: () => 'on',
    resolving: ref(false),
    error: ref(null),
    loaded: ref(true),
    ready: ref(true),
    resolve: async () => undefined,
    refresh: async () => undefined,
  }),
})
