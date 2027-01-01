import { describe, expect, it } from 'vitest'
import type { OfCellCapabilities } from 'openflare-control'
import {
  UPDATER_OWNED_CAPABILITY_KEYS,
  mergeCellControllerCapabilities,
} from './nodeUpdaterCapability.js'

describe('mergeCellControllerCapabilities', () => {
  const ack: OfCellCapabilities = { cron: true, assets: true, kv: true }

  it('carries the updater-owned keys over a controller ACK that lacks them', () => {
    const stored = { cron: true, assets: true, nodeUpdater: true, trainVersion: 'v2.1.0' }
    expect(mergeCellControllerCapabilities(stored, ack)).toEqual({
      ...ack,
      nodeUpdater: true,
      trainVersion: 'v2.1.0',
    })
  })

  it('ignores updater-owned keys in the controller report itself', () => {
    const report = { ...ack, nodeUpdater: false, trainVersion: 'v9.9.9' } as OfCellCapabilities
    expect(
      mergeCellControllerCapabilities({ nodeUpdater: true, trainVersion: 'v2.1.0' }, report)
    ).toEqual({ ...ack, nodeUpdater: true, trainVersion: 'v2.1.0' })
    // Nothing stored: the ACK cannot invent updater-owned keys either.
    expect(mergeCellControllerCapabilities(null, report)).toEqual(ack)
  })

  it('still replaces controller-owned bits: a bit the controller stopped sending is dropped', () => {
    const stored = { cron: true, assets: true, kv: true, containers: true, nodeUpdater: true }
    expect(mergeCellControllerCapabilities(stored, { cron: true, assets: false })).toEqual({
      cron: true,
      assets: false,
      nodeUpdater: true,
    })
  })

  it('drops malformed stored updater-owned values instead of carrying them', () => {
    const stored = { nodeUpdater: 'yes', trainVersion: 'latest' }
    expect(mergeCellControllerCapabilities(stored, ack)).toEqual(ack)
    expect(mergeCellControllerCapabilities(['nodeUpdater'], ack)).toEqual(ack)
  })

  it('cannot set or clear the placement hold through a controller ACK', () => {
    expect(mergeCellControllerCapabilities(null, { ...ack, trainVersionVerified: false })).toEqual(
      ack
    )
    expect(
      mergeCellControllerCapabilities(
        { trainVersionVerified: false },
        { ...ack, trainVersionVerified: true }
      )
    ).toEqual({
      ...ack,
      trainVersionVerified: false,
    })
  })

  it('names exactly the keys the node updater route writes', () => {
    expect([...UPDATER_OWNED_CAPABILITY_KEYS]).toEqual([
      'nodeUpdater',
      'trainVersion',
      'trainVersionVerified',
    ])
  })
})
