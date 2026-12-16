import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { bindingRecordSchema } from '../admin/bindingSchema.js'
const helperPath = new URL('../../../../scripts/lib/binding-recipes.mjs', import.meta.url).href
const { bindingRecipe } = await import(helperPath)
const definitions = JSON.parse(
  readFileSync(
    new URL('../../../../contract/definitions/extended-binding-smokes.v1.json', import.meta.url),
    'utf8'
  )
)
const identities = { resourceId: 'a'.repeat(26), indexName: 'test-index' }
describe('declared real-binding recipes use the production management API shape', () => {
  for (const row of definitions.scenarios.filter(
    (item: { bindingRecordTemplate?: unknown }) => item.bindingRecordTemplate
  )) {
    it(row.id, () => {
      const record = bindingRecipe(row.bindingRecordTemplate, {
        ...identities,
        resourceId:
          row.binding === 'service-bindings'
            ? 'team:worker'
            : row.binding === 'unsafe-eval'
              ? 'unsafe-eval'
              : row.binding === 'worker-loader'
                ? 'loader'
                : identities.resourceId,
      })
      expect(bindingRecordSchema.safeParse(record).success).toBe(true)
      if (['unsafe-eval', 'worker-loader'].includes(row.binding))
        expect(bindingRecordSchema.safeParse({ ...record, permissionRead: true }).success).toBe(
          false
        )
      if (row.binding === 'vectorize') {
        const { indexName: removed, ...missing } = record
        expect(removed).toBe('test-index')
        expect(bindingRecordSchema.safeParse(missing).success).toBe(false)
        expect(bindingRecordSchema.safeParse({ ...record, dimensions: 1537 }).success).toBe(false)
      }
    })
  }
  it('fails closed when the resource fixture was not provisioned', () => {
    expect(() => bindingRecipe({ resourceId: '$resourceId' }, {})).toThrow(/identity resourceId/)
  })
})

describe('declarative remaining binding records', () => {
  for (const row of definitions.scenarios.filter((s: { recipe?: { bindings?: unknown[] }[] }) =>
    s.recipe?.some((step) => step.bindings?.length)
  )) {
    it(row.id, async () => {
      const { resolveRecipe } = await import(
        new URL('../../../../scripts/lib/live-recipes.mjs', import.meta.url).href
      )
      const vars = {
        team: 'fixture',
        name: 'probe',
        pg: { pgTenant: { pg_id: 'a'.repeat(26) } },
        stream: { stream: { stream_id: 'a'.repeat(32) } },
        kv: { namespace: { namespace_id: 'a'.repeat(26) } },
      }
      for (const step of row.recipe)
        for (const binding of step.bindings ?? []) {
          const record = resolveRecipe(binding, vars)
          expect(bindingRecordSchema.safeParse(record).success).toBe(true)
          expect(
            bindingRecordSchema.safeParse({ ...record, unknownContractField: true }).success
          ).toBe(false)
        }
    })
  }
})
