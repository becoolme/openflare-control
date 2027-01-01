import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, reactive, ref } from 'vue'
import App from '~/app.vue'
import DefaultLayout from '~/layouts/default.vue'
import { translate, useI18n } from '~/composables/useI18n'
import { documentTitle, fallbackTitleKey } from '~/utils/pageTitle'

const mocks = vi.hoisted(() => ({
  route: null as unknown as Record<string, unknown>,
}))
vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-router')>()
  return { ...actual, useRoute: () => mocks.route }
})

type HeadInput = {
  htmlAttrs: { lang: { value: string } }
  title: { value: string }
}
let headInput: HeadInput | null = null

const zh = (key: string) => translate('zh-CN', key)
const en = (key: string) => translate('en', key)

const wrappers: VueWrapper[] = []
function track<T extends VueWrapper>(wrapper: T): T {
  wrappers.push(wrapper)
  return wrapper
}

function stubRoute(route: {
  path: string
  fullPath?: string
  hash?: string
  meta?: Record<string, unknown>
  params?: Record<string, string>
  query?: Record<string, string>
}) {
  mocks.route = reactive({
    path: route.path,
    fullPath: route.fullPath ?? route.path,
    hash: route.hash ?? '',
    params: route.params ?? {},
    query: route.query ?? {},
    meta: route.meta ?? {},
  }) as unknown as Record<string, unknown>
  return mocks.route as {
    path: string
    fullPath: string
    meta: Record<string, unknown>
  }
}

beforeEach(() => {
  headInput = null
  vi.stubGlobal('useHead', (input: HeadInput) => {
    headInput = input
  })
  vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
  useI18n().setLocale('en')
})

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  useI18n().setLocale('en')
})

describe('documentTitle', () => {
  it('joins translated crumbs with the resource name and the product name', () => {
    expect(
      documentTitle(
        en,
        [{ label: 'workers' }, { label: 'my-worker', dynamic: true }, { label: 'settings' }],
        null
      )
    ).toBe('workers · my-worker · settings · OpenFlare')
    expect(
      documentTitle(
        zh,
        [{ label: 'workers' }, { label: 'my-worker', dynamic: true }, { label: 'settings' }],
        null
      )
    ).toBe('Workers · my-worker · \u8bbe\u7f6e · OpenFlare')
  })

  it('localizes the users and migration crumbs that previously had no catalog entry', () => {
    expect(documentTitle(zh, [{ label: 'users' }], null)).toBe('\u7528\u6237 · OpenFlare')
    expect(documentTitle(en, [{ label: 'users' }], null)).toBe('users · OpenFlare')
    expect(documentTitle(zh, [{ label: 'migration' }], null)).toBe('\u8fc1\u79fb · OpenFlare')
    expect(documentTitle(en, [{ label: 'migration' }], null)).toBe('migration · OpenFlare')
  })

  it('drops empty crumb labels instead of leaving dangling separators', () => {
    expect(documentTitle(en, [{ label: 'workers' }, { label: '', dynamic: true }], null)).toBe(
      'workers · OpenFlare'
    )
    expect(documentTitle(en, [{ label: '  ' }], null)).toBe('OpenFlare')
  })

  it('falls back to plain OpenFlare, and does not duplicate a product-naming fallback', () => {
    expect(documentTitle(en, [], null)).toBe('OpenFlare')
    expect(documentTitle(en, undefined, '  ')).toBe('OpenFlare')
    expect(documentTitle(en, [], 'Set up OpenFlare')).toBe('Set up OpenFlare')
    expect(documentTitle(en, [], 'Sign in')).toBe('Sign in · OpenFlare')
  })

  it('maps only the layout-free pages to fallback title keys', () => {
    expect(fallbackTitleKey('/sign-in')).toBe('signIn.title')
    expect(fallbackTitleKey('/setup')).toBe('setup.title')
    expect(fallbackTitleKey('/workspace')).toBe('workspace.title')
    expect(fallbackTitleKey('/invite/ofi_123')).toBe('invite.title')
    expect(fallbackTitleKey('/reset-password/ofr_123')).toBe('reset.title')
    expect(fallbackTitleKey('/invite')).toBeNull()
    expect(fallbackTitleKey('/sign-in/extra')).toBeNull()
    expect(fallbackTitleKey('/workers')).toBeNull()

    for (const key of [
      fallbackTitleKey('/sign-in'),
      fallbackTitleKey('/setup'),
      fallbackTitleKey('/forgot-password'),
      fallbackTitleKey('/workspace'),
      fallbackTitleKey('/invite/ofi_123'),
      fallbackTitleKey('/reset-password/ofr_123'),
    ]) {
      expect(key).not.toBeNull()
      expect(en(key!), key).not.toBe(key)
      expect(zh(key!), key).not.toBe(key)
    }
  })

  it('the app metrics page declares a metrics crumb so its title differs from the overview', () => {
    const source = readFileSync(join(process.cwd(), 'app/pages/apps/[name]/metrics.vue'), 'utf8')
    expect(source).toContain("{ label: 'metrics' }")
  })
})

describe('pre-paint language bootstrap in nuxt.config', () => {
  function langBootstrap(): string {
    const config = readFileSync(join(process.cwd(), 'nuxt.config.ts'), 'utf8')
    const scripts = [...config.matchAll(/innerHTML:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => {
      try {
        return JSON.parse(`"${m[1]}"`) as string
      } catch {
        return m[1]!
      }
    })
    const found = scripts.find((script) => script.includes('openflare-locale'))
    expect(found, 'language bootstrap script in nuxt.config.ts').toBeTruthy()
    return found!
  }

  function runLangBootstrap(opts: {
    stored: string | null
    languages: string[]
    storageThrows?: boolean
  }): string {
    const doc = { documentElement: { lang: 'unset' } }
    const nav = { languages: opts.languages, language: opts.languages[0] ?? 'en' }
    const storage = {
      getItem() {
        if (opts.storageThrows) throw new Error('storage blocked')
        return opts.stored
      },
    }
    new Function('localStorage', 'navigator', 'document', langBootstrap())(storage, nav, doc)
    return doc.documentElement.lang
  }

  it('prefers a valid saved locale over the browser language', () => {
    expect(runLangBootstrap({ stored: 'zh-CN', languages: ['en-US'] })).toBe('zh-CN')
    expect(runLangBootstrap({ stored: 'zh-TW', languages: ['en-US'] })).toBe('zh-TW')
    expect(runLangBootstrap({ stored: 'en', languages: ['zh-CN'] })).toBe('en')
  })

  it('falls back to a Chinese browser language, then to English', () => {
    expect(runLangBootstrap({ stored: null, languages: ['en-US', 'zh-Hant-TW'] })).toBe('zh-TW')
    expect(runLangBootstrap({ stored: null, languages: ['zh-HK'] })).toBe('zh-TW')
    expect(runLangBootstrap({ stored: null, languages: ['zh-TW'] })).toBe('zh-TW')
    expect(runLangBootstrap({ stored: null, languages: ['en-US', 'zh-Hans-CN'] })).toBe('zh-CN')
    expect(runLangBootstrap({ stored: 'fr', languages: ['zh'] })).toBe('zh-CN')
    expect(runLangBootstrap({ stored: null, languages: ['zh-SG'] })).toBe('zh-CN')
    expect(runLangBootstrap({ stored: null, languages: ['de-DE'] })).toBe('en')
  })

  it('still follows the browser language when storage is blocked', () => {
    expect(runLangBootstrap({ stored: null, languages: ['zh-CN'], storageThrows: true })).toBe(
      'zh-CN'
    )
    expect(runLangBootstrap({ stored: null, languages: ['en-US'], storageThrows: true })).toBe('en')
  })
})

describe('app head binding', () => {
  function mountApp() {
    return track(
      mount(App, {
        attachTo: document.body,
        global: {
          components: {
            NuxtLayout: defineComponent({
              setup(_props, { slots }) {
                return () => h('div', slots.default?.())
              },
            }),
            NuxtPage: defineComponent({
              setup() {
                return () => h('div', 'page')
              },
            }),
          },
        },
      })
    )
  }

  it('mounts the shared dirty-guard dialog outside layout-dependent pages', () => {
    stubRoute({ path: '/workspace', meta: {} })
    mountApp()
    expect(document.body.querySelector('[data-stub="DirtyGuardDialog"]')).not.toBeNull()
  })

  it('binds <html lang> and the title to the active locale', async () => {
    stubRoute({
      path: '/workers',
      meta: { crumbs: () => [{ label: 'workers' }] },
    })
    mountApp()
    expect(headInput).not.toBeNull()
    expect(headInput!.htmlAttrs.lang.value).toBe('en')
    expect(headInput!.title.value).toBe('workers · OpenFlare')

    useI18n().setLocale('zh-CN')
    await nextTick()
    expect(headInput!.htmlAttrs.lang.value).toBe('zh-CN')
    expect(headInput!.title.value).toBe('Workers · OpenFlare')
  })

  it('retitles on client navigation, including the resource name', async () => {
    const route = stubRoute({
      path: '/workers/my-worker/settings',
      meta: {
        nav: 'Workers',
        crumbs: () => [
          { label: 'workers', to: '/workers' },
          { label: 'my-worker', dynamic: true },
          { label: 'settings' },
        ],
      },
    })
    mountApp()
    expect(headInput!.title.value).toBe('workers · my-worker · settings · OpenFlare')

    route.path = '/users'
    route.meta = { crumbs: () => [{ label: 'users' }] }
    await nextTick()
    expect(headInput!.title.value).toBe('users · OpenFlare')
  })

  it('titles layout-free pages from their fallback keys in the active locale', async () => {
    const route = stubRoute({ path: '/sign-in', meta: {} })
    mountApp()
    expect(headInput!.title.value).toBe('Sign in · OpenFlare')

    useI18n().setLocale('zh-CN')
    await nextTick()
    expect(headInput!.title.value).toBe('\u767b\u5f55 · OpenFlare')

    route.path = '/setup'
    await nextTick()
    expect(headInput!.title.value).toBe(translate('zh-CN', 'setup.title'))

    route.path = '/invite/ofi_123'
    await nextTick()
    expect(headInput!.title.value).toBe(`${translate('zh-CN', 'invite.title')} · OpenFlare`)
  })
})

describe('default layout skip link', () => {
  function mountLayout() {
    stubRoute({
      path: '/workers',
      meta: { nav: 'Workers', crumbs: () => [{ label: 'workers' }] },
    })
    return track(
      mount(DefaultLayout, {
        attachTo: document.body,
        slots: { default: '<button type="button">Page control</button>' },
      })
    )
  }

  it('renders the skip link first, targeting the main region', () => {
    const wrapper = mountLayout()
    const skip = wrapper.get<HTMLAnchorElement>('a.skip-link')
    expect(skip.attributes('href')).toBe('#main-content')
    expect(skip.text()).toBe('Skip to main content')

    const main = wrapper.get('#main-content')
    expect(main.element.tagName).toBe('MAIN')
    expect(main.attributes('tabindex')).toBe('-1')

    // The skip link precedes the top bar (shared navigation) in DOM order.
    const topBar = document.body.querySelector('[data-stub="ShellTopBar"]')!
    expect(
      skip.element.compareDocumentPosition(topBar) & Node.DOCUMENT_POSITION_FOLLOWING
    ).not.toBe(0)
    expect(main.element.contains(wrapper.get('button').element)).toBe(true)
  })

  it('localizes the skip link text with the active locale', async () => {
    useI18n().setLocale('zh-CN')
    const wrapper = mountLayout()
    expect(wrapper.get('a.skip-link').text()).toBe('\u8df3\u5230\u4e3b\u8981\u5185\u5bb9')
    await flushPromises()
  })

  it('moves focus into the main region when activated', async () => {
    const wrapper = mountLayout()
    const skip = wrapper.get<HTMLAnchorElement>('a.skip-link')
    const main = wrapper.get<HTMLElement>('#main-content')
    skip.element.focus()
    expect(document.activeElement).toBe(skip.element)

    await skip.trigger('click')
    expect(document.activeElement).toBe(main.element)
  })

  it('marks the active settings section rather than the generic Settings owner', async () => {
    const route = stubRoute({
      path: '/settings',
      query: { tab: 'team' },
      meta: { nav: 'Settings' },
    })
    track(mount(DefaultLayout, { attachTo: document.body, slots: { default: '<div />' } }))
    const sideNav = () => document.body.querySelector('[data-stub="ShellSideNav"]')
    expect(sideNav()?.getAttribute('active')).toBe('SettingsTeam')

    route.query = { tab: 'integrations' }
    await nextTick()
    expect(sideNav()?.getAttribute('active')).toBe('SettingsIntegrations')

    route.hash = '#security'
    route.query = {}
    await nextTick()
    expect(sideNav()?.getAttribute('active')).toBe('SettingsAccount')
  })
})
