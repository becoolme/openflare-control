import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const page = readFileSync(join(process.cwd(), 'app/pages/d1/[db].vue'), 'utf8')

describe('D1 query result cell accessibility', () => {
  it('uses named buttons rather than click-only table cells', () => {
    expect(page).toContain('type="button"')
    expect(page).toContain('class="d1-cell-btn"')
    expect(page).toContain(`:aria-label="t('d1db.inspectCellAria', { column: c, row: i + 1 })"`)
    expect(page).toContain(
      `@click="openViewer(t('d1db.columnRowTitle', { column: c, row: i + 1 }), row[c])"`
    )
    expect(page).not.toMatch(/<td[^>]*@click="openViewer/)
  })
})
