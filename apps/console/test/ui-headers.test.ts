import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { h } from 'vue'
import CardHeader from '~/components/ui/CardHeader.vue'
import DialogActions from '~/components/ui/DialogActions.vue'
import PageHeader from '~/components/ui/PageHeader.vue'
import PanelHeader from '~/components/ui/PanelHeader.vue'

describe('UiPageHeader', () => {
  it('renders eyebrow, h1 title, subtitle and actions', () => {
    const w = mount(PageHeader, {
      props: { eyebrow: 'Workers', title: 'api', subtitle: 'Edge function' },
      slots: { actions: () => h('button', 'Deploy') },
    })
    expect(w.classes()).toContain('pg-head')
    expect(w.find('.pg-eyebrow').text()).toBe('Workers')
    expect(w.find('h1.pg-t').text()).toBe('api')
    expect(w.find('p.pg-sub').text()).toBe('Edge function')
    expect(w.find('.pg-head-acts button').text()).toBe('Deploy')
  })

  it('omits empty eyebrow, subtitle and actions', () => {
    const w = mount(PageHeader, { props: { title: 'Overview' } })
    expect(w.find('.pg-eyebrow').exists()).toBe(false)
    expect(w.find('.pg-sub').exists()).toBe(false)
    expect(w.find('.pg-head-acts').exists()).toBe(false)
  })

  it('lets slots replace the title and subtitle', () => {
    const w = mount(PageHeader, {
      slots: { title: () => h('code', 'db-1'), subtitle: () => 'rich', below: () => h('nav', 'x') },
    })
    expect(w.find('h1.pg-t code').text()).toBe('db-1')
    expect(w.find('.pg-sub').text()).toBe('rich')
    expect(w.find('.pg-head-main nav').exists()).toBe(true)
  })
})

describe('UiPanelHeader', () => {
  it('renders header.pnl-h with title, subtitle and actions', () => {
    const w = mount(PanelHeader, {
      props: { title: 'Domains', subtitle: 'Routes to this worker' },
      slots: { actions: () => h('button', 'Add') },
    })
    expect(w.element.tagName).toBe('HEADER')
    expect(w.classes()).toContain('pnl-h')
    expect(w.find('.pnl-hd h2.pnl-t').text()).toBe('Domains')
    expect(w.find('.pnl-hd p.pnl-sub').text()).toBe('Routes to this worker')
    expect(w.find('.pnl-acts button').text()).toBe('Add')
  })

  it('honours level and tag, and skips the wrapper without a subtitle', () => {
    const w = mount(PanelHeader, { props: { title: 'Logs', level: 'h3', tag: 'div' } })
    expect(w.element.tagName).toBe('DIV')
    expect(w.find('h3.pnl-t').text()).toBe('Logs')
    expect(w.find('.pnl-hd').exists()).toBe(false)
    expect(w.find('.pnl-acts').exists()).toBe(false)
  })
})

describe('UiDialogActions', () => {
  it('renders .dlg-acts with an optional start slot', () => {
    const w = mount(DialogActions, {
      slots: { default: () => h('button', 'Save'), start: () => h('span', 'Saved') },
    })
    expect(w.classes()).toContain('dlg-acts')
    expect(w.find('.dlg-acts-l span').text()).toBe('Saved')
    expect(w.find('button').text()).toBe('Save')
    expect(mount(DialogActions).find('.dlg-acts-l').exists()).toBe(false)
  })
})

describe('UiCardHeader', () => {
  it('renders the title with a hint, a value and slot content', () => {
    const w = mount(CardHeader, { props: { title: 'Ports', hint: 'TCP only', value: 3 } })
    expect(w.classes()).toContain('ch-h')
    expect(w.find('span.t').text()).toBe('Ports')
    expect(w.find('span.ch-hint').text()).toBe('TCP only')
    expect(w.find('span.v').text()).toBe('3')
    expect(w.find('.ch-hd').exists()).toBe(false)
  })

  it('groups title and hint left when slot content sits right', () => {
    const w = mount(CardHeader, {
      props: { title: 'Platform update', hint: 'API and runtime', mono: true },
      slots: { default: () => h('button', 'Check') },
    })
    expect(w.find('.ch-hd span.t.mono').text()).toBe('Platform update')
    expect(w.find('.ch-hd span.ch-hint').text()).toBe('API and runtime')
    expect(w.find('.ch-h > button').text()).toBe('Check')
    expect(w.find('span.v').exists()).toBe(false)
  })
})
