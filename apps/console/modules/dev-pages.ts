import type { NuxtModule, NuxtPage } from 'nuxt/schema'

const DEVELOPMENT_PAGE_PATHS = new Set(['/kit/api'])

function removeDevelopmentPages(pages: NuxtPage[]) {
  for (let index = pages.length - 1; index >= 0; index--) {
    if (DEVELOPMENT_PAGE_PATHS.has(pages[index]!.path)) pages.splice(index, 1)
  }
}

const developmentPagesModule: NuxtModule = (_options, nuxt) => {
  if (nuxt.options.dev) return
  nuxt.hook('pages:extend', removeDevelopmentPages)
}

export default developmentPagesModule
