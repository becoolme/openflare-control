import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { NuxtModule, NuxtPage } from 'nuxt/schema'

const DEVELOPMENT_PAGE_FILES = new Set([
  resolve(dirname(fileURLToPath(import.meta.url)), '../app/pages/kit/api.vue'),
])

function removeDevelopmentPages(pages: NuxtPage[]) {
  for (let index = pages.length - 1; index >= 0; index--) {
    const file = pages[index]!.file
    if (file && DEVELOPMENT_PAGE_FILES.has(file)) pages.splice(index, 1)
  }
}

const developmentPagesModule: NuxtModule = (_options, nuxt) => {
  if (nuxt.options.dev) return
  nuxt.hook('pages:extend', removeDevelopmentPages)
}

export default developmentPagesModule
