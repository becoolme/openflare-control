import { describe, expect, it } from 'vitest'
import { SCALE_TRAFFIC_PROBE_HOSTS, resolveScaleProfile } from './profile.js'
import {
  buildTrafficRetentionProbe,
  trafficRetentionProbeReferences,
  type TrafficRetentionProbe,
  type TrafficRetentionProbeScenario,
} from './trafficRetentionProbe.js'

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

function utcDayString(ms: number): string {
  return new Date(Math.floor(ms / DAY_MS) * DAY_MS).toISOString().slice(0, 10)
}

function scenarioRows(
  probe: TrafficRetentionProbe,
  scenario: TrafficRetentionProbeScenario,
  group: 'eligible' | 'utcProtected' | 'dirty' | 'missingAggregate'
) {
  return probe.minutes.filter((row) => row.scenario === scenario && row.group === group)
}

function expectScenarioShape(
  probe: TrafficRetentionProbe,
  scenario: TrafficRetentionProbeScenario
) {
  const reference = probe.references[scenario]
  const hourCutoff = reference.getTime() - 48 * HOUR_MS
  const protectedStart = utcDayString(reference.getTime() - 2 * DAY_MS)

  for (const group of ['eligible', 'dirty', 'missingAggregate'] as const) {
    const rows = scenarioRows(probe, scenario, group)
    expect(rows).toHaveLength(probe.rowsPerGroup)
    for (const row of rows) {
      expect(row.bucket.getTime(), `${scenario}/${group} must pass the hour cutoff`).toBeLessThan(
        hourCutoff
      )
      expect(row.day < protectedStart, `${scenario}/${group} must be outside the UTC window`).toBe(
        true
      )
    }
  }

  const utcProtected = scenarioRows(probe, scenario, 'utcProtected')
  expect(utcProtected).toHaveLength(probe.rowsPerGroup)
  for (const row of utcProtected) {
    expect(row.bucket.getTime(), `${scenario}/utcProtected must pass the hour cutoff`).toBeLessThan(
      hourCutoff
    )
    expect(row.day, `${scenario}/utcProtected must stay inside the UTC window`).toBe(protectedStart)
  }

  for (const group of ['eligible', 'utcProtected', 'dirty'] as const) {
    expect(
      probe.aggregates.filter((row) => row.scenario === scenario && row.group === group),
      `${scenario}/${group} needs its daily aggregate`
    ).toHaveLength(1)
  }
  expect(
    probe.aggregates.filter((row) => row.scenario === scenario && row.group === 'missingAggregate'),
    `${scenario}/missingAggregate must not have a daily aggregate`
  ).toHaveLength(0)

  const dirty = probe.dirtyMarkers.filter((row) => row.scenario === scenario)
  expect(dirty).toHaveLength(1)
  expect(dirty[0]?.group).toBe('dirty')
}

describe('traffic retention scale probe', () => {
  it('uses fixed references 30 minutes before and after the same UTC midnight', () => {
    const references = trafficRetentionProbeReferences(new Date('2026-05-20T12:00:00.000Z'))
    expect(references.beforeMidnight.toISOString()).toBe('2026-05-19T23:30:00.000Z')
    expect(references.afterMidnight.toISOString()).toBe('2026-05-20T00:30:00.000Z')
  })

  it('seeds distinct retention groups outside the bulk traffic hosts', () => {
    const profile = resolveScaleProfile('smoke')
    const probe = buildTrafficRetentionProbe('scale', profile, new Date('2026-05-20T12:00:00.000Z'))
    expect(new Set(probe.hostnames).size).toBe(probe.hostnames.length)
    for (const hostname of probe.hostnames) {
      const hostNumber = Number(hostname.match(/^scale-(\d+)\.scale\.example$/)?.[1])
      expect(hostNumber).toBeGreaterThan(profile.trafficHosts)
      expect(hostNumber).toBeLessThanOrEqual(profile.hostnames)
    }
    expect(probe.minutes).toHaveLength(SCALE_TRAFFIC_PROBE_HOSTS * probe.rowsPerGroup)
    expect(probe.aggregates).toHaveLength(6)
    expect(probe.dirtyMarkers).toHaveLength(2)
  })

  it('places probe rows in the same cell as their hostname fixture row', () => {
    const base = resolveScaleProfile('smoke')
    const profile = { ...base, trafficHosts: base.trafficHosts + 1 }
    const probe = buildTrafficRetentionProbe('scale', profile, new Date('2026-05-20T12:00:00.000Z'))
    for (const row of probe.minutes) {
      const hostNumber = Number(row.hostname.match(/^scale-(\d+)\.scale\.example$/)?.[1])
      const cellNumber = ((hostNumber - 1) % profile.cells) + 1
      expect(row.cellId).toBe(`scale-cell-${String(cellNumber).padStart(2, '0')}`)
    }
  })

  it('classifies every group for the pre-midnight reference', () => {
    const probe = buildTrafficRetentionProbe(
      'scale',
      resolveScaleProfile('smoke'),
      new Date('2026-05-20T12:00:00.000Z')
    )
    expectScenarioShape(probe, 'beforeMidnight')
  })

  it('classifies every group for the narrow post-midnight overlap', () => {
    const probe = buildTrafficRetentionProbe(
      'scale',
      resolveScaleProfile('smoke'),
      new Date('2026-05-20T12:00:00.000Z')
    )
    expectScenarioShape(probe, 'afterMidnight')
  })
})
