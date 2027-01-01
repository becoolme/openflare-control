import type { PoolClient } from 'pg'
import { SCALE_TRAFFIC_PROBE_HOSTS, type ScaleProfile } from './profile.js'

/**
 * Small, explicitly classified traffic rows inside the large scale fixture.
 *
 * The bulk traffic fixture exists for volume. These rows exist for the
 * retention guards: each scenario uses one fixed reference time, so a row's
 * classification does not move while the test is running. The two reference
 * times straddle one UTC midnight; the narrow post-midnight overlap is the
 * case that made a wall-clock-dependent assertion flaky.
 */
export type TrafficRetentionProbeScenario = 'beforeMidnight' | 'afterMidnight'
export type TrafficRetentionProbeGroup = 'eligible' | 'utcProtected' | 'dirty' | 'missingAggregate'

export interface TrafficRetentionProbeMinute {
  scenario: TrafficRetentionProbeScenario
  group: TrafficRetentionProbeGroup
  cellId: string
  hostname: string
  claimId: string
  bucket: Date
  day: string
}

export interface TrafficRetentionProbeDay {
  scenario: TrafficRetentionProbeScenario
  group: TrafficRetentionProbeGroup
  cellId: string
  hostname: string
  claimId: string
  day: string
}

export interface TrafficRetentionProbe {
  references: Record<TrafficRetentionProbeScenario, Date>
  minutes: TrafficRetentionProbeMinute[]
  aggregates: TrafficRetentionProbeDay[]
  dirtyMarkers: TrafficRetentionProbeDay[]
  hostnames: string[]
  rowsPerGroup: number
}

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
export const TRAFFIC_RETENTION_PROBE_ROWS_PER_GROUP = 3

const GROUPS: Array<{
  scenario: TrafficRetentionProbeScenario
  group: TrafficRetentionProbeGroup
}> = [
  { scenario: 'beforeMidnight', group: 'eligible' },
  { scenario: 'beforeMidnight', group: 'utcProtected' },
  { scenario: 'beforeMidnight', group: 'dirty' },
  { scenario: 'beforeMidnight', group: 'missingAggregate' },
  { scenario: 'afterMidnight', group: 'eligible' },
  { scenario: 'afterMidnight', group: 'utcProtected' },
  { scenario: 'afterMidnight', group: 'dirty' },
  { scenario: 'afterMidnight', group: 'missingAggregate' },
]

if (GROUPS.length !== SCALE_TRAFFIC_PROBE_HOSTS) {
  throw new Error(
    'traffic retention probe group count does not match the profile spare-host reserve'
  )
}

const pad = (value: number, width: number): string => String(value).padStart(width, '0')

function utcDayStart(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS
}

function utcDayString(ms: number): string {
  return new Date(utcDayStart(ms)).toISOString().slice(0, 10)
}

/** References 30 minutes before and after the UTC midnight at the start of
 * `now`'s day. They are probe inputs, not the wall clock: every expectation
 * uses one of these fixed values. */
export function trafficRetentionProbeReferences(
  now = new Date()
): Record<TrafficRetentionProbeScenario, Date> {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return {
    beforeMidnight: new Date(midnight - 30 * MINUTE_MS),
    afterMidnight: new Date(midnight + 30 * MINUTE_MS),
  }
}

export function buildTrafficRetentionProbe(
  prefix: string,
  profile: ScaleProfile,
  now = new Date()
): TrafficRetentionProbe {
  const references = trafficRetentionProbeReferences(now)
  const rowsPerGroup = TRAFFIC_RETENTION_PROBE_ROWS_PER_GROUP
  const minutes: TrafficRetentionProbeMinute[] = []
  const aggregates: TrafficRetentionProbeDay[] = []
  const dirtyMarkers: TrafficRetentionProbeDay[] = []
  const hostnames: string[] = []

  for (const [groupIndex, placement] of GROUPS.entries()) {
    const hostNumber = profile.trafficHosts + groupIndex + 1
    const cellNumber = ((hostNumber - 1) % profile.cells) + 1
    const cellId = `${prefix}-cell-${pad(cellNumber, 2)}`
    const hostname = `${prefix}-${hostNumber}.scale.example`
    const claimId = `${prefix}-host-${pad(hostNumber, 6)}`
    hostnames.push(hostname)
    const reference = references[placement.scenario]
    const referenceDay = utcDayStart(reference.getTime())
    const hourCutoff = reference.getTime() - 48 * HOUR_MS
    const eligibleDay = referenceDay - 3 * DAY_MS

    const buckets: number[] = []
    if (placement.group === 'utcProtected') {
      // Strictly older than 48 hours, but still inside the current-or-two-
      // previous-UTC-day protected window. Five-minute margins keep the row
      // inside that day even for the narrow just-after-midnight overlap.
      for (let index = 0; index < rowsPerGroup; index += 1) {
        buckets.push(hourCutoff - (index + 1) * 5 * MINUTE_MS)
      }
    } else {
      const hour = placement.group === 'eligible' ? 12 : placement.group === 'dirty' ? 13 : 14
      for (let index = 0; index < rowsPerGroup; index += 1) {
        buckets.push(eligibleDay + hour * HOUR_MS + index * 5 * MINUTE_MS)
      }
    }

    for (const bucket of buckets) {
      minutes.push({
        scenario: placement.scenario,
        group: placement.group,
        cellId,
        hostname,
        claimId,
        bucket: new Date(bucket),
        day: utcDayString(bucket),
      })
    }

    if (placement.group !== 'missingAggregate') {
      const day = utcDayString(buckets[0]!)
      aggregates.push({
        scenario: placement.scenario,
        group: placement.group,
        cellId,
        hostname,
        claimId,
        day,
      })
    }
    if (placement.group === 'dirty') {
      dirtyMarkers.push({
        scenario: placement.scenario,
        group: placement.group,
        cellId,
        hostname,
        claimId,
        day: utcDayString(buckets[0]!),
      })
    }
  }

  return { references, minutes, aggregates, dirtyMarkers, hostnames, rowsPerGroup }
}

/** Replace only the probe rows. The retention pass rolls up and prunes some
 * of them as part of the scale drain test, so the focused safeguard check
 * rewrites this small fixture before exercising the prune in a rollback-only
 * transaction. */
export async function writeTrafficRetentionProbe(
  client: Pick<PoolClient, 'query'>,
  probe: TrafficRetentionProbe
): Promise<void> {
  await client.query('delete from plane_traffic_rollup_dirty where hostname = any($1::text[])', [
    probe.hostnames,
  ])
  await client.query('delete from plane_traffic_path_day where hostname = any($1::text[])', [
    probe.hostnames,
  ])
  await client.query('delete from plane_traffic_country_day where hostname = any($1::text[])', [
    probe.hostnames,
  ])
  await client.query('delete from plane_traffic_day where hostname = any($1::text[])', [
    probe.hostnames,
  ])
  await client.query('delete from plane_traffic_minute where hostname = any($1::text[])', [
    probe.hostnames,
  ])

  await client.query(
    `insert into plane_traffic_minute
       (cell_id, hostname, bucket, requests, bytes_in, bytes_out, visitors, claim_id)
     select m.cell_id, m.hostname, m.bucket, 1, 1, 1, 1, m.claim_id
       from unnest($1::text[], $2::text[], $3::timestamptz[], $4::text[])
         as m(cell_id, hostname, bucket, claim_id)`,
    [
      probe.minutes.map((row) => row.cellId),
      probe.minutes.map((row) => row.hostname),
      probe.minutes.map((row) => row.bucket),
      probe.minutes.map((row) => row.claimId),
    ]
  )
  await client.query(
    `insert into plane_traffic_day
       (cell_id, hostname, day, requests, bytes_in, bytes_out, visitors, claim_id)
     select d.cell_id, d.hostname, d.day, 1, 1, 1, 1, d.claim_id
       from unnest($1::text[], $2::text[], $3::date[], $4::text[])
         as d(cell_id, hostname, day, claim_id)`,
    [
      probe.aggregates.map((row) => row.cellId),
      probe.aggregates.map((row) => row.hostname),
      probe.aggregates.map((row) => row.day),
      probe.aggregates.map((row) => row.claimId),
    ]
  )
  await client.query(
    `insert into plane_traffic_rollup_dirty (cell_id, hostname, day, claim_id)
     select d.cell_id, d.hostname, d.day, d.claim_id
       from unnest($1::text[], $2::text[], $3::date[], $4::text[])
         as d(cell_id, hostname, day, claim_id)`,
    [
      probe.dirtyMarkers.map((row) => row.cellId),
      probe.dirtyMarkers.map((row) => row.hostname),
      probe.dirtyMarkers.map((row) => row.day),
      probe.dirtyMarkers.map((row) => row.claimId),
    ]
  )
}

export function trafficRetentionProbeHostname(
  probe: TrafficRetentionProbe,
  scenario: TrafficRetentionProbeScenario,
  group: TrafficRetentionProbeGroup
): string {
  const row = probe.minutes.find((minute) => minute.scenario === scenario && minute.group === group)
  if (!row) throw new Error(`missing traffic retention probe row for ${scenario}/${group}`)
  return row.hostname
}
