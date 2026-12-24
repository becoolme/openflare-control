import { describe, expect, it } from 'vitest'
import type { Nuxt, NuxtPage } from 'nuxt/schema'
import developmentPagesModule from '../modules/dev-pages'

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
  it('leaves the scanned API coverage route registered in development', () => {
    expect(pagesExtendHook(true)).toBeUndefined()
  })

  it('removes the API coverage route outside development', () => {
    const extend = pagesExtendHook(false)
    expect(extend).toBeDefined()
    const pages: NuxtPage[] = [{ path: '/workers' }, { name: 'kit-api', path: '/kit/api' }]
    extend!(pages)
    expect(pages).toEqual([{ path: '/workers' }])
  })
})
