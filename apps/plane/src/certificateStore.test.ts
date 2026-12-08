import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CERT_RENEWAL_TAKEOVER_DAYS,
  parseCertificateTakeoverDays,
} from './certificateStore.js'

describe('certificate renewal takeover configuration', () => {
  it('uses a short production default', () => {
    expect(DEFAULT_CERT_RENEWAL_TAKEOVER_DAYS).toBe(7)
    expect(parseCertificateTakeoverDays(undefined)).toBe(7)
    expect(parseCertificateTakeoverDays('')).toBe(7)
  })

  it('accepts an explicit bounded window', () => {
    expect(parseCertificateTakeoverDays('1')).toBe(1)
    expect(parseCertificateTakeoverDays('30')).toBe(30)
    expect(parseCertificateTakeoverDays('60')).toBe(60)
  })

  it('rejects values that would serve an imported certificate too close to expiry', () => {
    for (const value of ['0', '61', '-1', '1.5', 'seven']) {
      expect(() => parseCertificateTakeoverDays(value)).toThrow(
        /PLANE_CERT_RENEWAL_TAKEOVER_DAYS must be an integer between 1 and 60/
      )
    }
  })
})
