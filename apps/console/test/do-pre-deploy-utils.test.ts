import { describe, expect, it } from 'vitest'
import {
  confirmationAsOfMs,
  parseDoPreDeployListResult,
  parseDoPreDeployRestored,
  parseDoPreDeployRestoreConfirmation,
} from '../app/utils/doPreDeploy'

const snapshot = {
  epoch: 7,
  seq: 42,
  manifest: 'do/' + 'a'.repeat(64) + '/7/snap-42.json',
  files: 2,
  bytes: 2048,
  snapshotAtMs: 1_700_000_000_000,
  pinnedAtMs: 1_700_000_001_000,
  expiresAtMs: 1_700_086_401_000,
  replacedVersion: 'old',
  version: 'new',
  writesLostMs: 65_000,
  writesLostMsAtMs: 1_700_000_065_000,
}

describe('Durable Object pre-deploy result parsers', () => {
  it('parses a snapshot list and rejects one malformed entry as a whole', () => {
    expect(parseDoPreDeployListResult({ snapshots: [snapshot] })).toEqual([snapshot])
    expect(
      parseDoPreDeployListResult({ snapshots: [snapshot, { ...snapshot, seq: -1 }] })
    ).toBeNull()
    expect(parseDoPreDeployListResult({ snapshots: 'none' })).toBeNull()
    expect(parseDoPreDeployListResult(null)).toBeNull()
  })

  it('rejects timestamps Date cannot render instead of crashing the page', () => {
    const poisoned = { ...snapshot, snapshotAtMs: 9_000_000_000_000_000 }
    expect(parseDoPreDeployListResult({ snapshots: [poisoned] })).toBeNull()
  })

  it('accepts empty version attribution from legacy runtime shapes', () => {
    const unattributed = { ...snapshot, replacedVersion: '', version: '' }
    expect(parseDoPreDeployListResult({ snapshots: [unattributed] })).toEqual([unattributed])
  })

  it('parses only the confirmation shape for the first restore step', () => {
    const confirmation = {
      confirmationRequired: true,
      writesLostMs: 65_000,
      snapshotAtMs: snapshot.snapshotAtMs,
      replacedVersion: 'old',
      version: 'new',
    }
    expect(parseDoPreDeployRestoreConfirmation(confirmation)).toEqual(confirmation)
    const unattributed = { ...confirmation, replacedVersion: '', version: '' }
    expect(parseDoPreDeployRestoreConfirmation(unattributed)).toEqual(unattributed)
    expect(confirmationAsOfMs(confirmation)).toBe(snapshot.writesLostMsAtMs)
    expect(
      confirmationAsOfMs({ ...confirmation, writesLostMs: Number.MAX_SAFE_INTEGER })
    ).toBeNull()
    expect(
      parseDoPreDeployRestoreConfirmation({ ...confirmation, confirmationRequired: false })
    ).toBeNull()
    expect(parseDoPreDeployRestoreConfirmation(snapshot)).toBeNull()
  })

  it('parses only the completed restore shape for the confirmed step', () => {
    const restored = {
      epoch: 7,
      seq: 42,
      manifest: snapshot.manifest,
      writesLostMs: 65_001,
      replacedVersion: 'old',
      version: 'new',
      fencedEpoch: 7,
      resumedEpoch: 8,
      backupKept: true,
    }
    expect(parseDoPreDeployRestored(restored)).toEqual(restored)
    const unattributed = { ...restored, replacedVersion: '', version: '' }
    expect(parseDoPreDeployRestored(unattributed)).toEqual(unattributed)
    expect(parseDoPreDeployRestored({ ...restored, backupKept: false })).toBeNull()
    expect(parseDoPreDeployRestored({ ...restored, resumedEpoch: '8' })).toBeNull()
    expect(parseDoPreDeployRestored({ epoch: 7, seq: 42 })).toBeNull()
  })
})
