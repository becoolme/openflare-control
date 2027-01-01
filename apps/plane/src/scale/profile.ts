/**
 * Seeded-volume profiles for the plane's Postgres scale suite.
 *
 * The nightly profile follows the shape of a large, long-running installation:
 * many teams and workers, one hostname per worker, 30 days of logs and meter
 * batches, three days of traffic minutes and a month of publication history.
 * The smoke profile keeps the same table mix at a size that finishes in seconds
 * while developing the suite.
 *
 * Counts are deliberately integers derived from environment-free constants so a
 * fixture run is reproducible. Override the profile with PLANE_SCALE_PROFILE.
 */
export type ScaleProfileName = 'smoke' | 'nightly'

/** Spare host rows after the bulk traffic hosts, reserved for the explicitly
 * classified retention-probe groups. */
export const SCALE_TRAFFIC_PROBE_HOSTS = 8

export interface ScaleProfile {
  name: ScaleProfileName
  cells: number
  teams: number
  workers: number
  hostnames: number
  logDays: number
  logsPerCellHour: number
  /** Bulk-traffic hosts; the probe reserve must remain after them within hostnames. */
  trafficHosts: number
  trafficHours: number
  /** Minute buckets per host per hour; must divide 60. */
  trafficMinutesPerHour: number
  /** Hourly meter batches per cell over the 30-day history. */
  meterBatchesPerCell: number
  meterEntriesPerBatch: number
  publicationsPerCell: number
  webhookDeliveries: number
  d1Ops: number
  cellOps: number
  auditEvents: number
  /** Wall-clock budgets for the throughput checks, in milliseconds. */
  budgets: {
    cellViewMs: number
    routeIndexMs: number
    usageMs: number
    tlsSweepMs: number
    renewalMs: number
    retentionMs: number
  }
}

const SMOKE: ScaleProfile = {
  name: 'smoke',
  cells: 8,
  teams: 1_000,
  workers: 10_000,
  hostnames: 10_000,
  logDays: 30,
  logsPerCellHour: 10,
  trafficHosts: 1_000,
  trafficHours: 72,
  trafficMinutesPerHour: 2,
  meterBatchesPerCell: 720,
  meterEntriesPerBatch: 5,
  publicationsPerCell: 100,
  webhookDeliveries: 10_000,
  d1Ops: 10_000,
  cellOps: 10_000,
  auditEvents: 5_000,
  budgets: {
    cellViewMs: 1_500,
    routeIndexMs: 3_000,
    usageMs: 2_000,
    tlsSweepMs: 10_000,
    renewalMs: 15_000,
    retentionMs: 120_000,
  },
}

const NIGHTLY: ScaleProfile = {
  name: 'nightly',
  cells: 20,
  teams: 5_000,
  workers: 50_000,
  hostnames: 50_000,
  logDays: 30,
  logsPerCellHour: 50,
  trafficHosts: 5_000,
  trafficHours: 72,
  trafficMinutesPerHour: 4,
  meterBatchesPerCell: 720,
  meterEntriesPerBatch: 10,
  publicationsPerCell: 200,
  webhookDeliveries: 50_000,
  d1Ops: 50_000,
  cellOps: 50_000,
  auditEvents: 20_000,
  budgets: {
    cellViewMs: 1_500,
    routeIndexMs: 5_000,
    usageMs: 3_000,
    tlsSweepMs: 10_000,
    renewalMs: 30_000,
    retentionMs: 600_000,
  },
}

export function resolveScaleProfile(raw = process.env.PLANE_SCALE_PROFILE): ScaleProfile {
  const name = (raw?.trim() || 'nightly') as ScaleProfileName
  if (name === 'smoke') return { ...SMOKE, budgets: { ...SMOKE.budgets } }
  if (name === 'nightly') return { ...NIGHTLY, budgets: { ...NIGHTLY.budgets } }
  throw new Error(`PLANE_SCALE_PROFILE must be smoke or nightly, got ${JSON.stringify(raw ?? '')}`)
}

/** Validate the invariants the fixture SQL relies on. */
export function validateScaleProfile(profile: ScaleProfile): void {
  for (const [key, value] of Object.entries(profile)) {
    if (key === 'name' || key === 'budgets') continue
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`scale profile ${key} must be a positive integer`)
    }
  }
  for (const [key, value] of Object.entries(profile.budgets)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`scale profile budgets.${key} must be a positive integer`)
    }
  }
  if (profile.teams > profile.workers) {
    throw new Error('scale profile teams must not exceed workers')
  }
  if (profile.hostnames > profile.workers) {
    throw new Error('scale profile hostnames must not exceed workers')
  }
  if (profile.trafficHosts > profile.hostnames) {
    throw new Error('scale profile trafficHosts must not exceed hostnames')
  }
  if (profile.trafficHosts + SCALE_TRAFFIC_PROBE_HOSTS > profile.hostnames) {
    throw new Error(
      `scale profile trafficHosts must leave ${SCALE_TRAFFIC_PROBE_HOSTS} spare hostnames for retention probes`
    )
  }
  if (60 % profile.trafficMinutesPerHour !== 0) {
    throw new Error('scale profile trafficMinutesPerHour must divide 60')
  }
  if (profile.logDays < 7) {
    throw new Error('scale profile logDays must be at least the 7-day retention window')
  }
  if (profile.meterEntriesPerBatch > profile.workers) {
    throw new Error('scale profile meterEntriesPerBatch must not exceed workers')
  }
}
