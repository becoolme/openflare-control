import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { assertVersionBindingTargets } from './versionBindingTargets.js'

describe('version binding target validation sharing', () => {
  it('is used by both version creation and activation', () => {
    const creation = readFileSync(
      new URL('./admin/workerVersionCreation.ts', import.meta.url),
      'utf8'
    )
    const activation = readFileSync(new URL('./planeCellVersions.ts', import.meta.url), 'utf8')
    expect(creation).toContain(
      "import { assertVersionBindingTargets } from '../versionBindingTargets.js'"
    )
    expect(activation).toContain(
      "import { assertVersionBindingTargets } from './versionBindingTargets.js'"
    )
    expect(creation).toContain("phase: 'creation'")
    expect(activation).toContain("phase: 'activation'")
    expect(creation.match(/assertVersionBindingTargets\(\{/g)).toHaveLength(2)
    expect(activation.match(/assertVersionBindingTargets\(\{/g)).toHaveLength(1)
    expect(creation).not.toContain('plane_retired_kv_namespaces')
    expect(creation).not.toContain('D1 database is not declared')
    expect(creation).not.toContain('Queue is not declared')
    expect(creation).not.toContain('Hyperdrive resource is not declared')
    expect(activation).not.toContain('KV namespace for this version no longer exists')
    expect(activation).not.toContain('R2 bucket for this version no longer exists or is not ready')
  })

  it.each(['', null])('fails closed on a malformed pinned KV route value %j', async (pinned) => {
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('from plane_versions')) {
          return { rows: [{ kv_binding_routes: { ns: pinned }, r2_binding_routes: {} }] }
        }
        if (sql.includes('from plane_kv_namespaces')) {
          return { rows: params.length === 4 ? [] : [{}] }
        }
        if (sql.includes('plane_retired_kv_namespaces')) return { rows: [] }
        throw new Error(`unexpected query: ${sql}`)
      },
    } as unknown as PoolClient

    await expect(
      assertVersionBindingTargets({
        client,
        teamId: 'team',
        clusterId: 'cell',
        bindings: [{ name: 'KV', type: 'KV', resourceId: 'ns' }],
        phase: 'activation',
        workerId: 'team:worker',
        versionId: 'version',
      })
    ).rejects.toThrow(/KV namespace no longer exists for binding "KV" .*pinned namespace/)
  })
})
