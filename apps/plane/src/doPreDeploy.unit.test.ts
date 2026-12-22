/** Vendored OpenFlare pre-deploy wire fixtures must remain directly
 * consumable by the plane-side validators; scripts/check-openflare-contract.mjs
 * pins these files to the runtime revision. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseDoPreDeployListDoneResult, parseDoPreDeployRestoreDoneResult } from './doPreDeploy.js'

type WireFixture = Record<string, unknown> & { result?: unknown }

const fixture = (name: string): WireFixture =>
  JSON.parse(
    readFileSync(
      new URL(`../../../packages/control/test/fixtures/${name}`, import.meta.url),
      'utf8'
    )
  ) as WireFixture
const uniqueKey = 'a'.repeat(64)

describe('Durable Object pre-deploy runtime wire fixtures', () => {
  it('keeps the operation payloads in the scoped relay shape', () => {
    expect(fixture('do-pre-deploy-list-op-payload.json')).toEqual({ uniqueKey })
    expect(fixture('do-pre-deploy-restore-op-payload.json')).toEqual({
      confirm: true,
      epoch: 2,
      seq: 1_234_567_890,
      uniqueKey,
    })
  })

  it('accepts the list DONE fixture for its own class key', () => {
    const ack = fixture('do-pre-deploy-ack-list-done.json')
    expect(parseDoPreDeployListDoneResult(ack.result, uniqueKey)).toEqual(ack.result)
  })

  it('accepts the unconfirmed restore DONE fixture only for an unconfirmed op', () => {
    const ack = fixture('do-pre-deploy-ack-restore-confirmation.json')
    const expected = { epoch: 2, seq: 1_234_567_890, uniqueKey }
    expect(parseDoPreDeployRestoreDoneResult(ack.result, false, expected)).toEqual(ack.result)
    expect(parseDoPreDeployRestoreDoneResult(ack.result, true, expected)).toBeNull()
  })

  it('accepts the confirmed restore DONE fixture only for a confirmed op', () => {
    const ack = fixture('do-pre-deploy-ack-restore-done.json')
    const expected = { epoch: 2, seq: 1_234_567_890, uniqueKey }
    expect(parseDoPreDeployRestoreDoneResult(ack.result, true, expected)).toEqual(ack.result)
    expect(parseDoPreDeployRestoreDoneResult(ack.result, false, expected)).toBeNull()
  })
})
