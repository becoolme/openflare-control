import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { en } from '~/locales/en'

const pages = join(process.cwd(), 'app/pages/')
const read = (file: string) => readFileSync(join(pages, file), 'utf8')

const cases = [
  { file: 'kv/index.vue', empty: 'items.length === 0', colspan: 3 },
  { file: 'd1/index.vue', empty: 'databases.length === 0', colspan: 8 },
  { file: 'hyperdrive/index.vue', empty: 'items.length === 0', colspan: 6 },
  { file: 'queues/index.vue', empty: 'items.length === 0', colspan: 4 },
  { file: 'r2/index.vue', empty: 'items.length === 0', colspan: 4 },
  { file: 'workflows/index.vue', empty: 'workflows.length === 0', colspan: 10 },
  { file: 'durable-objects/index.vue', empty: 'classes.length === 0', colspan: 8 },
] as const

describe('filtered resource-list empty states', () => {
  for (const item of cases) {
    it(`${item.file} separates an empty list from a filter with no matches`, () => {
      const src = read(item.file)
      const emptyBranch = `v-else-if="${item.empty}"`
      expect(src).toContain(emptyBranch)
      expect(src).toMatch(
        new RegExp(
          `<UiListState\\s+v-else-if="error"\\s+state="error"\\s+:colspan="${item.colspan}"`
        )
      )
      expect(src).toContain(
        `<UiListState v-else-if="${item.empty}" state="empty" :colspan="${item.colspan}"`
      )
      const row = new RegExp(
        `<UiListState\\s+v-else-if="filtered\\.length === 0"\\s+state="nomatch"\\s+:colspan="${item.colspan}"\\s+@clear="query = ''"\\s*/>`
      )
      expect(src).toMatch(row)
      expect(src.indexOf(emptyBranch)).toBeLessThan(src.search(row))
    })
  }

  it('keeps create guidance out of filtered hyperdrive, queue and bucket results', () => {
    for (const [file, copy] of [
      ['hyperdrive/index.vue', "t('hyperdrive.empty')"],
      ['queues/index.vue', "t('queues.empty')"],
      ['r2/index.vue', "t('r2.empty')"],
    ] as const) {
      const src = read(file)
      const copyIndex = src.indexOf(copy)
      const rowIndex = src.indexOf('state="nomatch"')
      expect(copyIndex).toBeGreaterThan(-1)
      expect(rowIndex).toBeGreaterThan(-1)
      expect(copyIndex).toBeLessThan(rowIndex)
    }
  })
})

describe('member workspace empty state', () => {
  it('explains who can grant access and offers refresh', () => {
    const src = read('workspace.vue')
    expect(src).toContain("t('workspace.noWorkersHint')")
    expect(src).toContain("t('workspace.refreshWorkers')")
    expect(en['workspace.noWorkersHint']).toContain('A team owner or admin grants Worker access')
    expect(en['workspace.noWorkersHint']).toContain(
      'Contact them directly, then refresh this page.'
    )
    expect(en['workspace.refreshWorkers']).toBe('Refresh Workers')
  })
})
