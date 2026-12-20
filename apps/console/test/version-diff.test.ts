import { describe, expect, it } from 'vitest'
import { diffVersions, publicationFailure, sameVersionValue } from '~/utils/versionDiff'

const versions = [
  {
    versionId: 'v2',
    bundleSha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    mainModule: 'main.js',
    bindings: [
      { name: 'KV', type: 'kv_namespace' },
      { name: 'QUEUE', type: 'queue' },
    ],
    varValues: { API_URL: 'https://example.com', MODE: 'prod' },
    compatibilityDate: '2026-01-01',
    crons: ['0 * * * *'],
  },
  {
    versionId: 'v1',
    bundleSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    mainModule: 'main.js',
    bindings: [{ name: 'KV', type: 'kv_namespace' }],
    varValues: { API_URL: 'https://example.com' },
    compatibilityDate: '2025-12-01',
    crons: [],
  },
]

describe('versionDiff', () => {
  it('labels and summarizes changed fields without dumping raw JSON as the primary view', () => {
    const rows = diffVersions(versions, 'v1', 'v2')
    expect(rows.map((row) => row.key)).toEqual([
      'bundleSha256',
      'compatibilityDate',
      'bindings',
      'varValues',
      'crons',
    ])
    expect(rows.find((row) => row.key === 'bindings')?.label).toBe('Bindings')
    expect(rows.find((row) => row.key === 'bindings')?.summary).toContain('QUEUE')
    expect(rows.find((row) => row.key === 'varValues')?.summary).toBe('API_URL → API_URL, MODE')
    expect(rows.find((row) => row.key === 'bundleSha256')?.summary).toContain('aaaaaaaaaaaaaaaa…')
  })

  it('compares config values independent of object key order', () => {
    expect(sameVersionValue({ a: 1, b: [2] }, { b: [2], a: 1 })).toBe(true)
    expect(sameVersionValue({ a: 1 }, { a: 2 })).toBe(false)
  })

  it('returns no rows when the versions are identical or missing', () => {
    expect(diffVersions(versions, 'v1', 'v1')).toEqual([])
    expect(diffVersions(versions, 'missing', 'v2')).toEqual([])
  })

  it('explains a rejected publication with the cell-reported detail and a next step', () => {
    expect(
      publicationFailure({
        ackStatus: 'REJECTED',
        ackReason: 'bundle digest mismatch',
        ackTenantFailures: [],
      })
    ).toEqual({
      title: 'Rollout rejected',
      detail: 'bundle digest mismatch',
      next: 'Review the cell-reported error, then redeploy or activate the previous version.',
    })
    expect(publicationFailure({ ackStatus: 'APPLIED' })).toBeNull()
    expect(
      publicationFailure({
        ackStatus: 'PARTIAL',
        ackTenantFailures: [{ tenant: 'acme', code: 'OF_APPLY_FAILED' }],
      })?.detail
    ).toContain('acme: OF_APPLY_FAILED')
  })
})
