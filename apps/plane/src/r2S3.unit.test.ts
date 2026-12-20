import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { presignUrl, signRequest } from './s3Client.js'
import type { AppDeps } from './routes.js'
import { parseDeleteObjectsXml } from './r2S3DeleteXml.js'
import {
  canonicalS3Query,
  canonicalS3Uri,
  parseR2S3HeaderAuth,
  parseR2S3QueryAuth,
  registerR2S3,
  S3Error,
  validateR2S3SigV4Timestamp,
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
    validateR2S3SigV4Timestamp(parsed, headers, NOW.getTime())
    verifySigV4({
      parsed,
      method: 'PUT',
      rawPath: url.pathname,
      rawQuery: url.search.slice(1),
      headers,
      url,
      body: Buffer.from('hello'),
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
          secretAccessKey: 'wrong-secret',
        }),
      'SignatureDoesNotMatch',
      403
    )
    expectS3Error(
      () => validateR2S3SigV4Timestamp(parsed, headers, NOW.getTime() + 16 * 60_000),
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
    validateR2S3SigV4Timestamp(parsed, headers, NOW.getTime() + 30_000)
    verifySigV4({
      parsed,
      method: 'GET',
      rawPath: url.pathname,
      rawQuery: url.search.slice(1),
      headers,
      url,
      body: Buffer.alloc(0),
      secretAccessKey: SECRET,
    })
    expectS3Error(
      () => validateR2S3SigV4Timestamp(parsed, headers, NOW.getTime() + 61_000),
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
          secretAccessKey: SECRET,
        }),
      'XAmzContentSHA256Mismatch',
      400
    )
  })
})

describe('S3 authentication before request-body buffering', () => {
  function largeCountedStream(): {
    stream: ReadableStream<Uint8Array>
    pulls: () => number
    reset: () => void
  } {
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        controller.enqueue(new Uint8Array(512 * 1024).fill(120))
        if (pulls >= 8) controller.close()
      },
    })
    return {
      stream,
      pulls: () => pulls,
      reset: () => {
        pulls = 0
      },
    }
  }

  function s3TestApp(): Hono {
    const app = new Hono()
    registerR2S3(app, {
      pool: {
        query: async () => ({ rows: [] }),
      },
    } as unknown as AppDeps)
    return app
  }

  async function sendLargePut(
    path: string,
    headers: Record<string, string> = {}
  ): Promise<{ response: Response; pulls: number }> {
    const body = largeCountedStream()
    const request = new Request(`http://s3.test${path}`, {
      method: 'PUT',
      headers,
      body: body.stream,
      // @ts-expect-error — RequestInit.duplex is required for stream bodies
      duplex: 'half',
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    body.reset()
    const response = await s3TestApp().request(request)
    return { response, pulls: body.pulls() }
  }

  function s3TokenTestApp(token: Record<string, unknown>, queries: string[]): Hono {
    const app = new Hono()
    registerR2S3(app, {
      pool: {
        query: async (text: string) => {
          queries.push(text)
          if (text.includes('from plane_r2_s3_tokens')) return { rows: [token] }
          return { rows: [] }
        },
      },
      secrets: { decrypt: () => SECRET },
    } as unknown as AppDeps)
    return app
  }

  function signedPutHeaders(now: Date): { path: string; headers: Record<string, string> } {
    const signed = signRequest({
      method: 'PUT',
      url: 'http://s3.test/s3/bucket/key',
      region: 'auto',
      accessKey: ACCESS,
      secretKey: SECRET,
      body: 'x',
      now,
    })
    const url = new URL(signed.url)
    return { path: url.pathname, headers: { ...signed.headers, host: url.host } }
  }

  it('rejects a PUT without authorization before draining a large streaming body', async () => {
    const { response, pulls } = await sendLargePut('/s3/bucket/key')
    expect(response.status).toBe(403)
    expect(await response.text()).toContain('<Code>AccessDenied</Code>')
    expect(pulls).toBe(0)
  })

  it('rejects a PUT with an unknown access key before draining a large streaming body', async () => {
    const signed = signedPutHeaders(new Date())
    const { response, pulls } = await sendLargePut(signed.path, signed.headers)
    expect(response.status).toBe(403)
    expect(await response.text()).toContain('<Code>InvalidAccessKeyId</Code>')
    expect(pulls).toBe(0)
  })

  it('rejects a skewed PUT before draining a large streaming body', async () => {
    const signed = signedPutHeaders(new Date(Date.now() - 20 * 60_000))
    const { response, pulls } = await sendLargePut(signed.path, signed.headers)
    expect(response.status).toBe(403)
    expect(await response.text()).toContain('<Code>RequestTimeTooSkewed</Code>')
    expect(pulls).toBe(0)
  })

  it('rejects an expired presigned PUT before draining a large streaming body', async () => {
    const presigned = new URL(
      presignUrl({
        method: 'PUT',
        url: 'http://s3.test/s3/bucket/key',
        region: 'auto',
        accessKey: ACCESS,
        secretKey: SECRET,
        expiresSec: 1,
        now: new Date(Date.now() - 10_000),
      })
    )
    const { response, pulls } = await sendLargePut(presigned.pathname + presigned.search, {
      host: presigned.host,
    })
    expect(response.status).toBe(403)
    expect(await response.text()).toContain('Request has expired')
    expect(pulls).toBe(0)
  })

  it('accepts a valid signed request through the split authentication phases', async () => {
    const token = {
      id: 'token-id',
      team_id: 'team-a',
      label: 'test token',
      access_key_id: ACCESS,
      bucket_id: null,
      bucket_name: null,
      secret_enc: 'sealed-secret',
    }
    const queries: string[] = []
    const app = s3TokenTestApp(token, queries)
    const signed = signRequest({
      method: 'GET',
      url: 'http://s3.test/s3',
      region: 'auto',
      accessKey: ACCESS,
      secretKey: SECRET,
      now: new Date(),
    })
    const response = await app.request(signed.url, { method: 'GET', headers: signed.headers })
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('<ListAllMyBucketsResult')
    expect(queries.some((query) => query.includes('update plane_r2_s3_tokens'))).toBe(true)
  })

  it('does not mark a token as used when signature verification fails', async () => {
    const token = {
      id: 'token-id',
      team_id: 'team-a',
      label: 'test token',
      access_key_id: ACCESS,
      bucket_id: null,
      bucket_name: null,
      secret_enc: 'sealed-secret',
    }
    const queries: string[] = []
    const app = s3TokenTestApp(token, queries)
    const signed = signRequest({
      method: 'GET',
      url: 'http://s3.test/s3',
      region: 'auto',
      accessKey: ACCESS,
      secretKey: 'wrong-secret',
      now: new Date(),
    })
    const response = await app.request(signed.url, { method: 'GET', headers: signed.headers })
    expect(response.status).toBe(403)
    expect(await response.text()).toContain('<Code>SignatureDoesNotMatch</Code>')
    expect(queries.some((query) => query.includes('update plane_r2_s3_tokens'))).toBe(false)
  })
})

describe('DeleteObjects XML parsing', () => {
  it('extracts keys and quiet mode from the Delete body', () => {
    expect(
      parseDeleteObjectsXml(
        `<?xml version="1.0" encoding="UTF-8"?><Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>false</Quiet><Object><Key>one.txt</Key></Object><Object><Key>two&amp;three.txt</Key></Object></Delete>`
      )
    ).toEqual({ keys: ['one.txt', 'two&three.txt'], quiet: false })
    expect(
      parseDeleteObjectsXml(
        `<Delete><Object><Key>one.txt</Key></Object><Quiet> true </Quiet></Delete>`
      )
    ).toEqual({ keys: ['one.txt'], quiet: true })
  })

  it('does not treat a key named with escaped Quiet markup as quiet mode', () => {
    expect(
      parseDeleteObjectsXml(
        `<Delete><Object><Key>&lt;Quiet&gt;true&lt;/Quiet&gt;</Key></Object></Delete>`
      )
    ).toEqual({ keys: ['<Quiet>true</Quiet>'], quiet: false })
  })

  it('does not read Quiet markup embedded in a Key value as quiet mode', () => {
    expect(
      parseDeleteObjectsXml(`<Delete><Object><Key><Quiet>true</Quiet></Key></Object></Delete>`)
    ).toEqual({ keys: ['<Quiet>true</Quiet>'], quiet: false })
  })

  it('rejects Key elements outside the Delete body', () => {
    expectS3Error(
      () =>
        parseDeleteObjectsXml(
          '<Key>outside.txt</Key><Delete><Object><Key>inside.txt</Key></Object></Delete>'
        ),
      'MalformedXML',
      400
    )
    expectS3Error(
      () =>
        parseDeleteObjectsXml(
          '<Delete><Object><Key>inside.txt</Key></Object></Delete><Key>outside.txt</Key>'
        ),
      'MalformedXML',
      400
    )
    expectS3Error(
      () =>
        parseDeleteObjectsXml(
          '<Delete><Object><Key>inside.txt</Key></Object></Delete><Delete><Object><Key>other.txt</Key></Object></Delete>'
        ),
      'MalformedXML',
      400
    )
  })

  it('rejects DOCTYPE and ENTITY declarations', () => {
    expectS3Error(
      () =>
        parseDeleteObjectsXml(
          '<!DOCTYPE Delete [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Delete><Object><Key>&xxe;</Key></Object></Delete>'
        ),
      'MalformedXML',
      400
    )
    expectS3Error(
      () =>
        parseDeleteObjectsXml('<!ENTITY xxe "boom"><Delete><Object><Key>a</Key></Object></Delete>'),
      'MalformedXML',
      400
    )
  })

  it('rejects missing, unclosed or commented-out Delete elements', () => {
    expectS3Error(() => parseDeleteObjectsXml('<Object><Key>a</Key></Object>'), 'MalformedXML', 400)
    expectS3Error(
      () => parseDeleteObjectsXml('<Delete><Object><Key>a</Key></Object>'),
      'MalformedXML',
      400
    )
    expectS3Error(
      () => parseDeleteObjectsXml('<!-- <Delete><Object><Key>a</Key></Object></Delete> -->'),
      'MalformedXML',
      400
    )
  })

  it('rejects unclosed comments and Key elements instead of skipping them', () => {
    for (const xml of [
      '<Delete><Object><Key>a</Key></Object></Delete><!-- tail',
      '<Delete><Object><Key>a</Key><Key>b</Object></Delete>',
    ]) {
      expectS3Error(() => parseDeleteObjectsXml(xml), 'MalformedXML', 400)
    }
  })

  it('handles maximum-size bodies of unclosed markup in linear time', () => {
    const size = 1024 * 1024
    const started = performance.now()
    for (const token of ['<!--', '<Delete>', '<Delete ', '<?xml ', '<?xml a', '<Key>', '<Quiet>']) {
      const filler = token.repeat(Math.floor(size / token.length))
      expectS3Error(() => parseDeleteObjectsXml(filler), 'MalformedXML', 400)
      expectS3Error(() => parseDeleteObjectsXml(`<Delete>${filler}</Delete>`), 'MalformedXML', 400)
    }
    // The quadratic scan needed tens of seconds for a single one of these.
    expect(performance.now() - started).toBeLessThan(5_000)
  })

  it('ignores comments when locating the Delete root and parsing keys', () => {
    expect(
      parseDeleteObjectsXml(
        `<!-- <Delete><Object><Key>fake</Key></Object></Delete> -->` +
          `<Delete><!-- <Quiet>true</Quiet> --><Object><!-- note --><Key>real</Key></Object></Delete>`
      )
    ).toEqual({ keys: ['real'], quiet: false })
  })
})

describe('S3 ListObjectsV2 cell paging bounds', () => {
  const TOKEN = {
    id: 'token-id',
    team_id: 'team-a',
    label: 'test token',
    access_key_id: ACCESS,
    bucket_id: null,
    bucket_name: null,
    secret_enc: 'sealed-secret',
  }
  const BUCKET = {
    bucket_name: 'bucket',
    bucket_id: 'bucket-id',
    team_id: 'team-a',
    cluster_id: 'cell-a',
    created_at: NOW,
  }

  function listTestApp(listResult: (index: number) => unknown): {
    app: Hono
    opCount: () => number
  } {
    let ops = 0
    const query = async (text: string) => {
      if (text.includes('from plane_r2_s3_tokens')) return { rows: [TOKEN], rowCount: 1 }
      if (text.includes('from plane_r2_buckets')) return { rows: [BUCKET], rowCount: 1 }
      if (text.includes("kind='STORAGE_PURGE'")) return { rows: [], rowCount: 0 }
      if (text.includes('from plane_r2_mounts')) return { rows: [], rowCount: 0 }
      if (text.includes('select status,result,error')) {
        return {
          rows: [{ status: 'DONE', result: listResult(ops - 1), error: null, expired: false }],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 0 }
    }
    const app = new Hono()
    registerR2S3(app, {
      pool: {
        query,
        connect: async () => ({
          query: async (text: string) => {
            if (text.includes('insert into plane_cell_ops')) {
              ops++
              return { rows: [], rowCount: 1 }
            }
            return { rows: [], rowCount: text.includes('pg_advisory_xact_lock') ? 1 : 0 }
          },
          release: () => undefined,
        }),
      },
      secrets: { decrypt: () => SECRET },
    } as unknown as AppDeps)
    return { app, opCount: () => ops }
  }

  async function list(app: Hono, path = '/s3/bucket?list-type=2'): Promise<Response> {
    const signed = signRequest({
      method: 'GET',
      url: `http://s3.test${path}`,
      region: 'auto',
      accessKey: ACCESS,
      secretKey: SECRET,
      now: new Date(),
    })
    return app.request(signed.url, {
      method: 'GET',
      headers: { ...signed.headers, host: 's3.test' },
    })
  }

  it('stops after a small budget of consecutive empty continuation pages', async () => {
    const { app, opCount } = listTestApp(() => ({
      objects: [],
      prefixes: [],
      truncated: true,
      cursor: 'next',
    }))
    const response = await list(app)
    expect(response.status).toBe(500)
    const text = await response.text()
    expect(text).toContain('<Code>InternalError</Code>')
    expect(text).toContain('Too many empty pages')
    expect(opCount()).toBe(5)
  })

  it('resets the empty-page counter after a page with entries', async () => {
    const { app, opCount } = listTestApp((index) =>
      index === 4
        ? { objects: [{ key: 'a.txt' }], prefixes: [], truncated: true, cursor: 'after-a' }
        : { objects: [], prefixes: [], truncated: true, cursor: `cursor-${index}` }
    )
    const response = await list(app)
    expect(response.status).toBe(500)
    expect(await response.text()).toContain('Too many empty pages')
    expect(opCount()).toBe(10)
  })

  it('returns a truncated page with a continuation cursor when the time budget runs out', async () => {
    const realNow = Date.now.bind(Date)
    let offset = 0
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    try {
      const { app, opCount } = listTestApp((index) => {
        if (index === 0) {
          offset = 31_000
          return {
            objects: [{ key: 'a.txt' }],
            prefixes: [],
            truncated: true,
            cursor: 'next-cursor',
          }
        }
        return { objects: [{ key: 'b.txt' }], prefixes: [], truncated: false, cursor: null }
      })
      const response = await list(app)
      expect(response.status).toBe(200)
      const text = await response.text()
      expect(text).toContain('<Key>a.txt</Key>')
      expect(text).not.toContain('<Key>b.txt</Key>')
      expect(text).toContain('<IsTruncated>true</IsTruncated>')
      const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(text)?.[1]
      expect(token).toBeTruthy()
      expect(JSON.parse(Buffer.from(token!, 'base64url').toString('utf8'))).toEqual({
        c: 'next-cursor',
      })
      expect(opCount()).toBe(1)
    } finally {
      nowSpy.mockRestore()
    }
  })
})
