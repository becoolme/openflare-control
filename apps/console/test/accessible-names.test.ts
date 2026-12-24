import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { en } from '~/locales/en'

const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8')

describe('repeated row-menu buttons name their row', () => {
  const cases: [string, string][] = [
    ['app/pages/kv/index.vue', 'n.title || n.namespaceId'],
    ['app/pages/d1/index.vue', 'db.name'],
    ['app/pages/queues/index.vue', 'q.name'],
    ['app/pages/r2/index.vue', 'b.bucket_name'],
    ['app/pages/workflows/index.vue', 'w.name'],
    ['app/pages/hyperdrive/index.vue', 'h.name'],
    ['app/pages/users.vue', 'user.login'],
    ['app/pages/workers/index.vue', 'w.name'],
  ]
  for (const [file, nameExpr] of cases) {
    it(`${file} labels its More button with the row name`, () => {
      const page = read(file)
      expect(page).toContain(`:label="t('common.moreActionsFor', { name: ${nameExpr} })"`)
      expect(page).not.toContain('label="More"')
      expect(page).not.toContain(`:label="t('common.more')"`)
      expect(page).not.toContain(`:label="t('workers.moreActions')"`)
    })
  }
})

describe('repeated remove and dismiss buttons name their target', () => {
  it('SecurityTwoFactor names each passkey and the authenticator app', () => {
    const component = read('app/components/SecurityTwoFactor.vue')
    expect(component).toContain(`:aria-label="t('twoFactor.removeAria', { name: pk.nickname })"`)
    expect(component).toContain(`:aria-label="t('twoFactor.renameAria', { name: pk.nickname })"`)
    expect(component).toContain(`:aria-label="t('twoFactor.removeTotp')"`)
    expect(en['twoFactor.removeAria']).toBe('Remove passkey {name}')
    expect(en['twoFactor.renameAria']).toBe('Rename passkey {name}')
    expect(en['twoFactor.removeTotp']).toBe('Remove authenticator app')
  })

  it('AdvisoryNotice names each banner by its advisory title', () => {
    const component = read('app/components/AdvisoryNotice.vue')
    expect(component).toContain(
      `:aria-label="t('advisory.dismissAria', { title: advisory.title })"`
    )
    expect(component).toContain(`:aria-label="t('advisory.dismissFeedError')"`)
  })
})

describe('previously unlabeled controls carry an accessible name', () => {
  it('worker deploy-dialog source textarea is named for its module', () => {
    const page = read('app/pages/workers/[name].vue')
    expect(page).toContain(`:aria-label="t('worker.moduleSource', { name: selectedModule.name })"`)
  })

  it('D1 writer database select is labeled', () => {
    const view = read('app/components/D1WriterView.vue')
    expect(view).toContain(`:aria-label="t('d1Writer.databaseAria')"`)
  })

  it('D1 create-table fields are labeled per column', () => {
    const page = read('app/pages/d1/[db].vue')
    expect(page).toContain(`:aria-label="t('d1db.columnNameAria', { index: i + 1 })"`)
    expect(page).toContain(`:aria-label="t('d1db.columnTypeAria', { index: i + 1 })"`)
    expect(page).toContain(`:aria-label="t('d1db.columnPkAria', { index: i + 1 })"`)
    expect(page).toContain(`:aria-label="t('d1db.columnNotNullAria', { index: i + 1 })"`)
    expect(page).toContain(`:label="t('d1db.removeColumnFor', { index: i + 1 })"`)
  })

  it('cache-purge input is named for its mode, not the raw mode key', () => {
    const component = read('app/components/CachePurges.vue')
    expect(component).toContain(
      `:aria-label="mode === 'tags' ? t('cachePurges.tagsAria') : t('cachePurges.pathAria')"`
    )
    expect(component).not.toContain(':aria-label="mode"')
    expect(component).toContain(`:aria-label="t('cachePurges.mode')"`)
  })
})
