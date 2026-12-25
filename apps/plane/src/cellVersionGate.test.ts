import { describe, expect, it } from 'vitest'
import {
  compareTrainVersions,
  evaluateCellVersionGate,
  parseTrainVersion,
  planeReleaseVersion,
} from './cellVersionGate.js'

describe('cell release-train version gate', () => {
  it('allows cells without a reported train version (pre-node-updater)', () => {
    expect(evaluateCellVersionGate(null, 'v2.0.0')).toEqual({
      trainVersion: null,
      allowed: true,
      reason: null,
    })
    expect(evaluateCellVersionGate({}, 'v2.0.0')).toEqual({
      trainVersion: null,
      allowed: true,
      reason: null,
    })
  })

  it('allows equal, one-minor-behind and same-minor older patch cells', () => {
    for (const cellVersion of ['v2.2.0', 'v2.1.9', 'v2.2.0']) {
      const gate = evaluateCellVersionGate({ trainVersion: cellVersion }, 'v2.2.0')
      expect(gate, cellVersion).toEqual({
        trainVersion: cellVersion,
        allowed: true,
        reason: null,
      })
    }
    expect(evaluateCellVersionGate({ trainVersion: 'v2.1.9' }, 'v2.2.0')).toMatchObject({
      allowed: true,
    })
    expect(evaluateCellVersionGate({ trainVersion: 'v2.2.0' }, 'v2.2.1')).toMatchObject({
      allowed: true,
    })
  })

  it('blocks a cell newer than the plane', () => {
    const gate = evaluateCellVersionGate({ trainVersion: 'v2.1.0' }, 'v2.0.0')
    assertBlocked(gate, /ahead of the plane/)
    const rc = evaluateCellVersionGate({ trainVersion: 'v2.0.0' }, 'v2.0.0-rc.1')
    assertBlocked(rc, /ahead of the plane/)
  })

  it('blocks a cell more than one minor behind the plane', () => {
    const gate = evaluateCellVersionGate({ trainVersion: 'v2.0.0' }, 'v2.2.0')
    assertBlocked(gate, /more than one minor version behind/)
    const major = evaluateCellVersionGate({ trainVersion: 'v1.9.0' }, 'v2.0.0')
    assertBlocked(major, /more than one minor version behind/)
    const far = evaluateCellVersionGate({ trainVersion: 'v0.9.0' }, 'v0.12.0')
    assertBlocked(far, /more than one minor version behind/)
  })

  it('orders release candidates before their stable release', () => {
    const rc1 = parseTrainVersion('v2.0.0-rc.1')
    const rc2 = parseTrainVersion('v2.0.0-rc.2')
    const stable = parseTrainVersion('v2.0.0')
    expect(rc1 && rc2 && compareTrainVersions(rc1, rc2)).toBe(-1)
    expect(rc1 && stable && compareTrainVersions(rc1, stable)).toBe(-1)
    expect(parseTrainVersion('latest')).toBeNull()
  })

  it('derives the plane release tag from the running image env with a package fallback', () => {
    expect(planeReleaseVersion({ OPENFLARE_VERSION: 'v3.4.5' })).toBe('v3.4.5')
    expect(planeReleaseVersion({ OPENFLARE_VERSION: '3.4.5' })).toBe('v3.4.5')
    expect(planeReleaseVersion({ OPENFLARE_PLATFORM_VERSION: 'v4.0.0' })).toBe('v4.0.0')
    expect(planeReleaseVersion({ OPENFLARE_VERSION: 'dev' })).toMatch(/^v\d+\.\d+\.\d+/)
  })
})

function assertBlocked(gate: ReturnType<typeof evaluateCellVersionGate>, pattern: RegExp) {
  expect(gate.allowed).toBe(false)
  expect(gate.reason).toMatch(pattern)
}
