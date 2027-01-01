import { describe, expect, it } from 'vitest'
// plane is a workspace sibling; read its catalog directly.
// @ts-expect-error -- plane has no exported types entrypoint for its src
import { STEP_UP_CATEGORIES } from '../../plane/src/stepUp/catalog.js'
import { en } from '../app/locales/en'
import { zhCN } from '../app/locales/zh-CN'
import { zhTW } from '../app/locales/zh-TW'

// The plane sends English category names. Each category needs a console
// translation, or the step-up panel shows English in every locale.
describe('step-up category labels', () => {
  const ids = Object.keys(STEP_UP_CATEGORIES as Record<string, string>)
  it.each(ids)('%s has a label in every locale', (id) => {
    const key = `stepUpPolicy.category.${id}`
    for (const messages of [en, zhCN, zhTW] as Record<string, string>[])
      expect(messages[key], key).toBeTruthy()
  })
})
