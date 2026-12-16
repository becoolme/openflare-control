import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

function vueFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? vueFiles(p) : p.endsWith('.vue') ? [p] : []
  })
}

/** useAsyncData's `pending` is true on every refresh/poll too; a bare
 *  `v-if="pending"` therefore swaps rows for "Loading…" on each poll and the
 *  table flashes. Loading placeholders must also require that no data exists. */
describe('refresh does not flash loading placeholders', () => {
  it('has no bare `v-if="pending"` loading rows', () => {
    const offenders = [...vueFiles('app/pages'), ...vueFiles('app/components')].filter(
      (f) =>
        /v-(else-)?if="pending"/.test(readFileSync(f, 'utf8')) &&
        !f.endsWith('kit/api.vue') &&
        !f.endsWith('GitStageLogs.vue') // local loads; live polls keep the current stage while refreshing
    )
    expect(offenders).toEqual([])
  })
})
