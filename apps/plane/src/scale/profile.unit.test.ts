import { describe, expect, it } from 'vitest'
import { resolveScaleProfile, validateScaleProfile, type ScaleProfile } from './profile.js'

const profile = (mutate: (value: ScaleProfile) => void): ScaleProfile => {
  const value = resolveScaleProfile('smoke')
  mutate(value)
  return value
}

describe('scale profile selection and validation', () => {
  it('resolves smoke and nightly profiles as independent copies', () => {
    const smoke = resolveScaleProfile('smoke')
    expect(smoke.name).toBe('smoke')
    smoke.budgets.cellViewMs = 1
    expect(resolveScaleProfile('smoke').budgets.cellViewMs).not.toBe(1)
    expect(resolveScaleProfile('nightly').name).toBe('nightly')
    expect(resolveScaleProfile('').name).toBe('nightly')
    expect(() => resolveScaleProfile('bench')).toThrow(/PLANE_SCALE_PROFILE/)
  })

  it('accepts the built-in invariants', () => {
    expect(() => validateScaleProfile(resolveScaleProfile('smoke'))).not.toThrow()
    expect(() => validateScaleProfile(resolveScaleProfile('nightly'))).not.toThrow()
  })

  it('requires positive integer counts and budgets', () => {
    for (const value of [0, 1.5, Number.NaN]) {
      expect(() => validateScaleProfile(profile((p) => (p.cells = value)))).toThrow(
        /cells must be a positive integer/
      )
      expect(() => validateScaleProfile(profile((p) => (p.budgets.usageMs = value)))).toThrow(
        /budgets\.usageMs must be a positive integer/
      )
    }
  })

  it('enforces the relational sizing invariants used by the fixture SQL', () => {
    const cases: Array<[ScaleProfile, RegExp]> = [
      [profile((p) => (p.teams = p.workers + 1)), /teams must not exceed workers/],
      [profile((p) => (p.hostnames = p.workers + 1)), /hostnames must not exceed workers/],
      [
        profile((p) => (p.trafficHosts = p.hostnames + 1)),
        /trafficHosts must not exceed hostnames/,
      ],
      [profile((p) => (p.trafficHosts = p.hostnames - 7)), /must leave 8 spare hostnames/],
      [profile((p) => (p.trafficMinutesPerHour = 7)), /trafficMinutesPerHour must divide 60/],
      [profile((p) => (p.logDays = 6)), /logDays must be at least/],
      [
        profile((p) => (p.meterEntriesPerBatch = p.workers + 1)),
        /meterEntriesPerBatch must not exceed workers/,
      ],
    ]
    for (const [value, message] of cases) {
      expect(() => validateScaleProfile(value)).toThrow(message)
    }
  })
})
