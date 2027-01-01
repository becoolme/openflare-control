import { mount } from '@vue/test-utils'
import { defineComponent, nextTick, ref } from 'vue'
import { describe, expect, it } from 'vitest'
import UiField from '~/components/ui/Field.vue'
import UiFormActions from '~/components/ui/FormActions.vue'
import UiTabList from '~/components/ui/TabList.vue'
import UiToggle from '~/components/ui/Toggle.vue'

describe('UiField', () => {
  it('labels the first control and links hint and error', async () => {
    const error = ref('')
    const value = ref('a')
    const wrapper = mount(
      defineComponent({
        components: { UiField },
        setup: () => ({ error, value }),
        template: `<UiField label="Host" hint="SMTP host" :error="error"><input v-model="value" /></UiField>`,
      })
    )
    const input = wrapper.get('input')
    const id = input.attributes('id')!
    expect(id).toMatch(/^field-/)
    expect(wrapper.get('label').attributes('for')).toBe(id)
    expect(input.attributes('aria-describedby')).toBe(`${id}-hint`)
    expect(wrapper.get(`#${id}-hint`).text()).toBe('SMTP host')
    expect(input.attributes('aria-invalid')).toBeUndefined()

    error.value = 'Required'
    await nextTick()
    expect(input.attributes('aria-invalid')).toBe('true')
    expect(input.attributes('aria-describedby')).toBe(`${id}-error ${id}-hint`)
    expect(wrapper.get('[role="alert"]').text()).toBe('Required')

    await input.setValue('b')
    expect(value.value).toBe('b')
    error.value = ''
    await nextTick()
    expect(wrapper.get('input').attributes('aria-invalid')).toBeUndefined()
  })

  it('hides the caption visually but keeps it linked', () => {
    const wrapper = mount(UiField, {
      props: { label: 'Token', hideLabel: true },
      slots: { default: '<input type="password" />' },
    })
    const label = wrapper.get('label')
    expect(label.classes()).toContain('sr-only')
    expect(label.text()).toBe('Token')
    expect(label.attributes('for')).toBe(wrapper.get('input').attributes('id'))
  })

  it('keeps a control id, looks through wrappers and survives re-renders', async () => {
    const n = ref(1)
    const unit = ref('days')
    const wrapper = mount(
      defineComponent({
        components: { UiField },
        setup: () => ({ n, unit }),
        template: `<UiField label="Keep" layout="row">
          <template #hint>Older records go</template>
          <div class="wrap"><input id="keep" v-model.number="n" type="number" :min="n" /><span>{{ unit }}</span></div>
        </UiField>`,
      })
    )
    expect(wrapper.classes()).toContain('ui-field--row')
    expect(wrapper.get('label').attributes('for')).toBe('keep')
    expect(wrapper.get('#keep').attributes('aria-describedby')).toBe('keep-hint')
    expect(wrapper.get('.wrap').attributes('id')).toBeUndefined()
    n.value = 5
    unit.value = 'hours'
    await nextTick()
    expect(wrapper.get('#keep').attributes('min')).toBe('5')
    expect(wrapper.get('.wrap span').text()).toBe('hours')
  })

  it('wires a component control', () => {
    const on = ref(false)
    const wrapper = mount(
      defineComponent({
        components: { UiField, UiToggle },
        setup: () => ({ on }),
        template: `<UiField label="Enable" hint="Turn it on" layout="row"><UiToggle v-model="on" /></UiField>`,
      })
    )
    const box = wrapper.get('input[role="switch"]')
    expect(wrapper.get('label.ui-field-label').attributes('for')).toBe(box.attributes('id'))
    expect(box.attributes('aria-describedby')).toBe(`${box.attributes('id')}-hint`)
  })
})

describe('UiToggle', () => {
  it('is a checkbox switch bound with v-model', async () => {
    const on = ref(false)
    const wrapper = mount(
      defineComponent({
        components: { UiToggle },
        setup: () => ({ on }),
        template: `<UiToggle v-model="on" name="x">Enabled</UiToggle>`,
      })
    )
    const box = wrapper.get('input')
    expect(box.attributes('type')).toBe('checkbox')
    expect(box.attributes('role')).toBe('switch')
    expect(box.attributes('name')).toBe('x')
    await box.setValue(true)
    expect(on.value).toBe(true)
    expect(wrapper.find('.sw.on').exists()).toBe(true)
    expect(wrapper.text()).toBe('Enabled')
  })
})

describe('UiTabList', () => {
  it('selects with click and arrow keys, skipping disabled tabs', async () => {
    const active = ref('a')
    const items = ref([
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B', disabled: true },
      { id: 'c', label: 'C' },
    ])
    const wrapper = mount(
      defineComponent({
        components: { UiTabList },
        setup: () => ({ active, items }),
        template: `<UiTabList v-model="active" :items="items" label="Groups" id-prefix="t" panel-id="p" />`,
      }),
      { attachTo: document.body }
    )
    const tabs = wrapper.findAll('[role="tab"]')
    expect(wrapper.get('[role="tablist"]').attributes('aria-label')).toBe('Groups')
    expect(tabs[0]!.attributes('aria-selected')).toBe('true')
    expect(tabs[0]!.attributes('tabindex')).toBe('0')
    expect(tabs[2]!.attributes('tabindex')).toBe('-1')
    expect(tabs[1]!.attributes('disabled')).toBeDefined()
    await tabs[0]!.trigger('keydown', { key: 'ArrowRight' })
    expect(active.value).toBe('c')
    await tabs[2]!.trigger('keydown', { key: 'ArrowRight' })
    expect(active.value).toBe('a')
    await tabs[0]!.trigger('keydown', { key: 'End' })
    expect(active.value).toBe('c')
    await tabs[0]!.trigger('click')
    expect(active.value).toBe('a')
    wrapper.unmount()
  })
})

describe('UiFormActions', () => {
  it('puts start content before the buttons', () => {
    const wrapper = mount(UiFormActions, {
      props: { sticky: true },
      slots: { start: '<span class="s">Unsaved</span>', default: '<button>Save</button>' },
    })
    expect(wrapper.classes()).toContain('ui-form-acts--sticky')
    expect(wrapper.get('.ui-form-acts-start').text()).toBe('Unsaved')
    expect(wrapper.get('.ui-form-acts-btns button').text()).toBe('Save')
  })
})
