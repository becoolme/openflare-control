import { enableAutoUnmount, mount } from '@vue/test-utils'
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
  useTemplateRef,
  watch,
} from 'vue'
import TailPage from '~/pages/observability/tail.vue'
import { useI18n } from '~/composables/useI18n'
import { zhCN } from '~/locales/zh-CN'

enableAutoUnmount(afterEach)
afterEach(() => useI18n().setLocale('en'))

const ButtonStub = defineComponent({
  props: {
    disabled: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
  },
  setup(props, { attrs, slots }) {
    return () =>
      h('button', { ...attrs, disabled: props.disabled || props.loading }, slots.default?.())
  },
})
const BadgeStub = defineComponent({
  setup(_, { attrs, slots }) {
    return () => h('span', { ...attrs }, slots.default?.())
  },
})
const SelectStub = { props: ['modelValue'], template: '<select><slot /></select>' }

function stubVueGlobals() {
  for (const [name, value] of Object.entries({
    computed,
    ref,
    reactive,
    useTemplateRef,
    watch,
    onMounted,
    onBeforeUnmount,
    definePageMeta: () => undefined,
  })) {
    vi.stubGlobal(name, value)
  }
}

function buttonWith(wrapper: ReturnType<typeof mount>, text: string) {
  return wrapper.findAll('button').find((b) => b.text().includes(text))
}

/* Live tail ---------------------------------------------------------------- */

describe('live tail stale error', () => {
  class FakeEventSource {
    static instances: FakeEventSource[] = []
    static CLOSED = 2
    onopen: (() => void) | null = null
    onerror: (() => void) | null = null
    readyState = 0
    handlers = new Map<string, ((event: { data: string }) => void)[]>()
    constructor(public url: string) {
      FakeEventSource.instances.push(this)
    }
    addEventListener(type: string, handler: (event: { data: string }) => void) {
      const list = this.handlers.get(type) ?? []
      list.push(handler)
      this.handlers.set(type, list)
    }
    emit(type: string, data: unknown) {
      for (const handler of this.handlers.get(type) ?? []) handler({ data: JSON.stringify(data) })
    }
    close() {
      this.readyState = 2
    }
  }

  beforeEach(() => {
    FakeEventSource.instances = []
    stubVueGlobals()
    vi.stubGlobal('EventSource', FakeEventSource)
    vi.stubGlobal('useRoute', () => ({ query: {} }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('useTeamSelection', () => ({ activeTeam: ref<string | null>(null) }))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('clears the interrupted message when a transient interruption reopens', async () => {
    const wrapper = mount(TailPage, {
      global: { stubs: { UiBadge: BadgeStub, UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    const status = wrapper.get('[data-testid="tail-connection-status"]')
    expect(status.attributes('role')).toBe('status')
    const es = FakeEventSource.instances.at(-1)!
    es.readyState = 0
    es.onerror!()
    await nextTick()
    expect(wrapper.text()).toContain(
      'Connection interrupted; the browser will retry automatically.'
    )
    expect(wrapper.get('[data-testid="tail-connection-badge"]').text()).toBe('retrying')
    expect(wrapper.text()).not.toContain('Waiting for matching log records…')
    expect(wrapper.get('[data-testid="tail-empty"]').text()).toBe(
      'Connection interrupted; waiting for the browser to reconnect…'
    )
    expect(status.text()).toBe(
      'Live tail connection interrupted; the browser is retrying automatically.'
    )
    es.onopen!()
    await nextTick()
    expect(wrapper.text()).not.toContain('Connection interrupted')
    expect(wrapper.text()).not.toContain('retrying')
    expect(wrapper.get('[data-testid="tail-connection-badge"]').text()).toBe('connected')
    expect(wrapper.get('[data-testid="tail-empty"]').text()).toBe(
      'Waiting for matching log records…'
    )
    expect(status.text()).toBe('Live tail connected.')
  })

  it('shows a persistent stopped state for a closed source and reconnects once manually', async () => {
    const wrapper = mount(TailPage, {
      global: { stubs: { UiBadge: BadgeStub, UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    const first = FakeEventSource.instances.at(-1)!
    first.readyState = 2
    first.onerror!()
    await nextTick()

    expect(wrapper.get('[data-testid="tail-connection-badge"]').text()).toBe('stopped')
    expect(wrapper.text()).toContain('Live tail stopped. Select Reconnect to start a new stream.')
    expect(wrapper.text()).toContain(
      'Live tail is stopped. Select Reconnect to start a new stream.'
    )
    expect(wrapper.text()).not.toContain('the browser will retry automatically')
    expect(wrapper.text()).not.toContain('Waiting for matching log records…')
    expect(wrapper.get('[data-testid="tail-connection-status"]').text()).toBe(
      'Live tail stopped. Select Reconnect to start a new stream.'
    )

    const before = FakeEventSource.instances.length
    await buttonWith(wrapper, 'Reconnect')!.trigger('click')
    await nextTick()
    expect(FakeEventSource.instances.length).toBe(before + 1)
    const second = FakeEventSource.instances.at(-1)!
    expect(second).not.toBe(first)
    expect(wrapper.text()).toContain('connecting')

    second.onopen!()
    await nextTick()
    expect(wrapper.get('[data-testid="tail-connection-badge"]').text()).toBe('connected')
    expect(wrapper.text()).not.toContain(
      'Live tail stopped. Select Reconnect to start a new stream.'
    )
  })

  it('shows connecting before the first open and reconnects manually', async () => {
    const wrapper = mount(TailPage, {
      global: { stubs: { UiBadge: BadgeStub, UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    const badge = wrapper.get('[data-testid="tail-connection-badge"]')
    expect(badge.text()).toBe('connecting')

    const first = FakeEventSource.instances.at(-1)!
    first.onopen!()
    await nextTick()
    expect(badge.text()).toBe('connected')
    first.emit('log', {
      id: '1',
      workerId: 'team-1:api',
      tsMs: 1000,
      level: 'info',
      message: 'before reconnect',
      status: null,
      country: null,
      clientIp: null,
    })
    await nextTick()
    expect(wrapper.text()).toContain('before reconnect')

    await buttonWith(wrapper, 'Reconnect')!.trigger('click')
    await nextTick()
    const second = FakeEventSource.instances.at(-1)!
    expect(second).not.toBe(first)
    expect(badge.text()).toBe('connecting')
    expect(wrapper.text()).not.toContain('before reconnect')

    second.onopen!()
    await nextTick()
    expect(badge.text()).toBe('connected')
  })

  it('clears rows on a filter change and ignores the stale source', async () => {
    const query = reactive<Record<string, string>>({})
    vi.stubGlobal('useRoute', () => ({ path: '/observability/tail', query }))
    const wrapper = mount(TailPage, {
      global: { stubs: { UiBadge: BadgeStub, UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    const row = (id: string, message: string) => ({
      id,
      workerId: 'team-1:api',
      tsMs: 1000,
      level: 'info',
      message,
      status: null,
      country: null,
      clientIp: null,
    })
    const first = FakeEventSource.instances.at(-1)!
    first.emit('log', row('1', 'pre-filter row'))
    await nextTick()
    expect(wrapper.text()).toContain('pre-filter row')

    query.q = 'needle'
    await nextTick()
    await nextTick()
    const second = FakeEventSource.instances.at(-1)!
    expect(second).not.toBe(first)
    expect(wrapper.text()).not.toContain('pre-filter row')
    expect(wrapper.text()).toContain('connecting')

    first.emit('log', row('2', 'stale source row'))
    await nextTick()
    expect(wrapper.text()).not.toContain('stale source row')

    second.emit('log', row('3', 'post-filter row'))
    await nextTick()
    expect(wrapper.text()).toContain('post-filter row')
    expect(wrapper.text()).not.toContain('pre-filter row')
    const cell = wrapper.findAll('td').find((td) => td.text() === 'post-filter row')
    expect(cell?.attributes('title')).toBe('post-filter row')
  })

  it('buffers records while paused, shows a count and resumes from the buffer', async () => {
    const wrapper = mount(TailPage, {
      global: { stubs: { UiBadge: BadgeStub, UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    const es = FakeEventSource.instances.at(-1)!
    const row = (id: string, message: string) => ({
      id,
      workerId: 'team-1:api',
      tsMs: 1000,
      level: 'info',
      message,
      status: null,
      country: null,
      clientIp: null,
    })
    es.emit('log', row('1', 'first visible'))
    await nextTick()
    expect(wrapper.text()).toContain('first visible')

    await buttonWith(wrapper, 'Pause display')!.trigger('click')
    es.emit('log', row('2', 'buffered one'))
    es.emit('log', row('3', 'buffered two'))
    await nextTick()
    expect(wrapper.text()).not.toContain('buffered one')
    expect(wrapper.text()).not.toContain('buffered two')
    expect(wrapper.get('[data-testid="tail-paused-buffered"]').text()).toBe(
      '2 new records buffered — select Resume display to show them'
    )

    await buttonWith(wrapper, 'Resume display')!.trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('buffered one')
    expect(wrapper.text()).toContain('buffered two')
    expect(wrapper.find('[data-testid="tail-paused-buffered"]').exists()).toBe(false)
    // Buffered rows are inserted newest first, ahead of rows shown before the pause.
    const visible = wrapper.findAll('tbody tr td:last-child').map((cell) => cell.text())
    expect(visible).toEqual(['buffered two', 'buffered one', 'first visible'])

    es.emit('log', row('4', 'after resume'))
    await nextTick()
    expect(wrapper.text()).toContain('after resume')
  })

  it('renders zh-CN controls while preserving an in-progress filter', async () => {
    const { setLocale } = useI18n()
    const wrapper = mount(TailPage, {
      global: { stubs: { UiBadge: BadgeStub, UiButton: ButtonStub, UiSelect: SelectStub } },
    })
    const input = wrapper.get('input[aria-label="Worker ids"]')
    await input.setValue('api,web')

    setLocale('zh-CN')
    await nextTick()

    expect((input.element as HTMLInputElement).value).toBe('api,web')
    expect(wrapper.text()).toContain(zhCN['tail.reconnect'])
    expect(wrapper.text()).toContain(zhCN['tail.pauseDisplay'])
    expect(wrapper.text()).toContain(zhCN['common.apply'])
    expect(input.attributes('aria-label')).toBe(zhCN['tail.workerIdsAria'])
    expect(wrapper.findAll('option').map((option) => option.text())).toContain(
      zhCN['common.logLevel.error']
    )
  })
})
