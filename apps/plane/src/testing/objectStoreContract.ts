/**
 * Shared behaviour contract for the bundle and asset store backends
 * (#2540). The unit suite runs it against the directory stores and the S3
 * stores over an in-process fake S3 server; the gated e2e suite runs the
 * same assertions against a real S3-compatible server.
 */
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { expect, it } from 'vitest'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import type { AssetStore } from '../assetStore.js'

const sha = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')
const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
const unique = (): string => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** Register the bundle store contract. `make()` returns two handles on the
 * same backing storage (two "replicas"); single-replica backends may
 * return the same instance twice. */
export function bundleStoreContract(
  make: () => Promise<{ writer: BundleStore; reader: BundleStore }>
): void {
  it('stores by the key digest and streams the same bytes back', async () => {
    const { writer } = await make()
    // The key digest is the bundle digest, deliberately not sha256(body).
    const digest = sha(`bundle-${unique()}`)
    const body = encode(`stored-document-${unique()}`)
    await expect(writer.put(bundleKeyFor(digest), body)).resolves.toEqual({
      key: bundleKeyFor(digest),
      sha256: digest,
    })
    const object = await writer.get(bundleKeyFor(digest))
    expect(object).not.toBeNull()
    expect(object!.bytes).toBe(body.byteLength)
    expect(await readAll(object!.stream)).toEqual(body)
    expect(await writer.has!(bundleKeyFor(digest))).toBe(true)
  })

  it('serves a bundle written through another replica', async () => {
    const { writer, reader } = await make()
    const digest = sha(`replica-${unique()}`)
    const body = encode(`replica-bytes-${unique()}`)
    await writer.put(bundleKeyFor(digest), body)
    const object = await reader.get(bundleKeyFor(digest))
    expect(object).not.toBeNull()
    expect(await readAll(object!.stream)).toEqual(body)
    expect(await reader.has!(bundleKeyFor(digest))).toBe(true)
  })

  it('rewrites an existing key idempotently', async () => {
    const { writer, reader } = await make()
    const digest = sha(`idempotent-${unique()}`)
    const body = encode(`same-${unique()}`)
    await writer.put(bundleKeyFor(digest), body)
    await reader.put(bundleKeyFor(digest), body)
    expect(await readAll((await writer.get(bundleKeyFor(digest)))!.stream)).toEqual(body)
  })

  it('reports absent and malformed keys as missing', async () => {
    const { writer } = await make()
    const missing = sha(`missing-${unique()}`)
    expect(await writer.get(bundleKeyFor(missing))).toBeNull()
    expect(await writer.has!(bundleKeyFor(missing))).toBe(false)
    expect(await writer.get('workers/v1/bundles/not-a-digest')).toBeNull()
    expect(await writer.has!('workers/v1/bundles/not-a-digest')).toBe(false)
    await expect(writer.put('workers/v1/bundles/not-a-digest', encode('x'))).rejects.toThrow(
      /64-hex digest/
    )
  })

  it('deletes across replicas and treats an absent key as already deleted', async () => {
    const { writer, reader } = await make()
    const digest = sha(`delete-${unique()}`)
    await writer.put(bundleKeyFor(digest), encode('to-delete'))
    await reader.delete!(bundleKeyFor(digest))
    expect(await writer.get(bundleKeyFor(digest))).toBeNull()
    expect(await writer.has!(bundleKeyFor(digest))).toBe(false)
    await expect(writer.delete!(bundleKeyFor(digest))).resolves.toBeUndefined()
  })

  it('refuses a delete whose signal is already aborted', async () => {
    const { writer } = await make()
    const digest = sha(`abort-${unique()}`)
    await writer.put(bundleKeyFor(digest), encode('kept'))
    const controller = new AbortController()
    controller.abort()
    await expect(
      writer.delete!(bundleKeyFor(digest), { signal: controller.signal })
    ).rejects.toThrow()
    expect(await writer.has!(bundleKeyFor(digest))).toBe(true)
  })
}

/** Register the asset store contract; same two-replica convention. */
export function assetStoreContract(
  make: () => Promise<{ writer: AssetStore; reader: AssetStore }>
): void {
  it('round-trips content-addressed manifests and objects across replicas', async () => {
    const { writer, reader } = await make()
    const team = `team/${unique()} é`
    const object = encode(`object-${unique()}`)
    const objectDigest = sha(object)
    await writer.putObject(team, objectDigest, object)
    expect(await reader.hasObject(team, objectDigest)).toBe(true)
    expect(await reader.statObject(team, objectDigest)).toBe(object.byteLength)
    expect(await reader.getObject(team, objectDigest)).toEqual(object)

    const manifest = encode(`{"schemaVersion":1,"files":[],"n":"${unique()}"}`)
    const manifestDigest = sha(manifest)
    await writer.putManifest(team, manifestDigest, manifest)
    expect(await reader.hasManifest(team, manifestDigest)).toBe(true)
    expect(await reader.getManifest(team, manifestDigest)).toEqual(manifest)

    const missing = sha(`missing-${unique()}`)
    const sizes = await reader.statObjects(team, [objectDigest, missing, objectDigest])
    expect(sizes.get(objectDigest)).toBe(object.byteLength)
    expect(sizes.get(missing)).toBeNull()
    expect(sizes.size).toBe(2)
    expect(await reader.getObject(team, missing)).toBeNull()
    expect(await reader.getManifest(team, missing)).toBeNull()
    expect(await reader.statObject(team, missing)).toBeNull()
    expect(await reader.hasObject(team, missing)).toBe(false)
    expect(await reader.hasManifest(team, missing)).toBe(false)

    await reader.deleteManifest(team, manifestDigest)
    await reader.deleteObject(team, objectDigest)
    expect(await writer.hasManifest(team, manifestDigest)).toBe(false)
    expect(await writer.hasObject(team, objectDigest)).toBe(false)
    // Deleting again is a no-op, not an error.
    await expect(writer.deleteObject(team, objectDigest)).resolves.toBeUndefined()
  })

  it('refuses bytes that do not match their digest', async () => {
    const { writer } = await make()
    const digest = sha('expected')
    await expect(writer.putObject('t', digest, encode('other'))).rejects.toThrow(/mismatch/)
    await expect(writer.putManifest('t', digest, encode('other'))).rejects.toThrow(/mismatch/)
    await expect(writer.putObject('t', 'not-a-digest', encode('x'))).rejects.toThrow(/digest/)
  })

  it('lists files with their owning team for the orphan sweep and deletes by file key', async () => {
    const { writer, reader } = await make()
    const team = `list/${unique()}`
    const object = encode(`listed-${unique()}`)
    const digest = sha(object)
    const manifest = encode(`{"listed":"${unique()}"}`)
    const manifestDigest = sha(manifest)
    const before = Date.now()
    await writer.putObject(team, digest, object)
    await writer.putManifest(team, manifestDigest, manifest)

    const files = (await reader.listFiles()).filter((file) => file.teamId === team)
    expect(files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ teamId: team, kind: 'objects', key: digest, digest }),
        expect.objectContaining({
          teamId: team,
          kind: 'manifests',
          key: `${manifestDigest}.json`,
          digest: manifestDigest,
        }),
      ])
    )
    expect(files).toHaveLength(2)
    for (const file of files) {
      // Second-granularity backends (S3 LastModified) may round down.
      expect(file.modifiedAt.getTime()).toBeGreaterThanOrEqual(before - 2_000)
    }

    await reader.deleteFile(team, 'objects', digest)
    await reader.deleteFile(team, 'manifests', `${manifestDigest}.json`)
    expect((await writer.listFiles()).filter((file) => file.teamId === team)).toEqual([])
    await expect(writer.deleteFile(team, 'objects', '../escape')).rejects.toThrow(/invalid/)
  })
}

interface FakeObject {
  body: Buffer
  lastModified: Date
}

/**
 * Minimal path-style S3 server: PUT/GET/HEAD/DELETE object, paginated
 * ListObjectsV2 and multipart uploads (create, upload part, complete,
 * abort). It checks that every request is SigV4-signed and that the
 * signed payload hash matches the body, which is what a real server would
 * reject first.
 */
export class FakeS3Server {
  readonly objects = new Map<string, FakeObject>()
  /** In-progress multipart uploads by upload id. */
  readonly uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>()
  /** Every multipart upload that was aborted, by upload id. */
  readonly aborted: string[] = []
  private nextUploadId = 0
  readonly requests: { method: string; path: string }[] = []
  /** Return this status for the next request with this method and, when
   * `query` is set, that query parameter (fault injection). */
  failNext: { method: string; status: number; query?: string } | null = null
  /** Hold the next GET body open after the first chunk (stall injection). */
  stallNextGet = false
  private server: Server | null = null
  endpoint = ''

  constructor(
    readonly bucket = 'of-objects',
    private readonly pageSize = 2
  ) {}

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res))
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve))
    const address = this.server.address()
    if (!address || typeof address === 'string') throw new Error('fake S3 did not bind')
    this.endpoint = `http://127.0.0.1:${address.port}`
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections()
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve())
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks)
    const url = new URL(req.url ?? '/', 'http://fake')
    const method = req.method ?? 'GET'
    this.requests.push({ method, path: url.pathname })
    const send = (status: number, text = '', headers: Record<string, string> = {}) => {
      res.writeHead(status, headers)
      res.end(text)
    }
    if (
      this.failNext &&
      this.failNext.method === method &&
      (this.failNext.query === undefined || url.searchParams.has(this.failNext.query))
    ) {
      const status = this.failNext.status
      this.failNext = null
      return send(
        status,
        '<?xml version="1.0"?><Error><Code>InternalError</Code><Message>injected</Message></Error>'
      )
    }
    const auth = req.headers.authorization ?? ''
    const payloadHash = req.headers['x-amz-content-sha256']
    if (!auth.startsWith('AWS4-HMAC-SHA256 Credential=') || payloadHash !== sha(body)) {
      return send(403, '<Error><Code>SignatureDoesNotMatch</Code></Error>')
    }
    const segments = url.pathname.split('/').slice(1)
    if (decodeURIComponent(segments[0] ?? '') !== this.bucket) {
      return send(404, '<Error><Code>NoSuchBucket</Code></Error>')
    }
    const key = segments.slice(1).map(decodeURIComponent).join('/')
    if (!key && method === 'GET' && url.searchParams.get('list-type') === '2') {
      return send(200, this.list(url.searchParams), { 'content-type': 'application/xml' })
    }
    const uploadId = url.searchParams.get('uploadId')
    if (method === 'POST' && url.searchParams.has('uploads')) {
      const id = `upload-${++this.nextUploadId}`
      this.uploads.set(id, { key, parts: new Map() })
      return send(
        200,
        `<?xml version="1.0"?><InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`
      )
    }
    if (uploadId !== null) {
      const upload = this.uploads.get(uploadId)
      if (!upload || upload.key !== key)
        return send(404, '<Error><Code>NoSuchUpload</Code></Error>')
      if (method === 'PUT') {
        upload.parts.set(Number(url.searchParams.get('partNumber')), body)
        return send(200, '', { etag: `"${sha(body).slice(0, 32)}"` })
      }
      if (method === 'DELETE') {
        this.uploads.delete(uploadId)
        this.aborted.push(uploadId)
        return send(204)
      }
      if (method === 'POST') {
        const numbers = [...body.toString('utf8').matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map(
          (match) => Number(match[1])
        )
        if (numbers.some((n) => !upload.parts.has(n))) {
          return send(400, '<Error><Code>InvalidPart</Code></Error>')
        }
        this.uploads.delete(uploadId)
        this.objects.set(key, {
          body: Buffer.concat(numbers.map((n) => upload.parts.get(n)!)),
          lastModified: new Date(),
        })
        return send(
          200,
          '<?xml version="1.0"?><CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>'
        )
      }
      return send(405)
    }
    if (method === 'PUT') {
      this.objects.set(key, { body, lastModified: new Date() })
      return send(200, '', { etag: `"${sha(body).slice(0, 32)}"` })
    }
    if (method === 'DELETE') {
      this.objects.delete(key)
      return send(204)
    }
    const object = this.objects.get(key)
    if (!object) {
      return send(404, method === 'HEAD' ? '' : '<Error><Code>NoSuchKey</Code></Error>')
    }
    const headers = {
      'content-length': String(object.body.byteLength),
      'last-modified': object.lastModified.toUTCString(),
    }
    if (method === 'HEAD') return send(200, '', headers)
    if (method === 'GET') {
      if (this.stallNextGet && object.body.byteLength > 1) {
        this.stallNextGet = false
        res.writeHead(200, headers)
        res.write(object.body.subarray(0, 1))
        return
      }
      res.writeHead(200, headers)
      res.end(object.body)
      return
    }
    return send(405)
  }

  private list(params: URLSearchParams): string {
    const prefix = params.get('prefix') ?? ''
    const maxKeys = Math.min(Number(params.get('max-keys') ?? 1000), this.pageSize)
    const after = params.get('continuation-token')
    const startAfter = after ? Buffer.from(after, 'base64url').toString('utf8') : ''
    const keys = [...this.objects.keys()]
      .filter((key) => key.startsWith(prefix) && key > startAfter)
      .sort()
    const page = keys.slice(0, maxKeys)
    const truncated = keys.length > page.length
    const escape = (value: string) =>
      value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const contents = page
      .map((key) => {
        const object = this.objects.get(key)!
        return `<Contents><Key>${escape(key)}</Key><LastModified>${object.lastModified.toISOString()}</LastModified><Size>${object.body.byteLength}</Size></Contents>`
      })
      .join('')
    const next = truncated
      ? `<NextContinuationToken>${Buffer.from(page.at(-1)!).toString('base64url')}</NextContinuationToken>`
      : ''
    return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${this.bucket}</Name><Prefix>${escape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><IsTruncated>${truncated}</IsTruncated>${contents}${next}</ListBucketResult>`
  }
}
