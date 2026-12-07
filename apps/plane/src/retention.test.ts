import { describe, expect, it, vi } from 'vitest'
import { retentionFromEnv } from './retention.js'

describe('retention config', () => {
  it('uses deployment defaults', () => {
    expect(retentionFromEnv({})).toEqual({
      logRetentionDays: 7,
      opsRetentionDays: 30,
      metricsRetentionDays: 14,
      assetRetentionDays: 7,
      keepPerCell: 20,
      sweepMs: 21_600_000,
      auditRetentionDays: 365,
      trafficMinuteHours: 48,
      trafficDayDays: 400,
    })
  })

  it('warns once that PLANE_METRICS_RETENTION_DAYS is deprecated', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      retentionFromEnv({})
      expect(warn).not.toHaveBeenCalled()
      retentionFromEnv({ PLANE_METRICS_RETENTION_DAYS: '30' })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]![0]).toContain('PLANE_METRICS_RETENTION_DAYS is deprecated')
    } finally {
      warn.mockRestore()
    }
  })

  it('ignores a legacy PLANE_METRICS_RETENTION_DAYS above 365 instead of failing boot', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const config = retentionFromEnv({ PLANE_METRICS_RETENTION_DAYS: '400' })
      expect(config.metricsRetentionDays).toBeLessThanOrEqual(365)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]![0]).toContain('PLANE_METRICS_RETENTION_DAYS is deprecated')
    } finally {
      warn.mockRestore()
    }
  })

  it('reads overrides and rejects out-of-range values', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(
      retentionFromEnv({
        PLANE_LOG_RETENTION_DAYS: '14',
        PLANE_OPS_RETENTION_DAYS: '90',
        PLANE_METRICS_RETENTION_DAYS: '30',
        PLANE_PUBLICATION_KEEP: '5',
        PLANE_RETENTION_SWEEP_MS: '0',
        PLANE_AUDIT_RETENTION_DAYS: '90',
        PLANE_TRAFFIC_MINUTE_HOURS: '24',
        PLANE_TRAFFIC_DAY_DAYS: '30',
      })
    ).toEqual({
      logRetentionDays: 14,
      opsRetentionDays: 90,
      metricsRetentionDays: 30,
      assetRetentionDays: 7,
      keepPerCell: 5,
      sweepMs: 0,
      auditRetentionDays: 90,
      trafficMinuteHours: 24,
      trafficDayDays: 30,
    })
    expect(() => retentionFromEnv({ PLANE_LOG_RETENTION_DAYS: '366' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_OPS_RETENTION_DAYS: '3651' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_ASSET_RETENTION_DAYS: '3651' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_PUBLICATION_KEEP: '10001' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_AUDIT_RETENTION_DAYS: '3651' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_TRAFFIC_MINUTE_HOURS: '721' })).toThrow()
    expect(() => retentionFromEnv({ PLANE_TRAFFIC_DAY_DAYS: '3651' })).toThrow()
    expect(retentionFromEnv({ PLANE_AUDIT_RETENTION_DAYS: '0' }).auditRetentionDays).toBe(0)
    expect(() => retentionFromEnv({ PLANE_RETENTION_SWEEP_MS: '1000' })).toThrow()
    // Invalid numbers fall back to defaults, never crash the service.
    expect(retentionFromEnv({ PLANE_LOG_RETENTION_DAYS: 'nope' }).logRetentionDays).toBe(7)
    vi.restoreAllMocks()
  })
})
