import { describe, expect, it } from 'vitest'
import {
  REQUEST_BODY_HARD_MAX_BYTES,
  isSensitiveKey,
  remaskRequestBody,
  sanitizeRequestBody,
} from './requestBody.js'

describe('request body sensitive-key matching', () => {
  it('matches credential key segments without treating every compound key as sensitive', () => {
    expect(isSensitiveKey(1)).toBe(false)
    expect(isSensitiveKey('')).toBe(false)
    expect(isSensitiveKey('---')).toBe(false)
    expect(isSensitiveKey('password')).toBe(true)
    expect(isSensitiveKey('clientSecret')).toBe(true)
    expect(isSensitiveKey('csrf-token')).toBe(true)
    expect(isSensitiveKey('api_key')).toBe(true)
    expect(isSensitiveKey('accessKey')).toBe(true)
    expect(isSensitiveKey('access_key')).toBe(true)
    expect(isSensitiveKey('access')).toBe(false)
    expect(isSensitiveKey('ordinaryKey')).toBe(false)
    expect(isSensitiveKey('ordinary')).toBe(false)
  })
})

describe('request body remasking', () => {
  it('masks json-shaped key values after the structural parse fails', () => {
    const out = remaskRequestBody(
      '{"password":"hunter2","token":{"nested":"secret"},"session":["abc","def"],"note":1} trailing',
      'application/json'
    )
    expect(out.body).toBe(
      '{"password":"[REDACTED]","token":[REDACTED],"session":[REDACTED],"note":1} trailing'
    )
    expect(out.masked.key).toBe(3)
  })

  it('follows quoted escapes and unterminated json-shaped values without throwing', () => {
    const closed = remaskRequestBody(
      '{"password":"hunter \\"two\\" secret"} trailing',
      'application/json'
    )
    expect(closed.body).toBe('{"password":"[REDACTED]"} trailing')
    expect(closed.masked.key).toBe(1)

    const open = remaskRequestBody('{"password":"hunter2', 'application/json')
    expect(open.body).toBe('{"password":"[REDACTED]"')
    expect(open.masked.key).toBe(1)
    expect(() => remaskRequestBody('"unterminated-key', 'application/json')).not.toThrow()
    expect(remaskRequestBody('"password" "hunter2"', 'application/json').body).toBe(
      '"password" "hunter2"'
    )
  })

  it('leaves already-masked json-shaped values alone and skips empty values', () => {
    const out = remaskRequestBody(
      '{"password":"[REDACTED]","token":{},"apiKey":,"note":"visible"} trailing',
      'application/json'
    )
    expect(out.body).toContain('"password":"[REDACTED]"')
    expect(out.body).toContain('"note":"visible"')
    // The already-masked password is not counted again; the object value is.
    expect(out.masked.key).toBe(1)
  })

  it('masks free-form key pairs with quoted, grouped and bare values', () => {
    const out = remaskRequestBody(
      [
        'password="hunter2"',
        "token='abc123'",
        'session={"nested":"secret"}',
        'apiKey=["a","b"]',
        'secret=bare-value&next=visible',
        'auth: colon-value,next=visible',
      ].join(' '),
      'text/plain'
    )
    expect(out.body).toContain('password="[REDACTED]"')
    expect(out.body).toContain("token='[REDACTED]'")
    expect(out.body).toContain('session=[REDACTED]')
    expect(out.body).toContain('apiKey=[REDACTED]')
    expect(out.body).toContain('secret=[REDACTED]&next=visible')
    expect(out.body).toContain('auth: [REDACTED],next=visible')
    expect(out.body).not.toContain('hunter2')
    expect(out.body).not.toContain('abc123')
    expect(out.masked.key).toBe(6)
  })

  it('does not recount already-masked or empty free-form values', () => {
    const out = remaskRequestBody(
      'password=[REDACTED] token="[REDACTED:jwt]" ordinary=abc123',
      'text/plain'
    )
    expect(out.body).toContain('password=[REDACTED]')
    expect(out.body).toContain('token="[REDACTED:jwt]"')
    expect(out.body).toContain('ordinary=abc123')
    expect(out.masked.key).toBeUndefined()
    expect(remaskRequestBody('secret=', 'text/plain').masked.key).toBeUndefined()
  })

  it('masks unterminated PEM blocks and partial JWTs at end of input', () => {
    const pem = remaskRequestBody('before -----BEGIN RSA PRIVATE KEY-----\nabc123\n', 'text/plain')
    expect(pem.body).toBe('before [REDACTED:pem]')
    expect(pem.masked.pem).toBe(1)

    const jwt = remaskRequestBody('prefix eyJabc.def', 'text/plain')
    expect(jwt.body).toBe('prefix [REDACTED:jwt]')
    expect(jwt.masked.jwt).toBe(1)
  })

  it('masks phone numbers while preserving only the final two digits', () => {
    const out = remaskRequestBody(
      'call +1 (415) 555-2671 or (415) 555-2671 or 415-555-2671',
      'text/plain'
    )
    expect(out.body).toBe('call +* (***) ***-**71 or (***) ***-**71 or ***-***-**71')
    expect(out.masked.phone).toBe(3)
  })

  it('applies the high-entropy token exclusions before redacting', () => {
    const high = remaskRequestBody('token A1x9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk8L', 'text/plain')
    expect(high.body).toBe('token [REDACTED:high_entropy]')
    expect(high.masked.high_entropy).toBe(1)

    for (const token of [
      '123e4567-e89b-42d3-a456-426614174000',
      '12345678901234567890123456789012',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'aaaaaa1aaaaaa2aaaaaa3aaaaaa4aaaaaa5',
      'abcdabcdabcdabcdabcdabcdabcdabcd',
    ]) {
      const out = remaskRequestBody(`token ${token}`, 'text/plain')
      expect(out.body, token).toBe(`token ${token}`)
      expect(out.masked.high_entropy).toBeUndefined()
    }

    const hex = remaskRequestBody(`token ${'0123456789abcdef'.repeat(3)}`, 'text/plain')
    expect(hex.body).toBe('token [REDACTED:high_entropy]')
  })

  it('recursively masks structured json and accepts a leading BOM', () => {
    const out = remaskRequestBody(
      '\ufeff' +
        JSON.stringify({
          password: 'hunter2',
          nested: { token: 'abc123' },
          arr: ['Bearer abc123', 1, null],
          note: 'visible',
        }),
      'application/problem+json'
    )
    expect(JSON.parse(out.body)).toEqual({
      password: '[REDACTED]',
      nested: { token: '[REDACTED]' },
      arr: ['[REDACTED:bearer]', 1, null],
      note: 'visible',
    })
    expect(out.masked).toEqual({ key: 2, bearer: 1 })
  })

  it('masks non-sensitive form values by pattern but does not recount redacted sensitive values', () => {
    const out = remaskRequestBody(
      'password=hunter2&token=[REDACTED]&note=Bearer%20abc123',
      'application/x-www-form-urlencoded'
    )
    expect(out.body).toContain('password=[REDACTED]')
    expect(out.body).toContain('token=[REDACTED]')
    expect(out.body).toContain('note=%5BREDACTED%3Abearer%5D')
    expect(out.masked).toEqual({ key: 1, bearer: 1 })
  })
})

describe('request body shape validation', () => {
  const captured = {
    contentType: 'application/json',
    size: 2,
    truncated: false,
    captured: true,
    masked: {},
    body: '{}',
  }

  it('rejects unknown shapes and invalid scalar fields', () => {
    expect(sanitizeRequestBody(null, 'allow')).toBeUndefined()
    expect(sanitizeRequestBody([], 'allow')).toBeUndefined()
    expect(sanitizeRequestBody({ ...captured, extra: true }, 'allow')).toBeUndefined()
    expect(sanitizeRequestBody({ ...captured, contentType: 3 }, 'allow')).toBeUndefined()
    expect(
      sanitizeRequestBody({ ...captured, contentType: 'x'.repeat(129) }, 'allow')
    ).toBeUndefined()
    expect(sanitizeRequestBody({ ...captured, size: '2' }, 'allow')).toBeUndefined()
    expect(sanitizeRequestBody({ ...captured, size: 1.5 }, 'allow')).toBeUndefined()
    expect(sanitizeRequestBody({ ...captured, size: -1 }, 'allow')).toBeUndefined()
    expect(sanitizeRequestBody({ ...captured, truncated: 'no' }, 'allow')).toBeUndefined()
    expect(sanitizeRequestBody({ ...captured, captured: undefined }, 'allow')).toBeUndefined()
  })

  it('rejects inconsistent uncaptured and captured records', () => {
    const uncaptured = { contentType: null, size: null, captured: false, reason: 'read_error' }
    expect(sanitizeRequestBody({ ...uncaptured, body: 'x' }, 'allow')).toBeUndefined()
    expect(sanitizeRequestBody({ ...uncaptured, masked: {} }, 'allow')).toBeUndefined()
    expect(sanitizeRequestBody({ ...uncaptured, reason: 'unknown' }, 'allow')).toBeUndefined()
    expect(sanitizeRequestBody({ ...captured, reason: 'read_error' }, 'allow')).toBeUndefined()
    expect(sanitizeRequestBody({ ...captured, body: 1 }, 'allow')).toBeUndefined()
  })

  it('validates runtime masked-count metadata before trusting it', () => {
    for (const masked of [
      'bad',
      { unknown: 1 },
      { key: '1' },
      { key: 1.5 },
      { key: -1 },
      { key: 100_001 },
    ]) {
      expect(sanitizeRequestBody({ ...captured, masked }, 'allow')).toBeUndefined()
    }
    const accepted = sanitizeRequestBody({ ...captured, masked: { key: 0, jwt: 2 } }, 'allow')
    expect(accepted?.masked).toEqual({ jwt: 2 })
  })

  it('drops captured bodies when the mode is off', () => {
    expect(sanitizeRequestBody(captured, 'off')).toEqual({
      contentType: 'application/json',
      size: 2,
      truncated: false,
      captured: false,
      reason: 'disabled',
    })
  })

  it('truncates bodies that expand during form remasking and replaces NUL bytes', () => {
    const body = Array.from({ length: 600 }, () => 'note=Bearer%20abc123').join('&')
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThan(REQUEST_BODY_HARD_MAX_BYTES)
    const out = sanitizeRequestBody(
      { ...captured, contentType: 'application/x-www-form-urlencoded', size: body.length, body },
      'allow'
    )
    expect(out?.captured).toBe(true)
    expect(out?.truncated).toBe(true)
    expect(Buffer.byteLength(out?.body ?? '', 'utf8')).toBeLessThanOrEqual(
      REQUEST_BODY_HARD_MAX_BYTES
    )

    const nul = sanitizeRequestBody(
      { ...captured, contentType: 'text/plain', size: 5, body: 'a\0b' },
      'allow'
    )
    expect(nul?.body).toBe('a�b')
  })

  it('fails closed when recursive masking exceeds its depth bound', () => {
    let value: unknown = 'leaf'
    for (let index = 0; index < 70; index++) value = [value]
    const out = sanitizeRequestBody(
      { ...captured, contentType: 'application/json', body: JSON.stringify(value) },
      'allow'
    )
    expect(out).toMatchObject({ captured: false, reason: 'mask_error', truncated: false })
  })
})
