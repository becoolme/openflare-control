import { describe, expect, it } from 'vitest'
import { presignUrl, signRequest } from './s3Client.js'
import {
  canonicalS3Query,
  canonicalS3Uri,
  parseR2S3HeaderAuth,
  parseR2S3QueryAuth,
  S3Error,
  verifySigV4,
} from './r2S3.js'

const SECRET = 'test-secret-access-key-0123456789'
const ACCESS = 'OF0123456789ABCDEF0123'
const NOW = new Date('2026-12-17T10:00:00Z')

function expectS3Error(fn: () => void, code: string, status?: number) {
  try {
    fn()
  } catch (error) {
    // ignore: the caught error is the value under test; asserted below
    expect(error).toBeInstanceOf(S3Error)
    const s3 = error as S3Error
    expect(s3.code).toBe(code)
    if (status !== undefined) expect(s3.status).toBe(status)
    return
  }
  throw new Error(`expected S3Error ${code}`)
}

describe('S3 canonicalization', () => {
  it('encodes each path segment once and preserves slashes', () => {
    expect(canonicalS3Uri('/s3/bucket/a%20b/%C3%A9.txt')).toBe('/s3/bucket/a%20b/%C3%A9.txt')
    expect(canonicalS3Uri('/bucket/a b/é.txt')).toBe('/bucket/a%20b/%C3%A9.txt')
    expect(canonicalS3Uri('/bucket/a+b')).toBe('/bucket/a%2Bb')
  })

  it('normalizes and sorts query pairs', () => {
    expect(canonicalS3Query('b=2&a=hello%20world&a%2B=1')).toBe('a=hello%20world&a%2B=1&b=2')
    expect(canonicalS3Query('X-Amz-Signature=deadbeef&X-Amz-Date=20261217T100000Z', true)).toBe(
      'X-Amz-Date=20261217T100000Z'
    )
  })
})

describe('S3 SigV4 verification', () => {
  it('accepts a header-signed request and rejects a wrong secret or skew', () => {
    const signed = signRequest({
      method: 'PUT',
      url: 'http://s3.test:8787/s3/bucket/a%20b.txt',
      region: 'auto',
      accessKey: ACCESS,
      secretKey: SECRET,
      body: 'hello',
      now: NOW,
    })
    const url = new URL(signed.url)
    const parsed = parseR2S3HeaderAuth(signed.headers.authorization!)
    const headers = new Headers({ ...signed.headers, host: url.host })
    verifySigV4({
      parsed,
      method: 'PUT',
      rawPath: url.pathname,
      rawQuery: url.search.slice(1),
      headers,
      url,
      body: Buffer.from('hello'),
      nowMs: NOW.getTime(),
      secretAccessKey: SECRET,
    })
    expectS3Error(
      () =>
        verifySigV4({
          parsed,
          method: 'PUT',
          rawPath: url.pathname,
          rawQuery: url.search.slice(1),
          headers,
          url,
          body: Buffer.from('hello'),
          nowMs: NOW.getTime(),
          secretAccessKey: 'wrong-secret',
        }),
      'SignatureDoesNotMatch',
      403
    )
    expectS3Error(
      () =>
        verifySigV4({
          parsed,
          method: 'PUT',
          rawPath: url.pathname,
          rawQuery: url.search.slice(1),
          headers,
          url,
          body: Buffer.from('hello'),
          nowMs: NOW.getTime() + 16 * 60_000,
          secretAccessKey: SECRET,
        }),
      'RequestTimeTooSkewed',
      403
    )
  })

  it('accepts a presigned GET and rejects expired and wrong-secret URLs', () => {
    const presigned = presignUrl({
      method: 'GET',
      url: 'http://s3.test:8787/s3/bucket/key.txt',
      region: 'auto',
      accessKey: ACCESS,
      secretKey: SECRET,
      expiresSec: 60,
      now: NOW,
    })
    const url = new URL(presigned)
    const parsed = parseR2S3QueryAuth(url.searchParams)!
    const headers = new Headers({ host: url.host })
    verifySigV4({
      parsed,
      method: 'GET',
      rawPath: url.pathname,
      rawQuery: url.search.slice(1),
      headers,
      url,
      body: Buffer.alloc(0),
      nowMs: NOW.getTime() + 30_000,
      secretAccessKey: SECRET,
    })
    expectS3Error(
      () =>
        verifySigV4({
          parsed,
          method: 'GET',
          rawPath: url.pathname,
          rawQuery: url.search.slice(1),
          headers,
          url,
          body: Buffer.alloc(0),
          nowMs: NOW.getTime() + 61_000,
          secretAccessKey: SECRET,
        }),
      'AccessDenied',
      403
    )
    expectS3Error(
      () =>
        verifySigV4({
          parsed,
          method: 'GET',
          rawPath: url.pathname,
          rawQuery: url.search.slice(1),
          headers,
          url,
          body: Buffer.alloc(0),
          nowMs: NOW.getTime() + 30_000,
          secretAccessKey: 'wrong-secret',
        }),
      'SignatureDoesNotMatch',
      403
    )
  })

  it('rejects a body that does not match x-amz-content-sha256', () => {
    const signed = signRequest({
      method: 'PUT',
      url: 'http://s3.test:8787/bucket/key',
      region: 'auto',
      accessKey: ACCESS,
      secretKey: SECRET,
      body: 'hello',
      now: NOW,
    })
    const url = new URL(signed.url)
    const parsed = parseR2S3HeaderAuth(signed.headers.authorization!)
    const headers = new Headers({ ...signed.headers, host: url.host })
    expectS3Error(
      () =>
        verifySigV4({
          parsed,
          method: 'PUT',
          rawPath: url.pathname,
          rawQuery: '',
          headers,
          url,
          body: Buffer.from('tampered'),
          nowMs: NOW.getTime(),
          secretAccessKey: SECRET,
        }),
      'XAmzContentSHA256Mismatch',
      400
    )
  })
})
