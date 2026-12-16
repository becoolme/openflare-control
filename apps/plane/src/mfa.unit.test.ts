import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  TOTP_PERIOD_SECONDS,
  base32Decode,
  base32Encode,
  generateTotpSecret,
  hotp,
  otpauthUri,
  totpAt,
  totpStep,
  verifyTotp,
} from './mfa/totp.js'
import {
  RECOVERY_CODE_COUNT,
  generateRecoveryCodes,
  normalizeRecoveryCode,
  recoveryCodeMessage,
} from './mfa/recoveryCodes.js'
import { PENDING_SESSION_ROUTES } from './admin/authSessions.js'
import { memberAuthRoute } from './admin/members.js'
import {
  CHALLENGE_TTL_SECONDS,
  claimedChallenge,
  registrationOptions,
  relyingParty,
  userHandle,
} from './mfa/passkeys.js'

// RFC 6238 Appendix B / RFC 4226 Appendix D: the SHA-1 seed is the ASCII
// string "12345678901234567890".
const RFC_KEY = Buffer.from('12345678901234567890', 'ascii')
const RFC_SECRET = base32Encode(RFC_KEY)

describe('base32', () => {
  it('encodes the RFC seed and round-trips random secrets', () => {
    expect(RFC_SECRET).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
    expect(base32Decode(RFC_SECRET).equals(RFC_KEY)).toBe(true)
    expect(base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq').equals(RFC_KEY)).toBe(true)
    for (let i = 0; i < 20; i++) {
      const secret = generateTotpSecret()
      expect(secret).toMatch(/^[A-Z2-7]{32}$/)
      expect(base32Encode(base32Decode(secret))).toBe(secret)
    }
    expect(() => base32Decode('not-base32!')).toThrow()
  })
})

describe('HOTP / TOTP (RFC 4226, RFC 6238)', () => {
  it('matches the RFC 4226 Appendix D HOTP values', () => {
    const expected = [
      '755224',
      '287082',
      '359152',
      '969429',
      '338314',
      '254676',
      '287922',
      '162583',
      '399871',
      '520489',
    ]
    expected.forEach((code, counter) => expect(hotp(RFC_KEY, counter)).toBe(code))
  })

  it('matches the RFC 6238 Appendix B SHA-1 vectors', () => {
    const vectors: Array<[seconds: number, step: number, code: string]> = [
      [59, 0x1, '94287082'],
      [1111111109, 0x23523ec, '07081804'],
      [1111111111, 0x23523ed, '14050471'],
      [1234567890, 0x273ef07, '89005924'],
      [2000000000, 0x3f940aa, '69279037'],
      [20000000000, 0x27bc86aa, '65353130'],
    ]
    for (const [seconds, step, code] of vectors) {
      expect(totpStep(seconds * 1000)).toBe(step)
      expect(hotp(RFC_KEY, step, 8)).toBe(code)
      // The 6-digit code this plane uses is the same value truncated.
      expect(totpAt(RFC_KEY, seconds * 1000)).toBe(code.slice(2))
    }
  })

  it('accepts one step of drift either way and nothing further', () => {
    const now = 1_700_000_000_000
    const step = totpStep(now)
    const at = (offset: number) => hotp(RFC_KEY, step + offset)
    expect(verifyTotp(RFC_SECRET, at(0), { nowMs: now })).toBe(step)
    expect(verifyTotp(RFC_SECRET, at(-1), { nowMs: now })).toBe(step - 1)
    expect(verifyTotp(RFC_SECRET, at(1), { nowMs: now })).toBe(step + 1)
    expect(verifyTotp(RFC_SECRET, at(-2), { nowMs: now })).toBeNull()
    expect(verifyTotp(RFC_SECRET, at(2), { nowMs: now })).toBeNull()
    // A code is valid for its whole period, then for one more.
    const end = (step + 1) * TOTP_PERIOD_SECONDS * 1000 - 1
    expect(verifyTotp(RFC_SECRET, at(0), { nowMs: end })).toBe(step)
    expect(verifyTotp(RFC_SECRET, at(0), { nowMs: end + 30_000 })).toBe(step)
    expect(verifyTotp(RFC_SECRET, at(0), { nowMs: end + 30_001 })).toBeNull()
  })

  it('refuses a replayed code and older codes from the window', () => {
    const now = 1_700_000_000_000
    const step = totpStep(now)
    const code = hotp(RFC_KEY, step)
    expect(verifyTotp(RFC_SECRET, code, { nowMs: now, lastStep: step - 1 })).toBe(step)
    expect(verifyTotp(RFC_SECRET, code, { nowMs: now, lastStep: step })).toBeNull()
    expect(
      verifyTotp(RFC_SECRET, hotp(RFC_KEY, step - 1), { nowMs: now, lastStep: step })
    ).toBeNull()
    expect(verifyTotp(RFC_SECRET, hotp(RFC_KEY, step + 1), { nowMs: now, lastStep: step })).toBe(
      step + 1
    )
  })

  it('rejects malformed codes', () => {
    const now = 1_700_000_000_000
    const code = hotp(RFC_KEY, totpStep(now))
    expect(verifyTotp(RFC_SECRET, ` ${code.slice(0, 3)} ${code.slice(3)} `, { nowMs: now })).toBe(
      totpStep(now)
    )
    for (const bad of ['', '12345', '1234567', 'abcdef', `${code}0`, code.slice(1)])
      expect(verifyTotp(RFC_SECRET, bad, { nowMs: now }), bad).toBeNull()
  })

  it('builds an otpauth URI authenticator apps understand', () => {
    const uri = new URL(otpauthUri({ issuer: 'OpenFlare', account: 'admin', secret: RFC_SECRET }))
    expect(uri.protocol).toBe('otpauth:')
    expect(uri.host).toBe('totp')
    expect(decodeURIComponent(uri.pathname)).toBe('/OpenFlare:admin')
    expect(Object.fromEntries(uri.searchParams)).toEqual({
      secret: RFC_SECRET,
      issuer: 'OpenFlare',
      algorithm: 'SHA1',
      digits: '6',
      period: '30',
    })
  })
})

describe('recovery codes', () => {
  it('issues ten distinct 50-bit codes', () => {
    const codes = generateRecoveryCodes()
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT)
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT)
    for (const code of codes) {
      // 10 characters from a 32-letter alphabet: 50 bits.
      expect(code).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/)
      expect(normalizeRecoveryCode(code)).toBe(code.replace('-', ''))
    }
  })

  it('normalizes what people type and refuses anything else', () => {
    expect(normalizeRecoveryCode(' ABCDE-FGH23 ')).toBe('abcdefgh23')
    expect(normalizeRecoveryCode('abcde fgh23')).toBe('abcdefgh23')
    for (const bad of ['', 'abcde-fgh2', 'abcde-fgh234', 'abcde-fgh21', '123456'])
      expect(normalizeRecoveryCode(bad), bad).toBeNull()
  })

  it('binds the hashed message to the principal', () => {
    expect(recoveryCodeMessage('member', 'a', 'x')).not.toBe(recoveryCodeMessage('admin', 'a', 'x'))
    expect(recoveryCodeMessage('member', 'a', 'bx')).not.toBe(
      recoveryCodeMessage('member', 'ab', 'x')
    )
  })
})

describe('second-factor routes', () => {
  it('lets a pending session reach only verify, sign-out and session introspection', () => {
    expect(PENDING_SESSION_ROUTES.map(([m, p]) => `${m} ${p}`).sort()).toEqual([
      'GET /api/v1/auth/session',
      'POST /api/v1/auth/sign-out',
      'POST /api/v1/auth/verify',
      'POST /api/v1/auth/verify/options',
    ])
  })

  it('lets a member manage only its own factors', () => {
    expect(memberAuthRoute('POST', '/api/v1/auth/verify')).toBe(true)
    expect(memberAuthRoute('GET', '/api/v1/auth/mfa')).toBe(true)
    expect(memberAuthRoute('POST', '/api/v1/auth/mfa/totp')).toBe(true)
    expect(memberAuthRoute('POST', '/api/v1/auth/mfa/totp/confirm')).toBe(true)
    expect(memberAuthRoute('DELETE', '/api/v1/auth/mfa/totp')).toBe(true)
    expect(memberAuthRoute('POST', '/api/v1/auth/mfa/recovery-codes')).toBe(true)
    expect(memberAuthRoute('POST', '/api/v1/auth/verify/options')).toBe(true)
    expect(memberAuthRoute('POST', '/api/v1/auth/mfa/passkeys/options')).toBe(true)
    expect(memberAuthRoute('POST', '/api/v1/auth/mfa/passkeys')).toBe(true)
    expect(memberAuthRoute('PATCH', '/api/v1/auth/mfa/passkeys/0123456789abcdef')).toBe(true)
    expect(memberAuthRoute('DELETE', '/api/v1/auth/mfa/passkeys/0123456789abcdef')).toBe(true)
    expect(memberAuthRoute('GET', '/api/v1/auth/mfa/passkeys')).toBe(false)
    expect(memberAuthRoute('DELETE', '/api/v1/auth/mfa/passkeys/../../members')).toBe(false)
    expect(memberAuthRoute('DELETE', '/api/v1/auth/mfa')).toBe(false)
    expect(memberAuthRoute('GET', '/api/v1/auth/mfa/recovery-codes')).toBe(false)
    expect(memberAuthRoute('DELETE', '/api/v1/members/someone/mfa')).toBe(false)
  })
})

describe('passkey relying party (CONSOLE_PUBLIC_ORIGIN)', () => {
  it('accepts an https origin or http://localhost, and derives the RP ID from the host', () => {
    expect(relyingParty('https://console.example.com')).toEqual({
      available: true,
      origin: 'https://console.example.com',
      rpId: 'console.example.com',
    })
    expect(relyingParty(' https://console.example.com:8443/ ')).toEqual({
      available: true,
      origin: 'https://console.example.com:8443',
      rpId: 'console.example.com',
    })
    expect(relyingParty('http://localhost:5173')).toMatchObject({ rpId: 'localhost' })
    expect(relyingParty('http://console.localhost')).toMatchObject({ rpId: 'console.localhost' })
  })

  it('fails closed when unset or unusable', () => {
    expect(relyingParty(undefined)).toMatchObject({ available: false, reason: 'not_configured' })
    expect(relyingParty('  ')).toMatchObject({ available: false, reason: 'not_configured' })
    for (const value of [
      'console.example.com',
      'http://console.example.com',
      'https://console.example.com/console',
      'https://console.example.com/?x=1',
      'https://console.example.com/#x',
      'https://user:pass@console.example.com',
      'https://203.0.113.7',
      'https://[2001:db8::1]',
      'https://intranet',
      'HTTPS://Console.Example.com',
      'ftp://console.example.com',
    ])
      expect(relyingParty(value), value).toMatchObject({
        available: false,
        reason: 'invalid_origin',
      })
  })
})

describe('passkey ceremony policy', () => {
  it('asks for user verification, a resident key if possible, and no attestation', async () => {
    const options = await registrationOptions({
      rp: { rpId: 'console.example.com' },
      userId: new Uint8Array(32),
      userName: 'someone',
      userDisplayName: 'someone',
      exclude: [],
    })
    expect(options.attestation).toBe('none')
    expect(options.authenticatorSelection).toEqual({
      residentKey: 'preferred',
      requireResidentKey: false,
      userVerification: 'required',
    })
    expect(options.pubKeyCredParams.map((p) => p.alg)).toEqual([-8, -7, -257])
    expect(options.timeout).toBe(CHALLENGE_TTL_SECONDS * 1000)
    expect(CHALLENGE_TTL_SECONDS).toBe(300)
  })

  it('derives an opaque, stable user handle per principal', () => {
    const hmac = (domain: string, message: string) =>
      createHmac('sha256', 'k').update(`${domain}:${message}`).digest('hex')
    const a = userHandle(hmac, 'member', 'alice')
    expect(a).toHaveLength(32)
    expect(Buffer.from(userHandle(hmac, 'member', 'alice')).equals(Buffer.from(a))).toBe(true)
    expect(Buffer.from(userHandle(hmac, 'admin', 'alice')).equals(Buffer.from(a))).toBe(false)
    expect(Buffer.from(a).toString()).not.toContain('alice')
  })

  it('reads the claimed challenge defensively', () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
    expect(claimedChallenge({ response: { clientDataJSON: encode({ challenge: 'abc' }) } })).toBe(
      'abc'
    )
    expect(claimedChallenge({ response: { clientDataJSON: 'not json' } })).toBeNull()
    expect(claimedChallenge({ response: { clientDataJSON: encode({ challenge: 7 }) } })).toBeNull()
    expect(claimedChallenge({ response: { clientDataJSON: 'a'.repeat(9000) } })).toBeNull()
    expect(claimedChallenge({})).toBeNull()
  })
})
