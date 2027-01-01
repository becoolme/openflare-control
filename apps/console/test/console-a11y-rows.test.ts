import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ContainerSpecForm from '~/components/ContainerSpecForm.vue'
import EdgeSecurity from '~/components/EdgeSecurity.vue'
import GitBuildVariables from '~/components/GitBuildVariables.vue'
import RowMenu from '~/components/RowMenu.vue'
import UiButton from '~/components/ui/Button.vue'
import UiBadge from '~/components/ui/Badge.vue'
import I18nText from '~/components/I18nText.vue'
import KvDetailPage from '~/pages/kv/[namespace].vue'
import R2ObjectsPage from '~/pages/r2/[bucket]/objects/[[...path]].vue'
import { emptySpecDraft } from '~/utils/standaloneContainers'

enableAutoUnmount(afterEach)

const src = (path: string) => readFileSync(join(process.cwd(), path), 'utf8')

const ButtonStub = defineComponent({
  inheritAttrs: false,
  props: {
    disabled: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
  },
  setup(props, { attrs, slots }) {
    return () =>
      h(
        'button',
        { ...attrs, type: 'button', disabled: props.disabled || props.loading },
        slots.default?.()
      )
  },
})
const IconButtonStub = defineComponent({
  inheritAttrs: false,
  props: { label: { type: String, default: '' } },
  setup(props, { attrs }) {
    return () => h('button', { ...attrs, type: 'button', 'aria-label': props.label })
  },
})
const DialogStub = defineComponent({
  props: {
    open: { type: [Boolean, Object], default: false },
    label: { type: String, default: '' },
  },
  setup(props, { slots }) {
    return () =>
      props.open
        ? h('div', { role: 'dialog', 'aria-label': props.label }, [
            slots.title?.(),
            slots.default?.(),
          ])
        : null
  },
})

function routeHref(to: unknown): string {
  if (typeof to === 'string') return to
  const location = (to ?? {}) as { path?: string; query?: Record<string, unknown> }
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(location.query ?? {}))
    if (value !== undefined && value !== null) params.set(key, String(value))
  const query = params.toString()
  return `${location.path ?? ''}${query ? `?${query}` : ''}`
}

const LinkStub = defineComponent({
  inheritAttrs: false,
  props: { to: { type: [String, Object], default: '' } },
  setup(props, { attrs, slots }) {
    return () => h('a', { ...attrs, href: routeHref(props.to) }, slots.default?.())
  },
})

function stubVueGlobals() {
  for (const [name, value] of Object.entries({
    computed,
    ref,
    reactive,
    watch,
    onMounted,
    onBeforeUnmount,
    nextTick,
    definePageMeta: () => undefined,
  }))
    vi.stubGlobal(name, value)
}

afterEach(() => {
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('interactive controls are not href="#" pseudo-links', () => {
  it('has no literal href="#" anchors left in console templates', () => {
    const files = [
      'app/components/D1InsertPanel.vue',
      'app/components/HyperdriveConnectionDialog.vue',
      'app/components/RowMenu.vue',
      'app/pages/d1/[db].vue',
      'app/pages/kv/[namespace].vue',
      'app/pages/r2/[bucket]/objects/[[...path]].vue',
    ]
    for (const file of files) expect(src(file), file).not.toContain('href="#"')
  })

  it('RowMenu renders real buttons with role menuitem and no href', async () => {
    const wrapper = mount(RowMenu, {
      attachTo: document.body,
      props: {
        actions: [
          { key: 'open', label: 'Open' },
          { key: 'delete', label: 'Delete', danger: true },
        ],
        x: 10,
        y: 10,
      },
    })
    await nextTick()
    await flushPromises()
    const item = document.body.querySelector<HTMLElement>('[role="menuitem"]')!
    expect(item.tagName).toBe('BUTTON')
    expect(item.getAttribute('type')).toBe('button')
    expect(item.hasAttribute('href')).toBe(false)
    item.click()
    expect(wrapper.emitted('pick')).toEqual([['open']])
  })
})

describe('editable lists use stable row keys', () => {
  it('declares non-index keys for every editable list from the issue', () => {
    expect(src('app/components/ContainerSpecForm.vue')).toContain(':key="rowKey(p)"')
    expect(src('app/components/D1InsertPanel.vue')).toContain(':key="rowKey(row)"')
    expect(src('app/components/edge/ConditionGroups.vue')).toContain(':key="rowKey(group)"')
    expect(src('app/components/edge/ConditionGroups.vue')).toContain(':key="rowKey(m)"')
    expect(src('app/components/GitBuildVariables.vue')).toContain(':key="rowKey(v)"')
    expect(src('app/components/WorkerVersionSettings.vue')).toContain(':key="flagKey(flag, index)"')
    const appNew = src('app/pages/apps/new.vue')
    expect(appNew).toContain(':key="rowKey(d)"')
    expect(appNew).toContain(':key="rowKey(e)"')
    expect(appNew).toContain(':key="rowKey(v)"')
    expect(src('app/pages/d1/[db].vue')).toContain(':key="rowKey(col)"')
  })

  it('keeps focus on the second port after removing the first', async () => {
    stubVueGlobals()
    const spec = ref({
      ...emptySpecDraft(),
      ports: [
        { name: 'http', containerPort: 8080 },
        { name: 'api', containerPort: 3000 },
      ],
    })
    const Host = defineComponent({
      setup: () => () =>
        h(ContainerSpecForm, {
          modelValue: spec.value,
          'onUpdate:modelValue': (value: typeof spec.value) => (spec.value = value),
          teamId: null,
        }),
    })
    const wrapper = mount(Host, {
      attachTo: document.body,
      global: { components: { UiButton, UiBadge, I18nText } },
    })
    const second = wrapper.findAll('[data-port-row]')[1]!.get('input').element as HTMLInputElement
    second.focus()
    expect(document.activeElement).toBe(second)
    const removeFirst = wrapper
      .findAll('[data-port-row]')[0]!
      .findAll('button')
      .find((button) => button.text() === 'Remove')!
    await removeFirst.trigger('click')
    await nextTick()
    expect(spec.value.ports.map((port) => port.name)).toEqual(['api'])
    expect(second.isConnected).toBe(true)
    expect(document.activeElement).toBe(second)
  })

  it('keeps the build-variable row element and focus while editing and after removing an earlier row', async () => {
    stubVueGlobals()
    const entries = ref([
      { name: 'A', value: '', secret: false },
      { name: 'B', value: 'x', secret: false },
    ])
    const Host = defineComponent({
      setup: () => () =>
        h(GitBuildVariables, {
          modelValue: entries.value,
          'onUpdate:modelValue': (value: typeof entries.value) => (entries.value = value),
        }),
    })
    const wrapper = mount(Host, {
      attachTo: document.body,
      global: { components: { UiButton } },
    })
    const second = wrapper.findAll('.build-var')[1]!.get('input').element as HTMLInputElement
    second.focus()
    await wrapper.findAll('.build-var')[1]!.get('input').setValue('B2')
    expect(entries.value[1]!.name).toBe('B2')
    expect(second.isConnected).toBe(true)
    expect(document.activeElement).toBe(second)
    const removeFirst = wrapper.findAll('.build-var')[0]!.get('button')
    await removeFirst.trigger('click')
    await nextTick()
    expect(entries.value.map((entry) => entry.name)).toEqual(['B2'])
    expect(second.isConnected).toBe(true)
    expect(document.activeElement).toBe(second)
  })

  it('keeps focus on the remaining edge-security match after removing the first', async () => {
    stubVueGlobals()
    vi.stubGlobal('useConsoleAuth', () => ({
      principal: ref({ kind: 'admin' }),
      legacyBasicAuth: ref(false),
    }))
    vi.stubGlobal('useAction', () => ({
      pending: ref(false),
      error: ref(null),
      run: (fn: () => unknown) => fn(),
    }))
    vi.stubGlobal(
      'consoleApi',
      vi.fn(async () => ({
        revision: 1,
        resources: [],
        events: [],
        lists: [],
        rules: [
          {
            id: 'rule-1',
            name: 'Rule',
            action: 'block',
            enabled: true,
            simulate: false,
            resource: '',
            host: '',
            port: '',
            rate: 60,
            period: 60,
            burst: 10,
            groups: [
              [
                { field: 'path', op: 'is', value: '/one', name: '' },
                { field: 'path', op: 'is', value: '/two', name: '' },
              ],
            ],
          },
        ],
      }))
    )
    const wrapper = mount(EdgeSecurity, {
      attachTo: document.body,
      props: { team: 'alpha', section: 'firewall' },
      global: { components: { UiButton }, stubs: { UiBadge: true } },
    })
    await flushPromises()
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Edit')!
      .trigger('click')
    const second = wrapper.get('form').findAll('input[maxlength="256"]')[1]!
      .element as HTMLInputElement
    second.focus()
    expect(document.activeElement).toBe(second)
    const removeFirst = wrapper
      .get('form')
      .findAll('button')
      .find((button) => button.attributes('aria-label') === 'Remove')!
    await removeFirst.trigger('click')
    await nextTick()
    expect(second.isConnected).toBe(true)
    expect(document.activeElement).toBe(second)
    expect((second as HTMLInputElement).value).toBe('/two')
  })
})

describe('viewer links carry their target in the URL', () => {
  const api = vi.fn()
  const waitForOp = vi.fn()

  beforeEach(() => {
    api.mockReset()
    waitForOp.mockReset()
    stubVueGlobals()
    vi.stubGlobal('useAction', () => ({
      pending: ref(false),
      error: ref<string | null>(null),
      errorDetail: ref(null),
      run: async (fn: () => Promise<unknown>) => fn(),
    }))
    vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))
    vi.stubGlobal('useCopy', () => ({ copy: vi.fn() }))
    vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))
    vi.stubGlobal('consoleApi', api)
    vi.stubGlobal('waitForOp', waitForOp)
  })

  it('KV keys link to ?key=, open on reload and clear the query on close', async () => {
    const route = reactive({
      params: { namespace: 'ns-1' },
      query: { key: 'alpha' } as Record<string, string>,
      path: '/kv/ns-1',
    })
    const replace = vi.fn(async (to: { path: string; query: Record<string, string> }) => {
      route.path = to.path
      route.query = { ...to.query }
    })
    vi.stubGlobal('useRoute', () => route)
    vi.stubGlobal('useRouter', () => ({ push: vi.fn(), replace }))
    api.mockImplementation(
      async (path: string, init?: { method?: string; body?: { kind?: string } }) => {
        if (path.includes('/kv/namespaces') && !init) {
          return {
            namespaces: [
              {
                namespaceId: 'ns-1',
                title: 'Namespace',
                teamId: 'team-1',
                createdAt: '2026-01-01T00:00:00.000Z',
              },
            ],
          }
        }
        if (init?.method === 'POST')
          return { opId: init.body?.kind === 'KV_GET' ? 'get-op' : 'list-op' }
        return {}
      }
    )
    waitForOp.mockImplementation(async (_cell: string, opId: string) =>
      opId === 'get-op'
        ? { status: 'DONE', result: { found: true, value: 'hello' } }
        : { status: 'DONE', result: { keys: [{ name: 'alpha' }], complete: true } }
    )
    const wrapper = mount(KvDetailPage, {
      global: {
        stubs: {
          UiButton: ButtonStub,
          UiIconButton: IconButtonStub,
          UiBadge: true,
          ResourceBindingChip: true,
          UiSkeletonRows: true,
          UiDialog: DialogStub,
          UiCodeEditor: true,
          UiNum: true,
          NuxtLink: LinkStub,
        },
      },
    })
    await flushPromises()
    expect(waitForOp.mock.calls.some((call) => call[1] === 'get-op')).toBe(true)
    expect(wrapper.get('.kv-key-cell a').attributes('href')).toBe('/kv/ns-1?key=alpha')
    expect(wrapper.get('[role="dialog"]').text()).toContain('hello')
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Close')!
      .trigger('click')
    await flushPromises()
    expect(replace).toHaveBeenCalledWith({ path: '/kv/ns-1', query: {} })
    expect(route.query).toEqual({})
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
  })

  it('R2 objects link to ?key=, open on reload and clear the query on close', async () => {
    const route = reactive({
      params: { bucket: 'bucket-a', path: [] },
      query: { key: 'a.txt' } as Record<string, string>,
      path: '/r2/bucket-a/objects',
    })
    const replace = vi.fn(async (to: { path: string; query: Record<string, string> }) => {
      route.path = to.path
      route.query = { ...to.query }
    })
    vi.stubGlobal('useRoute', () => route)
    vi.stubGlobal('useRouter', () => ({ push: vi.fn(), replace }))
    const ops = new Map<string, { kind: string; payload: Record<string, unknown> }>()
    let seq = 0
    api.mockImplementation(
      async (path: string, init?: { method?: string; body?: { kind?: string } }) => {
        if (path.includes('/r2/buckets') && !init?.method)
          return {
            buckets: [
              { bucket_name: 'bucket-a', team_id: 'team-1', public_access: false, domains: [] },
            ],
          }
        if (init?.method === 'POST' && path.endsWith('/ops')) {
          const opId = `op-${++seq}`
          ops.set(opId, init.body as { kind: string; payload: Record<string, unknown> })
          return { opId }
        }
        return {}
      }
    )
    waitForOp.mockImplementation(async (_cell: string, opId: string) => {
      const op = ops.get(opId)!
      if (op.kind === 'R2_LIST')
        return {
          id: opId,
          kind: op.kind,
          status: 'DONE',
          result: {
            objects: [
              {
                key: 'a.txt',
                size: 4,
                uploaded: '2026-01-01T00:00:00Z',
                httpMetadata: { contentType: 'text/plain' },
              },
            ],
            truncated: false,
          },
        }
      if (op.kind === 'R2_HEAD')
        return {
          id: opId,
          kind: op.kind,
          status: 'DONE',
          result: {
            found: true,
            object: { key: 'a.txt', size: 4, httpMetadata: { contentType: 'text/plain' } },
          },
        }
      return {
        id: opId,
        kind: op.kind,
        status: 'DONE',
        result: {
          found: true,
          bodyBase64: btoa('text'),
          object: { key: 'a.txt', size: 4, httpMetadata: { contentType: 'text/plain' } },
        },
      }
    })
    const wrapper = mount(R2ObjectsPage, {
      global: {
        stubs: {
          UiButton: ButtonStub,
          UiIconButton: IconButtonStub,
          UiBadge: true,
          ResourceBindingChip: true,
          UiSkeleton: true,
          UiSkeletonRows: true,
          UiNum: true,
          UiDialog: DialogStub,
          R2BucketStats: true,
          R2PublicAccessDialog: true,
          RowMenu: true,
          NuxtLink: LinkStub,
        },
      },
    })
    await flushPromises()
    expect(ops.size).toBeGreaterThan(1)
    expect(wrapper.get('a.row-link[href="/r2/bucket-a/objects?key=a.txt"]').text()).toContain(
      'a.txt'
    )
    expect(wrapper.get('[role="dialog"]').text()).toContain('text')
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Close')!
      .trigger('click')
    await flushPromises()
    expect(replace).toHaveBeenCalledWith({ path: '/r2/bucket-a/objects', query: {} })
    expect(route.query).toEqual({})
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
  })
})
