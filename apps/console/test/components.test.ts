import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import BindingChip from '~/components/resource/BindingChip.vue'
import Badge from '~/components/ui/Badge.vue'
import Button from '~/components/ui/Button.vue'
import Icon from '~/components/ui/Icon.vue'
import IconButton from '~/components/ui/IconButton.vue'
import ErrorDetail from '~/components/ui/ErrorDetail.vue'
import Menu from '~/components/ui/Menu.vue'
import MenuItem from '~/components/ui/MenuItem.vue'
import Num from '~/components/ui/Num.vue'
import Tab from '~/components/ui/Tab.vue'

/** Renders NuxtLink as a plain anchor so tests do not need a router. */
const NuxtLink = defineComponent({
  inheritAttrs: false,
  props: { to: { type: [String, Object], required: true } },
  setup(props, { slots, attrs }) {
    return () => h('a', { ...attrs, href: String(props.to), 'data-link': '' }, slots.default?.())
  },
})
const global = { components: { NuxtLink } }

describe('UiIcon', () => {
  it('renders a decorative svg at the requested size', () => {
    const svg = mount(Icon, { props: { name: 'plus', size: 12 } }).find('svg')
    expect(svg.attributes()).toMatchObject({ width: '12', height: '12', 'aria-hidden': 'true' })
    expect(svg.element.innerHTML).not.toBe('')
  })

  it('defaults to 14px and has a spinner variant', () => {
    expect(mount(Icon, { props: { name: 'plus' } }).attributes('width')).toBe('14')
    expect(mount(Icon, { props: { name: 'spin' } }).classes()).toContain('spin')
  })
})

describe('UiBadge', () => {
  it('maps tone to the design class and renders an optional dot', () => {
    const plain = mount(Badge, { props: { tone: 'ok' }, slots: { default: 'LIVE' } })
    expect(plain.classes()).toEqual(['badge', 'b-ok'])
    expect(plain.find('i').exists()).toBe(false)
    expect(plain.text()).toBe('LIVE')
    const dotted = mount(Badge, { props: { tone: 'err', dot: true }, slots: { default: 'ERRORS' } })
    expect(dotted.element.outerHTML).toBe('<span class="badge b-err"><i></i>ERRORS</span>')
  })
})

describe('UiButton', () => {
  it('renders a typed button by default', () => {
    const wrapper = mount(Button, {
      props: { variant: 'primary', size: 'sm' },
      slots: { default: 'Create' },
      global,
    })
    expect(wrapper.element.tagName).toBe('BUTTON')
    expect(wrapper.attributes('type')).toBe('button')
    expect(wrapper.classes()).toEqual(['btn', 'btn-p', 'btn-sm'])
  })

  it('renders an in-app link for `to` and an anchor for `href`', () => {
    const link = mount(Button, { props: { variant: 'secondary', to: '/storage' }, global })
    expect(link.attributes()).toMatchObject({ href: '/storage', 'data-link': '' })
    expect(link.classes()).toEqual(['btn', 'btn-s'])
    const anchor = mount(Button, { props: { href: '#bindings' }, global })
    expect(anchor.element.tagName).toBe('A')
    expect(anchor.attributes('data-link')).toBeUndefined()
    expect(anchor.attributes('href')).toBe('#bindings')
  })

  it('uses the secondary design variant when none is supplied', () => {
    for (const props of [{}, { to: '/storage' }, { href: '#bindings' }]) {
      expect(mount(Button, { props, global }).classes()).toEqual(['btn', 'btn-s'])
    }
  })

  it('maps the destructive variant to the danger design class', () => {
    const wrapper = mount(Button, {
      props: { variant: 'danger' },
      slots: { default: 'Delete' },
      global,
    })
    expect(wrapper.classes()).toEqual(['btn', 'btn-d'])
    expect(wrapper.attributes('style')).toBeUndefined()
  })

  it('forwards click listeners', async () => {
    let clicks = 0
    const wrapper = mount(Button, { attrs: { onClick: () => clicks++ }, global })
    await wrapper.trigger('click')
    expect(clicks).toBe(1)
  })
})

describe('UiButton busy state', () => {
  const flush = () => new Promise((r) => setTimeout(r, 0))

  it('disables and spins while an async click handler runs, then recovers', async () => {
    let done!: () => void
    const wrapper = mount(Button, {
      attrs: { onClick: () => new Promise<void>((r) => (done = r)) },
      slots: { default: 'Save' },
      global,
    })
    await wrapper.trigger('click')
    expect(wrapper.attributes('disabled')).toBeDefined()
    expect(wrapper.attributes('aria-busy')).toBe('true')
    expect(wrapper.find('.btn-spin').exists()).toBe(true)
    done()
    await flush()
    expect(wrapper.attributes('disabled')).toBeUndefined()
    expect(wrapper.find('.btn-spin').exists()).toBe(false)
  })

  it('does not run an async handler twice while busy', async () => {
    let calls = 0
    let done!: () => void
    const wrapper = mount(Button, {
      attrs: { onClick: () => (calls++, new Promise<void>((r) => (done = r))) },
      global,
    })
    await wrapper.trigger('click')
    await wrapper.trigger('click')
    expect(calls).toBe(1)
    done()
    await flush()
  })

  it('spins only the clicked button when the parent disables it after the click', async () => {
    const wrapper = mount(Button, { props: { disabled: false }, global })
    await wrapper.trigger('click')
    await wrapper.setProps({ disabled: true })
    expect(wrapper.find('.btn-spin').exists()).toBe(true)
    await wrapper.setProps({ disabled: false })
    expect(wrapper.find('.btn-spin').exists()).toBe(false)

    const bystander = mount(Button, { props: { disabled: false }, global })
    await bystander.setProps({ disabled: true })
    expect(bystander.attributes('disabled')).toBeDefined()
    expect(bystander.find('.btn-spin').exists()).toBe(false)
  })

  it('honours the explicit loading prop', async () => {
    const wrapper = mount(Button, { props: { loading: true }, global })
    expect(wrapper.attributes('disabled')).toBeDefined()
    expect(wrapper.find('.btn-spin').exists()).toBe(true)
  })
})

describe('UiIconButton', () => {
  it('labels the icon-only control', () => {
    const wrapper = mount(IconButton, { props: { icon: 'x', label: 'Close drawer' }, global })
    expect(wrapper.element.tagName).toBe('BUTTON')
    expect(wrapper.attributes('aria-label')).toBe('Close drawer')
    expect(wrapper.classes()).toEqual(['ib'])
  })

  it('becomes a link when given a route', () => {
    const wrapper = mount(IconButton, {
      props: { icon: 'ext', label: 'Open', to: '/workers' },
      global,
    })
    expect(wrapper.attributes()).toMatchObject({
      href: '/workers',
      'aria-label': 'Open',
      class: 'ib',
    })
  })

  it('does not navigate or fire the handler on a disabled link', async () => {
    let clicks = 0
    const wrapper = mount(IconButton, {
      props: { icon: 'ext', label: 'Open', to: '/workers', disabled: true },
      attrs: { onClick: () => clicks++ },
      global,
    })
    expect(wrapper.attributes('aria-disabled')).toBe('true')
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    wrapper.element.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(clicks).toBe(0)
  })

  it('routes an enabled link click through the busy guard exactly once', async () => {
    let clicks = 0
    const wrapper = mount(IconButton, {
      props: { icon: 'ext', label: 'Open', to: '/workers' },
      attrs: { onClick: () => clicks++ },
      global,
    })
    expect(wrapper.attributes('aria-disabled')).toBeUndefined()
    await wrapper.trigger('click')
    expect(clicks).toBe(1)
  })

  it('shows the spinner and busy state on a loading link and blocks its click', async () => {
    let clicks = 0
    const wrapper = mount(IconButton, {
      props: { icon: 'ext', label: 'Open', to: '/workers', loading: true },
      attrs: { onClick: () => clicks++ },
      global,
    })
    expect(wrapper.attributes('aria-busy')).toBe('true')
    expect(wrapper.classes()).toContain('is-loading')
    expect(wrapper.find('svg').classes()).toContain('spin')
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    wrapper.element.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(clicks).toBe(0)
  })
})

describe('ResourceBindingChip', () => {
  it('uses the default label for a kind', () => {
    const wrapper = mount(BindingChip, { props: { kind: 'sv' }, slots: { default: () => ' 1' } })
    expect(wrapper.element.outerHTML).toBe('<span class="bnd sv"><b>SVC</b> 1</span>')
  })

  it('lets the board override the label', () => {
    const wrapper = mount(BindingChip, { props: { kind: 'kv', label: 'SESSIONS' } })
    expect(wrapper.find('b').text()).toBe('SESSIONS')
  })
})

describe('UiMenu', () => {
  it('exposes menu semantics on the container and both item variants', () => {
    const wrapper = mount(Menu, {
      props: { label: 'Row actions' },
      slots: { default: '<button type="button">Open</button>' },
    })
    expect(wrapper.attributes('role')).toBe('menu')
    expect(wrapper.attributes('aria-label')).toBe('Row actions')

    const linked = mount(MenuItem, {
      props: { to: '/workers' },
      slots: { default: 'Open' },
      global,
    })
    expect(linked.attributes('role')).toBe('menuitem')
    expect(linked.attributes('href')).toBe('/workers')
    const action = mount(MenuItem, { slots: { default: 'Rename' }, global })
    expect(action.element.tagName).toBe('BUTTON')
    expect(action.attributes('role')).toBe('menuitem')
    expect(action.attributes('type')).toBe('button')
  })
})

describe('UiTab', () => {
  it('renders navigation only when a destination exists', () => {
    const linked = mount(Tab, {
      props: { to: '/workers', active: true },
      slots: { default: 'Workers' },
      global,
    })
    expect(linked.element.tagName).toBe('A')
    expect(linked.attributes('href')).toBe('/workers')

    const current = mount(Tab, { slots: { default: 'Current' }, global })
    expect(current.element.tagName).toBe('SPAN')
    expect(current.attributes('href')).toBeUndefined()
    expect(current.attributes('aria-current')).toBe('page')
  })
})

describe('UiNum', () => {
  it('makes the exact compacted value available to keyboard and assistive-tech users', () => {
    const wrapper = mount(Num, { props: { value: 1_389_730 } })
    expect(wrapper.text()).toBe('1.39M')
    expect(wrapper.attributes()).toMatchObject({
      title: '1,389,730',
      tabindex: '0',
      'aria-label': '1,389,730',
    })

    const exact = mount(Num, { props: { value: 42 } })
    expect(exact.attributes('tabindex')).toBeUndefined()
    expect(exact.attributes('aria-label')).toBeUndefined()
  })
})

describe('UiErrorDetail', () => {
  const longError = Array.from(
    { length: 40 },
    (_, i) => `line ${i + 1} of the failure output`
  ).join('\n')

  it('renders short errors in full with no expander', () => {
    const w = mount(ErrorDetail, { props: { error: 'preflight failed: checkout dirty' } })
    expect(w.text()).toContain('preflight failed: checkout dirty')
    expect(w.find('button').exists()).toBe(false)
  })

  it('collapses long errors to the first lines and expands on click', async () => {
    const w = mount(ErrorDetail, { props: { error: longError } })
    expect(w.text()).toContain('line 1 of the failure output')
    expect(w.text()).toContain('line 6 of the failure output')
    expect(w.text()).not.toContain('line 7 of the failure output')
    const toggle = w.find('button')
    expect(toggle.text()).toBe('Show all 40 lines')
    await toggle.trigger('click')
    expect(w.text()).toContain('line 40 of the failure output')
    expect(w.find('button').text()).toBe('Collapse')
    await w.find('button').trigger('click')
    expect(w.text()).not.toContain('line 7 of the failure output')
  })
})
