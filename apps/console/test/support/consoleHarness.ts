import { mount, type VueWrapper } from '@vue/test-utils'
import * as vue from 'vue'
import { defineComponent, h, Suspense, type Component } from 'vue'
import { vi } from 'vitest'

/**
 * Mounts a page or component the way the app runs it: every Nuxt auto-import is
 * the real composable/util, every child component is real, and only the network
 * is fake. Used by `loading-sweep.test.ts`.
 */
type Module = Record<string, unknown>
const apiModules = import.meta.glob<Module>(
  ['../../app/composables/*.ts', '../../app/utils/*.ts'],
  {
    eager: true,
  }
)
const componentModules = import.meta.glob<{ default: Component }>('../../app/components/**/*.vue', {
  eager: true,
})

const pascal = (part: string) =>
  part
    .split(/[-_]/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join('')

/** Nuxt's path-derived name: components/ui/Button.vue → UiButton. */
function nuxtName(path: string) {
  const names: string[] = []
  for (const part of path
    .replace('../../app/components/', '')
    .replace(/\.vue$/, '')
    .split('/')
    .filter((segment) => segment !== 'index')
    .map(pascal))
    if (names.at(-1) !== part) names.push(part)
  return names.join('')
}

const components: Record<string, Component> = Object.fromEntries(
  Object.entries(componentModules).map(([path, module]) => [nuxtName(path), module.default])
)
// A code editor needs a real layout engine and never loads data itself.
components.UiCodeEditor = defineComponent({ render: () => h('div', { 'data-editor': '' }) })
const passThrough = defineComponent({
  render: (ctx: vue.ComponentPublicInstance) => ctx.$slots.default?.(),
})
components.ClientOnly = passThrough
components.NuxtLink = defineComponent({
  inheritAttrs: false,
  props: { to: { type: [String, Object], default: '' } },
  setup(props, { slots, attrs }) {
    return () => h('a', { ...attrs, href: String(props.to) }, slots.default?.())
  },
})

type AsyncOptions = { watch?: vue.WatchSource[]; immediate?: boolean; default?: () => unknown }

/**
 * The part of Nuxt's useAsyncData that loading states depend on. Like Nuxt, a
 * new key keeps the previous key's data until its own answer arrives, so an
 * empty list returned "while no cell is selected" survives into the real load.
 */
function useAsyncData(...args: unknown[]) {
  const keyed = typeof args[1] === 'function'
  const handler = (keyed ? args[1] : args[0]) as () => Promise<unknown>
  const options = ((keyed ? args[2] : args[1]) ?? {}) as AsyncOptions
  const data = vue.ref<unknown>(options.default?.() ?? null)
  const error = vue.ref<unknown>(null)
  const status = vue.ref<'idle' | 'pending' | 'success' | 'error'>('idle')
  let sequence = 0
  async function refresh() {
    const current = ++sequence
    status.value = 'pending'
    try {
      const value = await handler()
      if (current !== sequence) return
      data.value = value ?? null
      error.value = null
      status.value = 'success'
    } catch (reason) {
      if (current !== sequence) return
      error.value = reason
      status.value = 'error'
    }
  }
  const sources = [...(options.watch ?? [])]
  if (keyed && typeof args[0] === 'function') sources.push(args[0] as () => unknown)
  if (sources.length) vue.watch(sources, () => void refresh())
  const ready = options.immediate === false ? Promise.resolve() : refresh()
  const result = {
    data,
    error,
    status,
    pending: vue.computed(() => status.value === 'pending'),
    refresh,
    execute: refresh,
    clear: () => undefined,
  }
  return Object.assign(
    ready.then(() => result),
    result
  )
}

export interface HarnessOptions {
  params?: Record<string, string>
  path?: string
  query?: Record<string, string>
  /** Answers one request: a value resolves, a thrown value rejects, undefined hangs. */
  respond: (url: string) => unknown
}

export interface Harness {
  /** GET requests started so far, in order, without duplicates. */
  requests: string[]
  /** Mounts nested route components, outermost first, through `<NuxtPage>`. */
  mount: (chain: Component[]) => Promise<VueWrapper>
  dispose: () => void
}

export function createHarness(options: HarnessOptions): Harness {
  const requests: string[] = []
  const state = new Map<string, vue.Ref<unknown>>()
  const shared = (key: string, init?: () => unknown) => {
    if (!state.has(key)) state.set(key, vue.ref(init?.()))
    return state.get(key)
  }
  const route = vue.reactive({
    params: options.params ?? {},
    query: options.query ?? {},
    path: options.path ?? '/',
    fullPath: options.path ?? '/',
    name: 'page',
    hash: '',
    meta: {},
    matched: [],
  })
  const router = {
    push: vi.fn(async () => undefined),
    replace: vi.fn(async () => undefined),
    back: vi.fn(),
    beforeEach: () => () => undefined,
    afterEach: () => () => undefined,
    resolve: (to: unknown) => ({ href: String(to) }),
    currentRoute: vue.ref(route),
  }
  for (const [name, value] of Object.entries(vue))
    if (/^[a-z]/.test(name) && !(name in globalThis)) vi.stubGlobal(name, value)
  // Templates reach auto-imports through the component proxy, scripts as globals.
  const globalProperties: Record<string, unknown> = {}
  for (const module of Object.values(apiModules))
    for (const [name, value] of Object.entries(module))
      if (name !== 'default') {
        vi.stubGlobal(name, value)
        if (typeof value === 'function') globalProperties[name] = value
      }
  const never = () => new Promise<never>(() => undefined)
  async function answer(input: unknown, init?: RequestInit) {
    if ((init?.method ?? 'GET').toUpperCase() !== 'GET') return never()
    const url = String(input)
    if (!requests.includes(url)) requests.push(url)
    let body: unknown
    try {
      body = options.respond(url)
    } catch (reason) {
      throw { statusCode: 500, data: { error: { message: String(reason) } } }
    }
    return body === undefined ? never() : body
  }
  const nuxt: Record<string, unknown> = {
    useAsyncData,
    useLazyAsyncData: useAsyncData,
    useState: shared,
    useCookie: (key: string, config?: { default?: () => unknown }) =>
      shared(`cookie:${key}`, config?.default ?? (() => null)),
    useRoute: () => route,
    useRouter: () => router,
    navigateTo: vi.fn(async () => undefined),
    definePageMeta: () => undefined,
    useHead: () => undefined,
    useSeoMeta: () => undefined,
    useRuntimeConfig: () => ({ public: {}, app: { baseURL: '/' } }),
    useNuxtApp: () => ({ hook: () => () => undefined, $router: router }),
    onBeforeRouteLeave: () => undefined,
    onBeforeRouteUpdate: () => undefined,
    EventSource: class {
      addEventListener() {}
      removeEventListener() {}
      close() {}
    },
    createError: (cause: unknown) => cause,
    // consoleApi goes through $fetch and unwraps `{ data }`; a few calls use fetch.
    $fetch: async (input: unknown, init?: RequestInit) => ({ data: await answer(input, init) }),
    fetch: async (input: unknown, init?: RequestInit) => {
      const json = { headers: { 'content-type': 'application/json' } }
      try {
        return new Response(JSON.stringify({ data: await answer(input, init) }), json)
      } catch (failure) {
        const { statusCode, data } = failure as { statusCode: number; data: unknown }
        return new Response(JSON.stringify(data), { ...json, status: statusCode })
      }
    },
  }
  for (const [name, value] of Object.entries(nuxt)) vi.stubGlobal(name, value)

  let wrapper: VueWrapper | undefined
  return {
    requests,
    async mount(chain) {
      let depth = 0
      const NuxtPage = defineComponent({
        setup() {
          const child = chain[++depth]
          return () => (child ? h(child) : null)
        },
      })
      const selection = [
        (globalThis as unknown as Record<string, () => { refresh: () => Promise<void> }>)
          .useCellSelection!(),
        (globalThis as unknown as Record<string, () => { refresh: () => Promise<void> }>)
          .useTeamSelection!(),
      ]
      const auth = (globalThis as unknown as Record<string, () => { principal: vue.Ref<unknown> }>)
        .useConsoleAuth!()
      // An operator who may use everything, so no panel is hidden by role.
      auth.principal.value = { kind: 'admin', login: 'admin' }
      // The layout starts both lists before any page is mounted.
      for (const list of selection) void list.refresh()
      wrapper = mount(
        defineComponent({ render: () => h(Suspense, null, { default: () => h(chain[0]!) }) }),
        {
          global: {
            components: { ...components, NuxtPage },
            config: { globalProperties },
            stubs: { teleport: true, transition: false },
          },
        }
      )
      await settle()
      return wrapper
    },
    dispose() {
      wrapper?.unmount()
      vi.unstubAllGlobals()
    },
  }
}

export async function settle() {
  for (let turn = 0; turn < 6; turn++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
    await vue.nextTick()
  }
}

/** What a user (or a screen reader) sees as "this is loading". */
export function showsLoading(root: VueWrapper) {
  return (
    root.find('[aria-busy="true"]').exists() ||
    /\bLoading\b.*…|\u52a0\u8f7d\u4e2d/.test(root.text())
  )
}
