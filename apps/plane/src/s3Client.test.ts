import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import {
  createMultipartUpload,
  deleteObject,
  getObjectSha256,
  headObject,
  objectUrl,
  prefixedKey,
  presignUploadPart,
  presignUrl,
  putObject,
  rfc3986,
  S3RequestError,
  signRequest,
  type S3Destination,
  type S3TransportOptions,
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

describe('putObject', () => {
  it('PUTs the complete NDJSON body to the encoded object path with SigV4 headers', async () => {
    let seen:
      | {
          method?: string
          url?: string
          headers: import('node:http').IncomingHttpHeaders
          body: string
        }
      | undefined
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        seen = {
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }
        res.writeHead(200, { etag: '"object-etag"' }).end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const dest: S3Destination = {
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      bucket: 'logs',
      accessKey: 'ak',
      secretKey: 'sk',
      region: 'auto',
      prefix: '',
    }
    try {
      const result = await putObject(
        dest,
        'archive/team/a b.ndjson',
        '{"message":"line"}\n',
        'application/x-ndjson',
        { addressGuard: () => true }
      )
      expect(result.etag).toBe('"object-etag"')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    expect(seen?.method).toBe('PUT')
    expect(seen?.url).toBe('/logs/archive/team/a%20b.ndjson')
    expect(seen?.body).toBe('{"message":"line"}\n')
    expect(seen?.headers['content-type']).toBe('application/x-ndjson')
    expect(seen?.headers['x-amz-content-sha256']).toBe(
      createHash('sha256').update('{"message":"line"}\n').digest('hex')
    )
    expect(String(seen?.headers.authorization)).toMatch(/^AWS4-HMAC-SHA256 Credential=ak\//)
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
        await expect(
          getObjectSha256(dest, 'k', 100, { addressGuard: () => true })
        ).resolves.toEqual({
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
        await expect(getObjectSha256(dest, 'k', 0, { addressGuard: () => true })).resolves.toEqual({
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
        const digest = await getObjectSha256(dest, 'k', 10, { addressGuard: () => true })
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
        const error = await getObjectSha256(dest, 'k', 10, { addressGuard: () => true }).then(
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

describe('pinned S3 transport', () => {
  const destFor = (endpoint: string): S3Destination => ({
    endpoint,
    bucket: 'bk',
    accessKey: 'ak',
    secretKey: 'sk',
    region: 'auto',
    prefix: '',
  })

  async function withCountingServer(
    run: (dest: S3Destination, hits: string[]) => Promise<void>,
    hostFor: (port: number) => string = (port) => `127.0.0.1:${port}`
  ): Promise<void> {
    const hits: string[] = []
    const server: Server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`)
      res.on('error', () => undefined)
      res.writeHead(200, { 'content-length': '0', etag: '"x"' })
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const dest = destFor(`http://${hostFor((server.address() as AddressInfo).port)}`)
    try {
      await run(dest, hits)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  const loopbackDns: S3TransportOptions['dnsLookup'] = async () => [
    { address: '127.0.0.1', family: 4 },
  ]

  it('refuses a loopback IP literal at dial time without resolving or connecting', async () => {
    const error = await getObjectSha256(destFor('http://127.0.0.1:9000'), 'k', 10).then(
      () => {
        throw new Error('expected a rejection')
      },
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(S3RequestError)
    expect((error as Error).message).toMatch(/S3 GET failed:.*not allowed/)
  })

  it('refuses a cloud-metadata literal before any DNS lookup', async () => {
    let resolved = 0
    const error = await deleteObject(destFor('http://169.254.169.254'), 'k', {
      dnsLookup: async () => {
        resolved += 1
        return [{ address: '93.184.216.34', family: 4 }]
      },
    }).then(
      () => {
        throw new Error('expected a rejection')
      },
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(S3RequestError)
    expect((error as Error).message).toMatch(/not allowed/)
    expect(resolved).toBe(0)
  })

  it('refuses a hostname that rebinds to loopback, and never reaches the server', async () => {
    await withCountingServer(
      async (dest, hits) => {
        await expect(deleteObject(dest, 'k', { dnsLookup: loopbackDns })).rejects.toBeInstanceOf(
          S3RequestError
        )
        await expect(headObject(dest, 'k', { dnsLookup: loopbackDns })).rejects.toMatchObject({
          status: 0,
        })
        await expect(
          getObjectSha256(dest, 'k', 10, { dnsLookup: loopbackDns })
        ).rejects.toBeInstanceOf(S3RequestError)
        await expect(
          createMultipartUpload(dest, 'k', { dnsLookup: loopbackDns })
        ).rejects.toBeInstanceOf(S3RequestError)
        expect(hits).toEqual([])
      },
      (port) => `s3.example.test:${port}`
    )
  })

  it('refuses a mixed public/loopback DNS answer instead of racing it', async () => {
    await withCountingServer(
      async (dest, hits) => {
        await expect(
          deleteObject(dest, 'k', {
            dnsLookup: async () => [
              { address: '93.184.216.34', family: 4 },
              { address: '127.0.0.1', family: 4 },
            ],
          })
        ).rejects.toBeInstanceOf(S3RequestError)
        expect(hits).toEqual([])
      },
      (port) => `s3.example.test:${port}`
    )
  })

  it('resolves the destination again for every request', async () => {
    let resolved = 0
    await withCountingServer(
      async (dest, hits) => {
        const transport: S3TransportOptions = {
          addressGuard: () => true,
          dnsLookup: async () => {
            resolved += 1
            return [{ address: '127.0.0.1', family: 4 }]
          },
        }
        await deleteObject(dest, 'k', transport)
        const head = await headObject(dest, 'k', transport)
        expect(head).toEqual({ contentLength: 0, etag: '"x"', encrypted: false })
        expect(resolved).toBe(2)
        expect(hits).toEqual(['DELETE /bk/k', 'HEAD /bk/k'])
      },
      (port) => `s3.example.test:${port}`
    )
  })

  it('allows an internal hostname under the private-network policy', async () => {
    await withCountingServer(
      async (dest, hits) => {
        // The guard stands in for the private-network address that the
        // stub server actually answers on; the point under test is that
        // `*.internal` names are not refused before resolving, matching
        // the creation-time `private-network` check.
        await deleteObject(dest, 'k', {
          addressGuard: () => true,
          dnsLookup: loopbackDns,
        })
        expect(hits).toEqual(['DELETE /bk/k'])
      },
      (port) => `minio.internal:${port}`
    )
  })

  it('fails the request instead of crashing when the resolver throws synchronously', async () => {
    await withCountingServer(
      async (dest, hits) => {
        const error = await deleteObject(dest, 'k', {
          dnsLookup: (() => {
            throw new Error('resolver boom')
          }) as S3TransportOptions['dnsLookup'],
        }).then(
          () => {
            throw new Error('expected a rejection')
          },
          (caught: unknown) => caught
        )
        expect(error).toBeInstanceOf(S3RequestError)
        expect((error as Error).message).toMatch(/resolver boom/)
        expect(hits).toEqual([])
      },
      (port) => `s3.example.test:${port}`
    )
  })

  it('refuses a localhost hostname by name', async () => {
    await expect(
      deleteObject(destFor('http://localhost:9000'), 'k', { dnsLookup: loopbackDns })
    ).rejects.toMatchObject({ status: 0 })
  })
})
