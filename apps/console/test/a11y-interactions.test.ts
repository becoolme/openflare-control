import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  computed,
  defineComponent,
  h,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
} from 'vue'
import ContainerSpecForm from '~/components/ContainerSpecForm.vue'
import D1TableExplorer from '~/components/D1TableExplorer.vue'
import MetricChart from '~/components/MetricChart.vue'
import R2PublicAccessDialog from '~/components/R2PublicAccessDialog.vue'
import ResourceMetricHistory from '~/components/ResourceMetricHistory.vue'
import RowMenu from '~/components/RowMenu.vue'
import TopBar from '~/components/shell/TopBar.vue'
import UiButton from '~/components/ui/Button.vue'
import UiDialog from '~/components/ui/Dialog.vue'
import UiIconButton from '~/components/ui/IconButton.vue'
import TailPage from '~/pages/observability/tail.vue'
import { emptySpecDraft } from '~/utils/standaloneContainers'

const d1Mocks = vi.hoisted(() => ({
  consoleApi: vi.fn(),
  waitForOp: vi.fn(),
}))
vi.mock('~/composables/useConsoleApi', () => ({
  consoleApi: d1Mocks.consoleApi,
  waitForOp: d1Mocks.waitForOp,
  ConsoleApiError: class ConsoleApiError extends Error {},
}))

const routerPush = vi.hoisted(() => vi.fn())
vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-router')>()
  return {
    ...actual,
    useRouter: () => ({
      push: routerPush,
      replace: vi.fn(),
      currentRoute: ref({ path: '/', meta: {} }),
    }),
  }
})

function keydown(el: Element, key: string, init: KeyboardEventInit = {}) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
}

function stubVueAutoImports() {
  for (const [name, value] of Object.entries({
    computed,
    ref,
    watch,
    reactive,
    onMounted,
    onBeforeUnmount,
    definePageMeta: () => undefined,
  }))
    vi.stubGlobal(name, value)
}

afterEach(() => {
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('UiDialog keyboard interaction', () => {
  const Host = defineComponent({
    components: { UiDialog },
    setup() {
      const open = ref(false)
      return { open }
    },
    template: `
      <button class="opener" type="button" @click="open = true">Open details</button>
      <UiDialog :open="open" label="Example dialog" width="320px" @close="open = false">
        <input aria-label="Name">
        <button type="button">Save</button>
      </UiDialog>`,
  })

  it('focuses the dialog, traps Tab, closes on Escape and restores the opener', async () => {
    const w = mount(Host, { attachTo: document.body })
    const opener = w.get<HTMLButtonElement>('.opener')
    opener.element.focus()
    await opener.trigger('click')
    await flushPromises()

    const panel = document.body.querySelector<HTMLElement>('[role="dialog"]')
    expect(panel).not.toBeNull()
    expect(document.activeElement).toBe(panel)

    keydown(panel!, 'Tab')
    const input = document.body.querySelector<HTMLElement>('input[aria-label="Name"]')!
    expect(document.activeElement).toBe(input)
    keydown(input, 'Tab', { shiftKey: true })
    const save = document.body.querySelector<HTMLElement>('button:not(.opener)')!
    expect(document.activeElement).toBe(save)
    keydown(save, 'Tab')
    expect(document.activeElement).toBe(input)

    keydown(input, 'Escape')
    await flushPromises()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(opener.element)
    w.unmount()
  })

  it('restores focus when the backdrop closes the dialog', async () => {
    const w = mount(Host, { attachTo: document.body })
    const opener = w.get<HTMLButtonElement>('.opener')
    opener.element.focus()
    await opener.trigger('click')
    await flushPromises()
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()

    document.body.querySelector<HTMLElement>('.dlg-backdrop')!.click()
    await flushPromises()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(opener.element)
    w.unmount()
  })

  it('moves initial focus to an explicit autofocus control', async () => {
    const w = mount(UiDialog, {
      attachTo: document.body,
      props: { open: true, label: 'Create' },
      slots: {
        default:
          '<input aria-label="First"><input aria-label="Name" autofocus><button>Save</button>',
      },
    })
    await flushPromises()
    expect((document.activeElement as HTMLElement | null)?.getAttribute('aria-label')).toBe('Name')
    w.unmount()
  })

  it('uses the title as the accessible name when no label prop is given', async () => {
    const w = mount(UiDialog, {
      attachTo: document.body,
      props: { open: true, title: 'Delete thing' },
      slots: { default: '<p>Are you sure?</p>' },
    })
    await flushPromises()
    const panel = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    const heading = panel.querySelector<HTMLElement>('.dlg-h')!
    expect(panel.getAttribute('aria-label')).toBeNull()
    expect(panel.getAttribute('aria-labelledby')).toBe(heading.id)
    w.unmount()
  })

  it('prefers a target-naming title slot over a generic label', async () => {
    const w = mount(UiDialog, {
      attachTo: document.body,
      props: { open: true, label: 'Delete', alert: true },
      slots: {
        title: 'Delete mydb?',
        default: '<p>This cannot be undone.</p>',
      },
    })
    await flushPromises()
    const panel = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    const heading = panel.querySelector<HTMLElement>('.dlg-h')!
    expect(heading.textContent).toBe('Delete mydb?')
    expect(panel.getAttribute('aria-label')).toBeNull()
    expect(panel.getAttribute('aria-labelledby')).toBe(heading.id)
    w.unmount()
  })
})

describe('RowMenu keyboard interaction', () => {
  const actions = [
    { key: 'open', label: 'Open' },
    { key: 'copy', label: 'Copy URL' },
    { key: 'delete', label: 'Delete', danger: true },
  ]
  const Host = defineComponent({
    setup() {
      const open = ref(false)
      return () =>
        h('div', [
          h(
            'button',
            { class: 'opener', type: 'button', onClick: () => (open.value = true) },
            'More'
          ),
          open.value
            ? h(RowMenu, {
                actions,
                x: 10,
                y: 10,
                onClose: () => (open.value = false),
                onPick: () => (open.value = false),
              })
            : null,
        ])
    },
  })

  it('focuses the first item, arrows through items and restores focus on Escape', async () => {
    const w = mount(Host, { attachTo: document.body })
    const opener = w.get<HTMLButtonElement>('.opener')
    opener.element.focus()
    await opener.trigger('click')
    await flushPromises()

    const items = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    expect(items()).toHaveLength(3)
    expect(document.activeElement).toBe(items()[0])

    keydown(document.activeElement!, 'ArrowDown')
    expect(document.activeElement).toBe(items()[1])
    keydown(document.activeElement!, 'End')
    expect(document.activeElement).toBe(items()[2])
    keydown(document.activeElement!, 'ArrowDown')
    expect(document.activeElement).toBe(items()[0])
    keydown(document.activeElement!, 'Home')
    expect(document.activeElement).toBe(items()[0])

    keydown(document.activeElement!, 'Escape')
    await flushPromises()
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(opener.element)
    w.unmount()
  })

  it('restores focus to the opener when an item is picked', async () => {
    const w = mount(Host, { attachTo: document.body })
    const opener = w.get<HTMLButtonElement>('.opener')
    opener.element.focus()
    await opener.trigger('click')
    await flushPromises()

    document.body.querySelector<HTMLElement>('[role="menuitem"]')?.click()
    await flushPromises()
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(opener.element)
    w.unmount()
  })

  it('closes on Tab and continues focus from the opener', async () => {
    const TabHost = defineComponent({
      setup() {
        const open = ref(false)
        return () =>
          h('div', [
            h('button', { class: 'before', type: 'button' }, 'Before'),
            h(
              'button',
              { class: 'opener', type: 'button', onClick: () => (open.value = true) },
              'More'
            ),
            h('div', { style: 'display: none' }, [
              h('button', { class: 'hidden-after', type: 'button' }, 'Hidden'),
            ]),
            h('button', { class: 'negative-after', type: 'button', tabindex: -2 }, 'Skipped'),
            h('button', { class: 'after', type: 'button' }, 'After'),
            open.value
              ? h(RowMenu, {
                  actions,
                  x: 10,
                  y: 10,
                  onClose: () => (open.value = false),
                })
              : null,
          ])
      },
    })
    const w = mount(TabHost, { attachTo: document.body })
    const opener = w.get<HTMLButtonElement>('.opener')

    opener.element.focus()
    await opener.trigger('click')
    await flushPromises()
    keydown(document.activeElement!, 'Tab')
    await flushPromises()
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(w.get<HTMLButtonElement>('.after').element)

    opener.element.focus()
    await opener.trigger('click')
    await flushPromises()
    keydown(document.activeElement!, 'Tab', { shiftKey: true })
    await flushPromises()
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(opener.element)
    w.unmount()
  })
})

describe('MetricChart keyboard inspection', () => {
  it('moves the inspected bucket with arrows, Home and End and describes its values', async () => {
    stubVueAutoImports()
    const points = [0.1, 0.2, 0.3].map((v, i) => ({ t: i * 60_000, v }))
    const w = mount(MetricChart, {
      attachTo: document.body,
      props: {
        title: 'CPU',
        series: [{ label: 'cell-1', points }],
        format: (v: number) => `${Math.round(v * 100)}%`,
      },
    })
    const plot = w.get('[data-plot]')
    expect(plot.attributes('tabindex')).toBe('0')
    const describedBy = plot.attributes('aria-describedby')?.split(/\s+/)
    expect(describedBy).toHaveLength(2)
    const instructions = document.getElementById(describedBy![0]!)!
    const live = document.getElementById(describedBy![1]!)!
    expect(instructions.textContent).toContain('arrow keys')
    expect(live.textContent).toBe('')

    keydown(plot.element, 'ArrowLeft')
    await nextTick()
    expect(w.get('[data-tooltip]').text()).toContain('20%')
    expect(live.textContent).toContain('cell-1: 20%')
    keydown(plot.element, 'Home')
    await nextTick()
    expect(w.get('[data-tooltip]').text()).toContain('10%')
    keydown(plot.element, 'End')
    await nextTick()
    expect(w.get('[data-tooltip]').text()).toContain('30%')
    let escapedToParent = false
    plot.element.parentElement!.addEventListener('keydown', () => (escapedToParent = true))
    keydown(plot.element, 'Escape')
    await nextTick()
    expect(w.find('[data-tooltip]').exists()).toBe(false)
    expect(live.textContent).toBe('')
    expect(escapedToParent).toBe(false)

    // Pointer hover remains visual-only: continuously mirroring it into the
    // live region would flood screen readers with announcements.
    keydown(plot.element, 'End')
    await nextTick()
    expect(live.textContent).toContain('30%')
    plot.element.getBoundingClientRect = () => ({ left: 0, width: 600 }) as DOMRect
    plot.element.dispatchEvent(
      new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 600 })
    )
    await nextTick()
    expect(w.find('[data-tooltip]').exists()).toBe(true)
    expect(live.textContent).toBe('')

    // Tabbing away clears both keyboard and pointer tooltips.
    keydown(plot.element, 'End')
    await nextTick()
    expect(w.find('[data-tooltip]').exists()).toBe(true)
    expect(live.textContent).toContain('30%')
    plot.element.dispatchEvent(new FocusEvent('blur'))
    await nextTick()
    expect(w.find('[data-tooltip]').exists()).toBe(false)
    expect(live.textContent).toBe('')
    w.unmount()
  })
})

describe('ResourceMetricHistory keyboard inspection', () => {
  it('inspects buckets with arrows, Home, End, Escape and blur and announces values', async () => {
    stubVueAutoImports()
    const base = Date.UTC(2026, 0, 1, 0, 0, 0)
    const points = [10, 20, 30].map((v, i) => ({
      startMs: base + i * 60_000,
      sampledAtMs: base + i * 60_000 + 1_000,
      values: { sizeBytes: v },
      partial: false,
    }))
    const data = ref({ points })
    vi.stubGlobal('useLazyAsyncData', () => ({
      data,
      status: ref('success'),
      error: ref(null),
      refresh: vi.fn(),
    }))
    const w = mount(ResourceMetricHistory, {
      attachTo: document.body,
      props: { kind: 'd1', path: '/api/v1/d1/db/stats' },
    })
    await flushPromises()
    const plot = w.get('.rh-plot')
    expect(plot.attributes('tabindex')).toBe('0')
    expect(plot.attributes('role')).toBe('group')
    expect(plot.attributes('aria-label')).toContain('Size')
    const describedBy = plot.attributes('aria-describedby')!.split(/\s+/)
    expect(describedBy).toHaveLength(2)
    expect(document.getElementById(describedBy[0]!)?.textContent).toContain('arrow keys')
    const live = w.get('[aria-live="polite"]')
    expect(document.getElementById(describedBy[1]!)).toBe(live.element)
    expect(live.text()).toBe('')

    keydown(plot.element, 'ArrowLeft')
    await nextTick()
    expect(w.get('.rh-tip').text()).toContain('30 B')
    // Local wall-clock rendering in the active locale — the chart time-zone
    // policy is local time, never UTC.
    const expectedTime = new Intl.DateTimeFormat('en', {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
    }).format(base + 2 * 60_000)
    expect(live.text()).toContain(expectedTime)
    expect(live.text()).toContain('30 B')
    keydown(plot.element, 'ArrowLeft')
    await nextTick()
    expect(w.get('.rh-tip').text()).toContain('20 B')
    keydown(plot.element, 'ArrowRight')
    await nextTick()
    expect(w.get('.rh-tip').text()).toContain('30 B')
    keydown(plot.element, 'Home')
    await nextTick()
    expect(w.get('.rh-tip').text()).toContain('10 B')
    keydown(plot.element, 'End')
    await nextTick()
    expect(w.get('.rh-tip').text()).toContain('30 B')

    // Pointer hover stays visual-only: it does not announce in the live region.
    plot.element.getBoundingClientRect = () => ({ left: 0, width: 600 }) as DOMRect
    plot.element.dispatchEvent(
      new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 0 })
    )
    await nextTick()
    expect(w.find('.rh-tip').exists()).toBe(true)
    expect(live.text()).toBe('')

    // Keyboard readout then Escape clears it and keeps the key from the parent.
    keydown(plot.element, 'End')
    await nextTick()
    let escapedToParent = false
    plot.element.parentElement!.addEventListener('keydown', () => (escapedToParent = true))
    keydown(plot.element, 'Escape')
    await nextTick()
    expect(w.find('.rh-tip').exists()).toBe(false)
    expect(live.text()).toBe('')
    expect(escapedToParent).toBe(false)

    // Blur hides the tooltip and clears the readout.
    keydown(plot.element, 'Home')
    await nextTick()
    expect(w.find('.rh-tip').exists()).toBe(true)
    plot.element.dispatchEvent(new FocusEvent('blur'))
    await nextTick()
    expect(w.find('.rh-tip').exists()).toBe(false)
    expect(live.text()).toBe('')

    // A shorter series (for example after a period change) clamps navigation.
    keydown(plot.element, 'End')
    await nextTick()
    data.value = { points: points.slice(0, 2) }
    await nextTick()
    keydown(plot.element, 'ArrowLeft')
    await nextTick()
    expect(w.get('.rh-tip').text()).toContain('10 B')
    w.unmount()
  })
})

describe('ResourceMetricHistory single bucket and zero-width plot', () => {
  it('centers a single-bucket dot and ignores pointer moves on a collapsed plot', async () => {
    stubVueAutoImports()
    const base = Date.UTC(2026, 0, 1, 0, 0, 0)
    const data = ref({
      points: [
        {
          startMs: base,
          sampledAtMs: base + 1_000,
          values: { sizeBytes: 10 },
          partial: false,
        },
      ],
    })
    vi.stubGlobal('useLazyAsyncData', () => ({
      data,
      status: ref('success'),
      error: ref(null),
      refresh: vi.fn(),
    }))
    const w = mount(ResourceMetricHistory, {
      props: { kind: 'd1', path: '/api/v1/d1/db/stats' },
    })
    await flushPromises()
    const dot = w.get('.rh-dot')
    expect((dot.element as HTMLElement).style.left).toBe('50%')
    const plot = w.get('.rh-plot')
    expect(plot.attributes('aria-describedby')).toBeTruthy()
    plot.element.getBoundingClientRect = () => ({ left: 0, width: 0 }) as DOMRect
    await plot.trigger('pointermove', { clientX: 100 })
    expect(w.find('.rh-tip').exists()).toBe(false)
    w.unmount()
  })
})

describe('D1 table cell inspection', () => {
  function mockD1Op() {
    d1Mocks.consoleApi.mockImplementation(
      async (_path: string, init?: { body?: { sql?: string } }) => {
        const sql = init?.body?.sql ?? ''
        return { opId: sql.startsWith('SELECT COUNT') ? 'data' : 'schema' }
      }
    )
    d1Mocks.waitForOp.mockImplementation(async (_cell: string, opId: string) => {
      if (opId === 'data') {
        return {
          status: 'DONE',
          result: {
            results: [
              { results: [{ n: 1 }], meta: {} },
              { results: [{ id: 1, note: 'a long value' }], meta: {} },
            ],
          },
        }
      }
      return {
        status: 'DONE',
        result: {
          results: [
            {
              results: [
                { cid: 0, name: 'id', type: 'INTEGER', notnull: 0, dflt_value: null, pk: 1 },
              ],
              meta: {},
            },
            { results: [], meta: {} },
            { results: [], meta: {} },
            {
              results: [{ type: 'table', sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY)' }],
              meta: {},
            },
          ],
        },
      }
    })
  }

  it('exposes each truncated value through a named button', async () => {
    stubVueAutoImports()
    mockD1Op()
    const w = mount(D1TableExplorer, {
      props: { cell: 'cell-1', database: 'db-1', table: 'notes' },
    })
    await flushPromises()
    const button = w.get('button[aria-label="Inspect note in row 1"]')
    expect(button.text()).toBe('a long value')
    await button.trigger('click')
    expect(w.emitted('inspect')).toEqual([['note — row 1', 'a long value']])
    w.unmount()
  })
})

describe('ContainerSpecForm custom instance preset', () => {
  it('keeps Current available after another preset is chosen', async () => {
    stubVueAutoImports()
    const custom = { vcpuMicros: 750_000, memoryMib: 768, diskMb: 3000 }
    const spec = ref({ ...emptySpecDraft(), instancePreset: 'custom' })
    const Host = defineComponent({
      setup() {
        return () =>
          h(ContainerSpecForm, { modelValue: spec.value, currentInstance: custom, teamId: null })
      },
    })
    const w = mount(Host)
    const current = () => w.findAll('[role="radio"]').find((b) => b.text().includes('Current'))!
    expect(current().attributes('aria-checked')).toBe('true')
    await w.findAll('[role="radio"]')[0]!.trigger('click')
    expect(spec.value.instancePreset).toBe('xs')
    expect(current().exists()).toBe(true)
    expect(current().attributes('aria-checked')).toBe('false')
    await current().trigger('click')
    expect(spec.value.instancePreset).toBe('custom')
    expect(current().attributes('aria-checked')).toBe('true')
    w.unmount()
  })
})

describe('ContainerSpecForm validation rows', () => {
  it('keeps blur validation attached to a port row when an earlier row is removed', async () => {
    stubVueAutoImports()
    const spec = ref(emptySpecDraft())
    const Host = defineComponent({
      setup: () => () => h(ContainerSpecForm, { modelValue: spec.value, teamId: null }),
    })
    const w = mount(Host, { global: { components: { UiButton } } })
    await w
      .findAll('button')
      .find((button) => button.text().includes('Add port'))!
      .trigger('click')
    await flushPromises()

    let rows = w.findAll('[data-port-row]')
    expect(rows).toHaveLength(2)
    const secondName = rows[1]!.findAll('input')[0]!
    await secondName.setValue('BAD NAME')
    await secondName.trigger('focusout')
    await flushPromises()
    expect(rows[1]!.text()).toContain('Port name must be a lowercase DNS label')

    await rows[0]!.find('button').trigger('click')
    await flushPromises()
    rows = w.findAll('[data-port-row]')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.text()).toContain('Port name must be a lowercase DNS label')
    expect(rows[0]!.findAll('input')[0]!.attributes('aria-invalid')).toBe('true')
    w.unmount()
  })
})

describe('R2PublicAccessDialog accessible names', () => {
  it('names the domain input and every removal button', async () => {
    stubVueAutoImports()
    vi.stubGlobal('useAction', () => ({ pending: ref(false), run: vi.fn() }))
    vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
    const w = mount(R2PublicAccessDialog, {
      attachTo: document.body,
      props: {
        cell: 'cell-1',
        bucket: {
          bucket_name: 'files',
          bucket_id: 'b1',
          team_id: 'team-1',
          cluster_id: 'cell-1',
          created_at: '',
          public_access: true,
          domains: ['files.example.com', 'cdn.example.com'],
        },
      },
      global: { components: { UiIconButton } },
    })
    await flushPromises()
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    const domainInput = dialog.querySelector<HTMLInputElement>('.domain-add input')!
    expect(dialog.querySelector(`label[for="${domainInput.id}"]`)?.textContent).toBe(
      'Domain hostname (leave blank for automatic)'
    )
    const removals = [...dialog.querySelectorAll<HTMLElement>('.domain-row button')]
    expect(removals.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Remove files.example.com',
      'Remove cdn.example.com',
    ])
    w.unmount()
  })
})

describe('command palette keyboard interaction', () => {
  const featureOn = ref<Record<string, boolean>>({})
  const cellRefs = {
    cells: ref([{ cellId: 'cell-1', status: 'ACTIVE' }]),
    cellId: ref('cell-1'),
    activeCell: ref('cell-1'),
    pending: ref(false),
    error: ref<string | null>(null),
    refresh: vi.fn(),
  }
  const teamRefs = {
    teams: ref([{ teamId: 'team-1', name: 'Team 1' }]),
    teamId: ref('team-1'),
    pending: ref(false),
    error: ref<string | null>(null),
    refresh: vi.fn(),
  }

  beforeEach(() => {
    featureOn.value = { apps: true, browserRun: true, analytics: true }
    routerPush.mockReset()
    cellRefs.cells.value = [{ cellId: 'cell-1', status: 'ACTIVE' }]
    cellRefs.cellId.value = 'cell-1'
    cellRefs.activeCell.value = 'cell-1'
    cellRefs.pending.value = false
    cellRefs.error.value = null
    cellRefs.refresh.mockReset()
    teamRefs.teams.value = [{ teamId: 'team-1', name: 'Team 1' }]
    teamRefs.pending.value = false
    teamRefs.error.value = null
    teamRefs.refresh.mockReset()
    vi.stubGlobal('useCellSelection', () => cellRefs)
    vi.stubGlobal('useTeamSelection', () => teamRefs)
    vi.stubGlobal('useConsoleAuth', () => ({
      principal: ref(null),
      legacyBasicAuth: ref(false),
      refresh: vi.fn(),
      signOut: vi.fn(),
    }))
    vi.stubGlobal('useToasts', () => ({ err: vi.fn() }))
    vi.stubGlobal('useFeatures', () => ({
      on: (id: string) => featureOn.value[id] !== false,
      status: (id: string) => (featureOn.value[id] === false ? 'off' : 'on'),
      resolving: ref(false),
      error: ref(null),
      loaded: ref(true),
      resolve: vi.fn(async () => undefined),
      refresh: vi.fn(async () => undefined),
    }))
    vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
    vi.stubGlobal('useTheme', () => ({ theme: ref('light'), toggleTheme: vi.fn() }))
    vi.stubGlobal(
      'consoleApi',
      vi.fn(async () => ({ workers: [] }))
    )
  })

  it('moves focus through results and returns focus to Search on Escape', async () => {
    const w = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    const search = w.get<HTMLButtonElement>('button.search')
    await search.trigger('click')
    await flushPromises()

    const dialog = document.body.querySelector<HTMLElement>('.dlg')!
    const input = dialog.querySelector<HTMLInputElement>('input')!
    expect(document.activeElement).toBe(input)
    const links = () => [...dialog.querySelectorAll<HTMLElement>('.pal-item')]
    expect(links().length).toBeGreaterThan(3)

    keydown(input, 'ArrowDown')
    await nextTick()
    expect(document.activeElement).toBe(links()[1])
    keydown(document.activeElement!, 'ArrowUp')
    expect(document.activeElement).toBe(links()[0])
    keydown(document.activeElement!, 'End')
    expect(document.activeElement).toBe(links().at(-1))
    keydown(document.activeElement!, 'Home')
    expect(document.activeElement).toBe(links()[0])

    keydown(document.activeElement!, 'Escape')
    await flushPromises()
    expect(document.body.querySelector('.dlg')).toBeNull()
    expect(document.activeElement).toBe(search.element)
    w.unmount()
  })

  function setPaletteQuery(input: HTMLInputElement, value: string) {
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  function paletteLinkLabels(dialog: HTMLElement) {
    return [...dialog.querySelectorAll('.pal-item')].map((el) => el.textContent ?? '')
  }

  it('omits pages owned by a feature that is not on', async () => {
    featureOn.value = { apps: false, browserRun: false, analytics: true }
    const w = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    await w.get('button.search').trigger('click')
    await flushPromises()
    const dialog = document.body.querySelector<HTMLElement>('.dlg')!
    const labels = paletteLinkLabels(dialog).join('\n')
    expect(labels).not.toContain('Apps')
    expect(labels).not.toContain('Projects')
    expect(labels).not.toContain('Browser Run')
    expect(labels).toContain('Analytics Engine')
    expect(labels).toContain('Workers')
    w.unmount()
  })
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }
  const workersOf = (name: string) => ({ workers: [{ name, teamId: 'team-1' }] })

  it("does not offer the previous cell's workers while the next cell loads after reopening", async () => {
    const cell2 = deferred<ReturnType<typeof workersOf>>()
    const api = vi.fn(async (path: string) => {
      if (path.includes('cell-2')) return cell2.promise
      return workersOf('alpha-only')
    })
    vi.stubGlobal('consoleApi', api)
    cellRefs.cells.value = [
      { cellId: 'cell-1', status: 'ACTIVE' },
      { cellId: 'cell-2', status: 'ACTIVE' },
    ]
    const w = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    const search = w.get<HTMLButtonElement>('button.search')

    await search.trigger('click')
    await flushPromises()
    let dialog = document.body.querySelector<HTMLElement>('.dlg')!
    let input = dialog.querySelector<HTMLInputElement>('input')!
    setPaletteQuery(input, 'alpha-only')
    await nextTick()
    expect(paletteLinkLabels(dialog).some((label) => label.includes('alpha-only'))).toBe(true)

    keydown(input, 'Escape')
    await flushPromises()
    expect(document.body.querySelector('.dlg')).toBeNull()

    cellRefs.cellId.value = 'cell-2'
    cellRefs.activeCell.value = 'cell-2'
    await search.trigger('click')
    await flushPromises()
    dialog = document.body.querySelector<HTMLElement>('.dlg')!
    input = dialog.querySelector<HTMLInputElement>('input')!
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-2/workers')

    // Searching immediately, before cell-2's list arrives, must not offer
    // cell-1's worker — but static pages stay searchable.
    setPaletteQuery(input, 'alpha-only')
    await nextTick()
    expect(paletteLinkLabels(dialog).some((label) => label.includes('alpha-only'))).toBe(false)
    setPaletteQuery(input, 'KV')
    await nextTick()
    expect(paletteLinkLabels(dialog).some((label) => label.includes('KV'))).toBe(true)

    cell2.resolve(workersOf('beta-only'))
    await flushPromises()
    setPaletteQuery(input, 'beta-only')
    await nextTick()
    expect(paletteLinkLabels(dialog).some((label) => label.includes('beta-only'))).toBe(true)
    setPaletteQuery(input, 'alpha-only')
    await nextTick()
    expect(paletteLinkLabels(dialog).some((label) => label.includes('alpha-only'))).toBe(false)
    w.unmount()
  })

  it('ignores a late response for the previous cell after a switch while open', async () => {
    const cell1 = deferred<ReturnType<typeof workersOf>>()
    const api = vi.fn(async (path: string) => {
      if (path.includes('cell-1')) return cell1.promise
      return workersOf('beta-only')
    })
    vi.stubGlobal('consoleApi', api)
    cellRefs.cells.value = [
      { cellId: 'cell-1', status: 'ACTIVE' },
      { cellId: 'cell-2', status: 'ACTIVE' },
    ]
    const w = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    const search = w.get<HTMLButtonElement>('button.search')

    await search.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-1/workers')
    expect(document.body.querySelector('.dlg input')).not.toBeNull()

    // Switch cells with the palette still open, then let the old fetch land.
    cellRefs.cellId.value = 'cell-2'
    cellRefs.activeCell.value = 'cell-2'
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-2/workers')
    cell1.resolve(workersOf('alpha-only'))
    await flushPromises()

    const dialog = document.body.querySelector<HTMLElement>('.dlg')!
    const input = dialog.querySelector<HTMLInputElement>('input')!
    setPaletteQuery(input, 'alpha-only')
    await nextTick()
    expect(paletteLinkLabels(dialog).some((label) => label.includes('alpha-only'))).toBe(false)
    setPaletteQuery(input, 'beta-only')
    await nextTick()
    expect(paletteLinkLabels(dialog).some((label) => label.includes('beta-only'))).toBe(true)
    w.unmount()
  })

  it('ignores a late failure for the previous cell after a switch while open', async () => {
    const cell1 = deferred<ReturnType<typeof workersOf>>()
    const api = vi.fn(async (path: string) => {
      if (path.includes('cell-1')) return cell1.promise
      return workersOf('beta-only')
    })
    vi.stubGlobal('consoleApi', api)
    cellRefs.cells.value = [
      { cellId: 'cell-1', status: 'ACTIVE' },
      { cellId: 'cell-2', status: 'ACTIVE' },
    ]
    const w = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    const search = w.get<HTMLButtonElement>('button.search')

    await search.trigger('click')
    await flushPromises()
    cellRefs.cellId.value = 'cell-2'
    cellRefs.activeCell.value = 'cell-2'
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/v1/cells/cell-2/workers')

    cell1.reject(new Error('cell-1 workers failed'))
    await flushPromises()

    const dialog = document.body.querySelector<HTMLElement>('.dlg')!
    expect(dialog.querySelector('[role="alert"]')).toBeNull()
    const input = dialog.querySelector<HTMLInputElement>('input')!
    setPaletteQuery(input, 'beta-only')
    await nextTick()
    expect(paletteLinkLabels(dialog).some((label) => label.includes('beta-only'))).toBe(true)
    w.unmount()
  })

  it('keeps Home and End in Search as caret keys while preserving them on results', async () => {
    const w = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    const search = w.get<HTMLButtonElement>('button.search')
    await search.trigger('click')
    await flushPromises()

    const dialog = document.body.querySelector<HTMLElement>('.dlg')!
    const input = dialog.querySelector<HTMLInputElement>('input')!
    const links = () => [...dialog.querySelectorAll<HTMLElement>('.pal-item')]
    expect(document.activeElement).toBe(input)

    for (const key of ['Home', 'End'] as const) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      input.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
      expect(document.activeElement).toBe(input)
    }

    // On a result, Home/End still jump to the first/last item.
    keydown(input, 'ArrowDown')
    await nextTick()
    keydown(document.activeElement!, 'End')
    expect(document.activeElement).toBe(links().at(-1))
    keydown(document.activeElement!, 'Home')
    expect(document.activeElement).toBe(links()[0])
    w.unmount()
  })

  it('traps Tab in both directions inside the palette', async () => {
    const w = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    const search = w.get<HTMLButtonElement>('button.search')
    await search.trigger('click')
    await flushPromises()

    const dialog = document.body.querySelector<HTMLElement>('.dlg')!
    const input = dialog.querySelector<HTMLInputElement>('input')!
    const links = () => [...dialog.querySelectorAll<HTMLElement>('.pal-item')]

    // Shift+Tab from Search wraps to the last result instead of leaving.
    input.focus()
    keydown(input, 'Tab', { shiftKey: true })
    expect(document.activeElement).toBe(links().at(-1))
    expect(dialog.contains(document.activeElement)).toBe(true)
    await nextTick()
    expect(links().at(-1)!.classList.contains('is-active')).toBe(true)

    // Tab from the last result wraps back to Search.
    keydown(document.activeElement!, 'Tab')
    expect(document.activeElement).toBe(input)

    // Landing on a middle result by Tab highlights that result.
    links()[2]!.focus()
    await nextTick()
    expect(links()[2]!.classList.contains('is-active')).toBe(true)

    // With no matches, Search is the only stop and Tab/Shift+Tab stay put.
    setPaletteQuery(input, 'zzz-no-match')
    await nextTick()
    expect(links()).toHaveLength(0)
    input.focus()
    keydown(input, 'Tab', { shiftKey: true })
    expect(document.activeElement).toBe(input)
    keydown(input, 'Tab')
    expect(document.activeElement).toBe(input)
    w.unmount()
  })

  it('ignores composing Enter but activates on a plain Enter', async () => {
    const w = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    const search = w.get<HTMLButtonElement>('button.search')
    await search.trigger('click')
    await flushPromises()

    const dialog = document.body.querySelector<HTMLElement>('.dlg')!
    const input = dialog.querySelector<HTMLInputElement>('input')!
    input.focus()

    // Navigation keys during composition belong to the input method too.
    keydown(input, 'ArrowDown', { isComposing: true })
    expect(document.activeElement).toBe(input)

    keydown(input, 'Enter', { isComposing: true })
    await flushPromises()
    expect(document.body.querySelector('.dlg')).not.toBeNull()
    expect(routerPush).not.toHaveBeenCalled()

    keydown(input, 'Enter')
    await flushPromises()
    // Commands lead the list; the first one opens the app deploy flow.
    expect(routerPush).toHaveBeenCalledWith('/apps/new')
    expect(document.body.querySelector('.dlg')).toBeNull()
    expect(document.activeElement).toBe(search.element)
    w.unmount()
  })

  it('shows team and cell fetch failures with retry instead of empty pickers', async () => {
    cellRefs.cells.value = []
    teamRefs.teams.value = []
    cellRefs.error.value = 'cells endpoint down'
    teamRefs.error.value = 'teams endpoint down'
    const w = mount(TopBar, {
      attachTo: document.body,
      props: { crumbs: [] },
      global: {
        components: { UiButton: { template: '<button v-bind="$attrs"><slot /></button>' } },
      },
    })
    await flushPromises()

    const teamError = w.get('[data-test="team-load-error"]')
    const cellError = w.get('[data-test="cell-load-error"]')
    expect(teamError.text()).toContain('teams failed to load')
    expect(teamError.attributes('title')).toBe('teams endpoint down')
    expect(cellError.text()).toContain('cells failed to load')
    expect(cellError.attributes('title')).toBe('cells endpoint down')
    expect(w.text()).not.toContain('no team')
    expect(w.text()).not.toContain('no cell')

    teamRefs.refresh.mockImplementation(() => {
      teamRefs.error.value = null
      teamRefs.teams.value = [{ teamId: 'team-1', name: 'Team 1' }]
    })
    cellRefs.refresh.mockImplementation(() => {
      cellRefs.error.value = null
      cellRefs.cells.value = [{ cellId: 'cell-1', status: 'ACTIVE' }]
    })
    const retryIn = (error: typeof teamError) =>
      w.findAll('button').find((button) => error.element.parentElement?.contains(button.element))!
    await retryIn(teamError).trigger('click')
    await retryIn(cellError).trigger('click')
    await flushPromises()
    expect(w.find('[data-test="team-load-error"]').exists()).toBe(false)
    expect(w.find('[data-test="cell-load-error"]').exists()).toBe(false)
    expect(w.text()).toContain('Team 1')
    expect(w.text()).toContain('cell-1')
    w.unmount()
  })

  it('uses the fallback active cell when no cell cookie is selected yet', () => {
    cellRefs.cellId.value = null
    cellRefs.activeCell.value = 'cell-1'
    const w = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    expect(w.get('[data-test="cell-status"]').text()).toContain('active')
    expect(w.get('[data-test="cell-status"]').classes()).toContain('ok')
    w.unmount()
  })

  it('renders the active cell status as text instead of an always-healthy dot', async () => {
    const active = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    expect(active.get('[data-test="cell-status"]').text()).toContain('active')
    expect(active.get('[data-test="cell-status"]').classes()).toContain('ok')
    active.unmount()

    cellRefs.cells.value = [{ cellId: 'cell-1', status: 'DRAINING' }]
    const draining = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    expect(draining.get('[data-test="cell-status"]').text()).toContain('draining')
    expect(draining.get('[data-test="cell-status"]').classes()).toContain('warn')
    draining.unmount()

    cellRefs.cells.value = [{ cellId: 'cell-1', status: 'LOST' }]
    const lost = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    expect(lost.get('[data-test="cell-status"]').text()).toContain('lost')
    expect(lost.get('[data-test="cell-status"]').classes()).toContain('err')
    lost.unmount()

    cellRefs.cells.value = [{ cellId: 'cell-1' }]
    const unknown = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    expect(unknown.get('[data-test="cell-status"]').text()).toContain('status unknown')
    expect(unknown.get('[data-test="cell-status"]').classes()).toContain('neu')
    unknown.unmount()
  })

  it('names the chosen cell by id only, since the badge already shows its status', () => {
    cellRefs.cells.value = [
      { cellId: 'cell-1', status: 'DRAINING' },
      { cellId: 'cell-2', status: 'ACTIVE' },
      { cellId: 'cell-3', status: 'LOST' },
    ]
    const w = mount(TopBar, { attachTo: document.body, props: { crumbs: [] } })
    const labels = w
      .findAll('option')
      .map((o) => o.text())
      .filter((text) => text.includes('cell-'))
    expect(labels).toEqual(['cell-1', 'cell-2', 'lost · cell-3'])
    expect(w.get('[data-test="cell-status"]').text()).toContain('draining')
    w.unmount()
  })
})

describe('live tail filter labels', () => {
  it('names both text inputs', () => {
    stubVueAutoImports()
    vi.stubGlobal('useRoute', () => ({ path: '/observability/tail', query: {} }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('useTeamSelection', () => ({ activeTeam: ref('team-1') }))
    vi.stubGlobal(
      'EventSource',
      class {
        onopen: (() => void) | null = null
        onerror: (() => void) | null = null
        addEventListener() {}
        close() {}
      }
    )
    const w = mount(TailPage)
    expect(w.get('input[aria-label="Worker ids"]').exists()).toBe(true)
    expect(w.get('input[aria-label="Message contains"]').exists()).toBe(true)
    w.unmount()
  })
})
