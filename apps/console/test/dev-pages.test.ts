import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Nuxt, NuxtPage } from 'nuxt/schema'
import developmentPagesModule from '../modules/dev-pages'

const kitApiPage = resolve('app/pages/kit/api.vue')

function pagesExtendHook(dev: boolean) {
  const hooks = new Map<string, (pages: NuxtPage[]) => void>()
  const nuxt = {
    options: { dev },
    hook: (name: string, callback: (pages: NuxtPage[]) => void) => hooks.set(name, callback),
  } as unknown as Nuxt
  developmentPagesModule({}, nuxt)
  return hooks.get('pages:extend')
}

describe('development-only console pages', () => {
  it('does not remove the API coverage page in development', () => {
    const pages: NuxtPage[] = [{ name: 'kit-api', path: '/kit/api', file: kitApiPage }]
    pagesExtendHook(true)?.(pages)
    expect(pages).toEqual([{ name: 'kit-api', path: '/kit/api', file: kitApiPage }])
  })

  it('removes the API coverage page source outside development, whatever its public path', () => {
    const extend = pagesExtendHook(false)
    expect(extend).toBeDefined()
    const hostPage = resolve('app/pages/host/api.vue')
    const pages: NuxtPage[] = [
      { path: '/workers' },
      { name: 'kit-api', path: '/prefixed/kit/api', file: kitApiPage },
      { path: '/windows/kit/api', file: kitApiPage.replaceAll('/', '\\') },
      { path: '/kit/api', file: hostPage },
    ]
    extend!(pages)
    expect(pages).toEqual([{ path: '/workers' }, { path: '/kit/api', file: hostPage }])
  })
})
