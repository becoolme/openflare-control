import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import {
  getObjectSha256,
  objectUrl,
  prefixedKey,
  presignUploadPart,
  presignUrl,
  rfc3986,
  S3RequestError,
  signRequest,
  type S3Destination,
} from './s3Client.js'

// AWS published SigV4 example credentials (docs: "Authenticating Requests:
// Using Query Parameters" and "Using the Authorization Header").
const AWS = {
  accessKey: 'AKIAIOSFODNN7EXAMPLE',
  secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
  now: new Date('2013-05-24T00:00:00Z'),
}

describe('S3 SigV4', () => {
  it('matches the AWS published query-string presign example', () => {
    const url = presignUrl({
      method: 'GET',
      url: 'https://examplebucket.s3.amazonaws.com/test.txt',
      expiresSec: 86400,
      ...AWS,
    })
    expect(url).toBe(
      'https://examplebucket.s3.amazonaws.com/test.txt' +
        '?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
        '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request' +
        '&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host' +
        '&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'
    )
  })

  it('matches the AWS published header-signed example (GET ?lifecycle)', () => {
    const signed = signRequest({
      method: 'GET',
      url: 'https://examplebucket.s3.amazonaws.com/?lifecycle',
      ...AWS,
    })
    expect(signed.headers['x-amz-content-sha256']).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    )
    expect(signed.headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;x-amz-content-sha256;x-amz-date, ' +
        'Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543'
    )
  })

  it('builds path-style URLs and presigned part uploads', () => {
    const dest = {
      endpoint: 'http://127.0.0.1:9000/',
      bucket: 'bk',
      accessKey: 'a',
      secretKey: 's',
      region: 'auto',
      prefix: '/backups/',
    }
    const key = prefixedKey(dest, 'volumes/t1/vol_1/x y.tar.zst.age')
    expect(key).toBe('backups/volumes/t1/vol_1/x y.tar.zst.age')
    expect(objectUrl(dest, key, { uploads: '' })).toBe(
      'http://127.0.0.1:9000/bk/backups/volumes/t1/vol_1/x%20y.tar.zst.age?uploads'
    )
    const part = new URL(presignUploadPart(dest, key, 'up/1+2', 3, 900, AWS.now))
    expect(part.pathname).toBe('/bk/backups/volumes/t1/vol_1/x%20y.tar.zst.age')
    expect(part.searchParams.get('partNumber')).toBe('3')
    expect(part.searchParams.get('uploadId')).toBe('up/1+2')
    expect(part.searchParams.get('X-Amz-Expires')).toBe('900')
    expect(part.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
    expect(prefixedKey({ ...dest, prefix: '' }, 'a')).toBe('a')
    expect(rfc3986("a!'()*b")).toBe('a%21%27%28%29%2Ab')
  })
})

describe('getObjectSha256', () => {
  const sha256Hex = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

  async function withStubServer(
    handler: (res: import('node:http').ServerResponse) => void,
    run: (dest: S3Destination) => Promise<void>
  ) {
    const server: Server = createServer((_req, res) => {
      res.on('error', () => undefined)
      handler(res)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const dest: S3Destination = {
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      bucket: 'bk',
      accessKey: 'ak',
      secretKey: 'sk',
      region: 'auto',
      prefix: '',
    }
    try {
      await run(dest)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  it('hashes a body arriving in several chunks', async () => {
    await withStubServer(
      (res) => {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.write('part-')
        res.end('one')
      },
      async (dest) => {
        await expect(getObjectSha256(dest, 'k', 100)).resolves.toEqual({
          sha256: sha256Hex('part-one'),
          bytes: 8,
        })
      }
    )
  })

  it('hashes an empty body', async () => {
    await withStubServer(
      (res) => {
        res.writeHead(200, { 'content-length': '0' })
        res.end()
      },
      async (dest) => {
        await expect(getObjectSha256(dest, 'k', 0)).resolves.toEqual({
          sha256: sha256Hex(''),
          bytes: 0,
        })
      }
    )
  })

  it('stops reading once more than maxBytes have arrived', async () => {
    await withStubServer(
      (res) => {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(Buffer.alloc(100, 0x62))
      },
      async (dest) => {
        const digest = await getObjectSha256(dest, 'k', 10)
        expect(digest.bytes).toBeGreaterThan(10)
        expect(digest.sha256).toMatch(/^[0-9a-f]{64}$/)
      }
    )
  })

  it('surfaces a non-2xx GET as an S3RequestError with the HTTP status', async () => {
    await withStubServer(
      (res) => {
        res.writeHead(503)
        res.end('boom')
      },
      async (dest) => {
        const error = await getObjectSha256(dest, 'k', 10).then(
          () => {
            throw new Error('expected a rejection')
          },
          (caught: unknown) => caught
        )
        expect(error).toBeInstanceOf(S3RequestError)
        expect(error).toMatchObject({ status: 503 })
      }
    )
  })
})
