/** Vendored OpenFlare migration-prepare wire fixtures must remain directly
 * consumable by the plane-side validators; scripts/check-openflare-contract.mjs
 * pins these files to the runtime revision. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  parseContainerMigrationPrepareDoneResult,
  verifyContainerMigrationPrepareDone,
} from './containerMigrationPrepare.js'

type WireFixture = { status?: string; result?: unknown; error?: unknown }

const fixture = (name: string): WireFixture =>
  JSON.parse(
    readFileSync(
      new URL(`../../../packages/control/test/fixtures/${name}`, import.meta.url),
      'utf8'
    )
  ) as WireFixture

const payload = {
  migrationId: 'mig_01',
  containerId: 'ct_01',
  imageDigest: 'a'.repeat(64),
  volumes: [{ volumeId: 'vol_01', name: 'data' }],
}

describe('container migration prepare runtime wire fixtures', () => {
  it('accepts the DONE fixture for the matching operation payload', () => {
    const ack = fixture('migration-prepare-ack-done.json')
    expect(ack.status).toBe('DONE')
    const result = parseContainerMigrationPrepareDoneResult(ack.result)
    expect(result).toEqual(ack.result)
    expect(result && verifyContainerMigrationPrepareDone(payload, result)).toBe(true)
    expect(
      result &&
        verifyContainerMigrationPrepareDone({ ...payload, imageDigest: 'b'.repeat(64) }, result)
    ).toBe(false)
    expect(
      result &&
        verifyContainerMigrationPrepareDone(
          { ...payload, volumes: [{ volumeId: 'vol_other', name: 'data' }] },
          result
        )
    ).toBe(false)
  })

  it('keeps the FAILED fixture error code in the contracted migration-prepare vocabulary', () => {
    const ack = fixture('migration-prepare-ack-failed.json')
    expect(ack).toMatchObject({
      status: 'FAILED',
      error: 'E_MIGRATION_PREPARE_TARGET_VOLUME_NON_EMPTY: target volume vol_01 is not empty',
    })
  })
})
