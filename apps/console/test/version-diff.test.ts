import { describe, expect, it } from 'vitest'
import { translate } from '~/composables/useI18n'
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
      detail: 'The cell rejected this revision.',
      next: 'Review the cell-reported error, then redeploy or activate the previous version.',
      rawDetails: ['bundle digest mismatch'],
    })
    expect(publicationFailure({ ackStatus: 'APPLIED' })).toBeNull()
    const partial = publicationFailure({
      ackStatus: 'PARTIAL',
      ackTenantFailures: [{ tenant: 'acme', code: 'OF_APPLY_FAILED' }],
    })
    expect(partial?.detail).toBe('Some tenants applied the revision and some did not.')
    expect(partial?.rawDetails).toEqual(['acme: OF_APPLY_FAILED'])
  })

  it('explains a superseded rollout as needing no action', () => {
    expect(publicationFailure({ ackStatus: 'SUPERSEDED' })).toEqual({
      title: 'Superseded',
      detail: 'A newer publication replaced this revision before it was applied.',
      next: 'No action is needed; the newer revision is the current rollout.',
      rawDetails: [],
    })
  })

  it('distinguishes an expired rollout from a still-pending one', () => {
    expect(
      publicationFailure({
        ackStatus: 'EXPIRED',
        ackReason: 'no acknowledgement before expiry',
        ackTenantFailures: [],
      })
    ).toEqual({
      title: 'Rollout expired',
      detail: 'The cell did not acknowledge this publication before it expired.',
      next: 'Check the cell connection and logs, then retry the deployment or activation.',
      rawDetails: ['no acknowledgement before expiry'],
    })
    expect(publicationFailure({ ackStatus: 'ACKED' })?.detail).toBe(
      'The cell has not applied this revision yet.'
    )
  })

  it('localizes rollout failure copy while keeping cell diagnostics raw', () => {
    const zh = (key: string) => translate('zh-CN', key)
    const failure = publicationFailure(
      {
        ackStatus: 'REJECTED',
        ackReason: 'bundle digest mismatch',
        ackTenantFailures: [],
      },
      zh
    )
    expect(failure).toEqual({
      title: translate('zh-CN', 'deployments.rolloutFailure.rejected.title'),
      detail: translate('zh-CN', 'deployments.rolloutFailure.rejected.detail'),
      next: translate('zh-CN', 'deployments.rolloutFailure.rejected.next'),
      rawDetails: ['bundle digest mismatch'],
    })
    expect(failure?.detail).not.toContain('bundle digest mismatch')
  })
})
