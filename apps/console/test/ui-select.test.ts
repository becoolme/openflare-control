import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, nextTick, ref } from 'vue'
import UiSelect from '~/components/ui/Select.vue'

const Host = defineComponent({
  components: { UiSelect },
  setup() {
    const role = ref<string | number>('viewer')
    const changes = ref(0)
    return { role, changes }
  },
  template: `
    <label>Role
      <UiSelect v-model="role" class="wide" style="width: 200px" aria-label="Role" @change="changes++">
        <option value="viewer">Viewer</option>
        <option value="locked" disabled>Locked</option>
        <option value="deployer">Deployer</option>
        <option :value="7">Seven</option>
      </UiSelect>
    </label>`,
})

const list = () => document.body.querySelector('.ui-select__list')
const options = () => [...document.body.querySelectorAll<HTMLElement>('.ui-select__opt')]
const key = (el: Element, k: string) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))

afterEach(() => {
  document.body.innerHTML = ''
})

describe('UiSelect', () => {
  it('keeps a labelled native select and shows the selected label', async () => {
    const w = mount(Host, { attachTo: document.body })
    await nextTick()
    const select = w.get('select').element as HTMLSelectElement
    expect(select.getAttribute('aria-label')).toBe('Role')
    expect(select.value).toBe('viewer')
    // class/style land on the wrapper, not the hidden control
    const wrap = w.get('.ui-select')
    expect(wrap.classes()).toContain('wide')
    expect(wrap.attributes('style')).toContain('width: 200px')
    expect(select.classList.contains('wide')).toBe(false)
    expect(w.get('.ui-select__value').text()).toBe('Viewer')
    w.unmount()
  })

  it('opens a listbox on mousedown and picks an option with the mouse', async () => {
    const w = mount(Host, { attachTo: document.body })
    const select = w.get('select')
    await select.trigger('mousedown', { button: 0 })
    expect(list()?.getAttribute('role')).toBe('listbox')
    expect(options().map((o) => o.textContent?.trim())).toEqual([
      'Viewer',
      'Locked',
      'Deployer',
      'Seven',
    ])
    expect(options()[1]!.getAttribute('aria-disabled')).toBe('true')

    options()[1]!.click() // disabled: ignored
    await nextTick()
    expect(w.vm.role).toBe('viewer')

    options()[2]!.click()
    await nextTick()
    await nextTick()
    expect(w.vm.role).toBe('deployer')
    expect(w.vm.changes).toBe(1)
    expect(list()).toBeNull()
    expect(w.get('.ui-select__value').text()).toBe('Deployer')
    w.unmount()
  })

  it('drives the list from the keyboard, skipping disabled options and keeping value types', async () => {
    const w = mount(Host, { attachTo: document.body })
    const select = w.get('select').element
    key(select, 'ArrowDown') // opens
    await nextTick()
    expect(list()).not.toBeNull()
    const activeDescendant = () => select.getAttribute('aria-activedescendant')
    expect(activeDescendant()).toBe(options()[0]!.id)
    key(select, 'ArrowDown') // Locked is disabled → Deployer
    await nextTick()
    const activeOption = options().find((o) => o.classList.contains('is-active'))!
    expect(activeOption.textContent.trim()).toBe('Deployer')
    expect(activeDescendant()).toBe(activeOption.id)
    expect(document.getElementById(activeDescendant()!)).toBe(activeOption)
    key(select, 'End')
    key(select, 'Enter')
    await nextTick()
    await nextTick()
    expect(w.vm.role).toBe(7)
    expect(list()).toBeNull()

    key(select, 'Enter')
    await nextTick()
    key(select, 'Escape')
    await nextTick()
    expect(list()).toBeNull()
    expect(w.vm.role).toBe(7)
    w.unmount()
  })

  it('follows model changes made outside the control', async () => {
    const w = mount(Host, { attachTo: document.body })
    w.vm.role = 'deployer'
    await nextTick()
    await nextTick()
    expect(w.get('.ui-select__value').text()).toBe('Deployer')
    w.unmount()
  })

  it('restores the shown selection when beforeChange vetoes it', async () => {
    const allow = ref(false)
    const beforeChange = vi.fn(() => allow.value)
    const GuardedHost = defineComponent({
      components: { UiSelect },
      setup() {
        const role = ref('viewer')
        return { role, beforeChange }
      },
      template: `
        <UiSelect v-model="role" :before-change="beforeChange" aria-label="Role">
          <option value="viewer">Viewer</option>
          <option value="deployer">Deployer</option>
        </UiSelect>`,
    })
    const w = mount(GuardedHost, { attachTo: document.body })
    await nextTick()

    const select = w.get('select')
    await select.trigger('mousedown', { button: 0 })
    await nextTick()
    options()[1]!.click()
    await nextTick()
    await nextTick()
    expect(beforeChange).toHaveBeenCalledTimes(1)
    expect(beforeChange).toHaveBeenCalledWith('deployer')
    expect(w.vm.role).toBe('viewer')
    expect((select.element as HTMLSelectElement).value).toBe('viewer')
    expect(w.get('.ui-select__value').text()).toBe('Viewer')
    expect(list()).toBeNull()

    allow.value = true
    await select.setValue('deployer')
    await nextTick()
    await nextTick()
    expect(w.vm.role).toBe('deployer')
    expect(w.get('.ui-select__value').text()).toBe('Deployer')
    w.unmount()
  })

  it('explains an empty popup instead of opening a blank list', async () => {
    const empty = mount(UiSelect, {
      attachTo: document.body,
      attrs: { 'aria-label': 'Empty' },
      slots: { default: '' },
    })
    await empty.get('select').trigger('mousedown', { button: 0 })
    await nextTick()
    expect(empty.element.querySelector('select')).not.toBeNull()
    expect(document.body.querySelector('[data-empty-options]')?.textContent).toBe(
      'No options available'
    )
    empty.unmount()

    const disabledOnly = mount(UiSelect, {
      attachTo: document.body,
      attrs: { 'aria-label': 'Placeholder only' },
      slots: { default: '<option value="" disabled>Select repository</option>' },
    })
    await disabledOnly.get('select').trigger('mousedown', { button: 0 })
    await nextTick()
    expect(document.body.querySelector('[data-empty-options]')?.textContent).toBe(
      'No options available'
    )
    disabledOnly.unmount()
  })
})
