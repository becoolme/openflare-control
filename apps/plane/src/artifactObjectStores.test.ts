import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  S3BrowserRunArtifactStore,
  S3ContainerUploadStore,
  S3D1TransferArtifactStore,
  putObjectStream,
} from './artifactObjectStores.js'
import {
  BROWSER_RUN_ARTIFACT_ORPHAN_GRACE_MS,
  DirBrowserRunArtifactStore,
  MemoryBrowserRunArtifactStore,
  pruneBrowserRunArtifacts,
  type BrowserRunArtifactStore,
} from './browserRunArtifacts.js'
import { DirContainerUploadStore } from './containerUploadStore.js'
import {
  D1_TRANSFER_ARTIFACT_ORPHAN_GRACE_MS,
  DirD1TransferArtifactStore,
  MemoryD1TransferArtifactStore,
  pruneD1TransferArtifacts,
} from './d1TransferArtifacts.js'
import { OBJECT_STORE_TRANSPORT } from './objectStore.js'
import type { S3Destination } from './s3Client.js'
import {
  browserRunArtifactStoreContract,
  containerUploadStoreContract,
  d1TransferArtifactStoreContract,
} from './testing/artifactStoreContract.js'
import { FakeS3Server } from './testing/objectStoreContract.js'

/** Small parts so the multipart path runs on test-sized bodies. */
const PART_BYTES = 64 * 1024
const LARGE_BYTES = 5 * PART_BYTES + 123

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const transport = OBJECT_STORE_TRANSPORT

const tempDirs: string[] = []
afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})
const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'of-artifact-store-'))
  tempDirs.push(dir)
  return dir
}

const fake = new FakeS3Server()
let destination: S3Destination
beforeAll(async () => {
  await fake.start()
  destination = {
    endpoint: fake.endpoint,
    bucket: fake.bucket,
    region: 'us-east-1',
    accessKey: 'AKIDTEST',
    secretKey: 'secret-test-key',
    prefix: 'plane/one',
  }
})
afterAll(() => fake.stop())
afterEach(() => {
  fake.failNext = null
})

const s3Browser = () => new S3BrowserRunArtifactStore(destination, transport)
const s3D1 = () => new S3D1TransferArtifactStore(destination, transport, PART_BYTES)
const s3Uploads = () => new S3ContainerUploadStore(destination, transport, PART_BYTES)

describe('browser run artifact store contract', () => {
  describe('directory', () => {
    browserRunArtifactStoreContract(async () => {
      const dir = await tempDir()
      return {
        writer: new DirBrowserRunArtifactStore(dir),
        reader: new DirBrowserRunArtifactStore(dir),
      }
    })
  })
  describe('S3', () => {
    browserRunArtifactStoreContract(async () => ({ writer: s3Browser(), reader: s3Browser() }))
  })
})

describe('D1 transfer artifact store contract', () => {
  describe('directory', () => {
    d1TransferArtifactStoreContract(async () => {
      const dir = await tempDir()
      return {
        writer: new DirD1TransferArtifactStore(dir),
        reader: new DirD1TransferArtifactStore(dir),
      }
    }, LARGE_BYTES)
  })
  describe('S3', () => {
    d1TransferArtifactStoreContract(async () => ({ writer: s3D1(), reader: s3D1() }), LARGE_BYTES)
  })
})

describe('container upload store contract', () => {
  describe('directory', () => {
    containerUploadStoreContract(async () => {
      const dir = await tempDir()
      return { writer: new DirContainerUploadStore(dir), reader: new DirContainerUploadStore(dir) }
    }, LARGE_BYTES)
  })
  describe('S3', () => {
    containerUploadStoreContract(
      async () => ({ writer: s3Uploads(), reader: s3Uploads() }),
      LARGE_BYTES
    )
  })
})

const cell = () => `cell-${randomBytes(4).toString('hex')}`
const d1Id = () =>
  [...randomBytes(26)].map((byte) => '0123456789abcdefghijklmnopqrstuvwxyz'[byte % 36]).join('')
const uploadId = () => `upl_${randomBytes(12).toString('hex')}`
const tooLarge = () => new Error('too large')

describe('S3 streamed uploads', () => {
  it('sends a body that fits one part as a single PUT', async () => {
    const key = `plane/one/stream/${randomUUID()}`
    const before = fake.requests.length
    const result = await putObjectStream(
      destination,
      key,
      Readable.from(['text chunk ', new Uint8Array([1, 2]).buffer]),
      1024,
      tooLarge,
      transport,
      PART_BYTES
    )
    expect(result.bytes).toBe(13)
    const sent = fake.requests.slice(before)
    expect(sent.map((request) => request.method)).toEqual(['PUT'])
    expect(fake.objects.get(key)!.body.toString('latin1')).toBe('text chunk \u0001\u0002')
  })

  it('switches to multipart past one part and completes it', async () => {
    const key = `plane/one/stream/${randomUUID()}`
    const bytes = randomBytes(LARGE_BYTES)
    const result = await putObjectStream(
      destination,
      key,
      Readable.from([bytes]),
      LARGE_BYTES,
      tooLarge,
      transport,
      PART_BYTES
    )
    expect(result).toEqual({ sha256: sha(bytes), bytes: LARGE_BYTES })
    expect(sha(fake.objects.get(key)!.body)).toBe(sha(bytes))
    expect(fake.uploads.size).toBe(0)
  })

  it('aborts the multipart upload when a part fails', async () => {
    const key = `plane/one/stream/${randomUUID()}`
    const aborted = fake.aborted.length
    fake.failNext = { method: 'PUT', status: 500, query: 'partNumber' }
    await expect(
      putObjectStream(
        destination,
        key,
        Readable.from([randomBytes(LARGE_BYTES)]),
        LARGE_BYTES,
        tooLarge,
        transport,
        PART_BYTES
      )
    ).rejects.toThrow(/UploadPart/)
    expect(fake.aborted.length).toBe(aborted + 1)
    expect(fake.uploads.size).toBe(0)
    expect(fake.objects.has(key)).toBe(false)
  })

  it('aborts the multipart upload when completion fails', async () => {
    const key = `plane/one/stream/${randomUUID()}`
    const aborted = fake.aborted.length
    fake.failNext = { method: 'POST', status: 500, query: 'uploadId' }
    await expect(
      putObjectStream(
        destination,
        key,
        Readable.from([randomBytes(LARGE_BYTES)]),
        LARGE_BYTES,
        tooLarge,
        transport,
        PART_BYTES
      )
    ).rejects.toThrow(/CompleteMultipartUpload/)
    expect(fake.aborted.length).toBe(aborted + 1)
    expect(fake.objects.has(key)).toBe(false)
  })

  it('keeps the original error when the abort itself fails', async () => {
    const key = `plane/one/stream/${randomUUID()}`
    let calls = 0
    const source = Readable.from(
      (async function* () {
        yield randomBytes(PART_BYTES)
        calls++
        fake.failNext = { method: 'DELETE', status: 500, query: 'uploadId' }
        throw new Error('source broke')
      })()
    )
    await expect(
      putObjectStream(destination, key, source, LARGE_BYTES, tooLarge, transport, PART_BYTES)
    ).rejects.toThrow(/source broke/)
    expect(calls).toBe(1)
    expect(fake.objects.has(key)).toBe(false)
    fake.uploads.clear()
  })
})

describe('S3 artifact stores against store faults', () => {
  it('surfaces read failures instead of reporting the object missing', async () => {
    const bytes = randomBytes(32)
    const browserCell = cell()
    const op = randomUUID()
    await s3Browser().put(browserCell, op, sha(bytes), bytes)
    fake.failNext = { method: 'GET', status: 500 }
    await expect(s3Browser().get(browserCell, op, sha(bytes))).rejects.toThrow(/GetObject/)

    const d1Cell = cell()
    const id = d1Id()
    await s3D1().putStream(d1Cell, id, Readable.from([bytes]), 32)
    fake.failNext = { method: 'HEAD', status: 500 }
    await expect(s3D1().stat(d1Cell, id)).rejects.toThrow()
    fake.failNext = { method: 'GET', status: 500 }
    await expect(s3D1().createReadStream(d1Cell, id)).rejects.toThrow(/GetObject/)

    const upload = uploadId()
    await s3Uploads().putStream(upload, Readable.from([bytes]), 32)
    fake.failNext = { method: 'GET', status: 500 }
    await expect(s3Uploads().get(upload)).rejects.toThrow(/GetObject/)
    fake.failNext = { method: 'GET', status: 500 }
    await expect(s3Uploads().open(upload)).rejects.toThrow(/GetObject/)
    // A failed existence probe refuses the upload rather than overwriting.
    fake.failNext = { method: 'HEAD', status: 500 }
    await expect(s3Uploads().putStream(uploadId(), Readable.from([bytes]), 32)).rejects.toThrow()
  })

  it('keeps deletes best-effort so the orphan sweep can retry them', async () => {
    const bytes = randomBytes(8)
    const browserCell = cell()
    const op = randomUUID()
    await s3Browser().put(browserCell, op, sha(bytes), bytes)
    fake.failNext = { method: 'DELETE', status: 500 }
    await expect(s3Browser().delete(browserCell, op, sha(bytes))).resolves.toBeUndefined()
    expect(await s3Browser().get(browserCell, op, sha(bytes))).toEqual(new Uint8Array(bytes))

    const d1Cell = cell()
    const id = d1Id()
    await s3D1().putStream(d1Cell, id, Readable.from([bytes]), 8)
    fake.failNext = { method: 'DELETE', status: 500 }
    await expect(s3D1().delete(d1Cell, id)).resolves.toBeUndefined()
    expect(await s3D1().stat(d1Cell, id)).toEqual({ bytes: 8 })

    const upload = uploadId()
    await s3Uploads().putStream(upload, Readable.from([bytes]), 8)
    fake.failNext = { method: 'DELETE', status: 500 }
    await expect(s3Uploads().delete(upload)).resolves.toBeUndefined()
    expect(await s3Uploads().get(upload)).toEqual(new Uint8Array(bytes))
  })

  it('lists only keys in the store layout', async () => {
    const stray = cell()
    const now = new Date()
    for (const key of [
      `plane/one/browser-artifacts/${stray}/not-a-file`,
      `plane/one/browser-artifacts/${stray}/${'-'.repeat(36)}.${'a'.repeat(64)}`,
      `plane/one/browser-artifacts/${stray}/deeper/${randomUUID()}.${'a'.repeat(64)}`,
      `plane/one/d1-transfer-artifacts/${stray}/${d1Id()}/extra`,
      `plane/one/d1-transfer-artifacts/${stray}/SHORT`,
      `plane/one/d1-transfer-artifacts/Bad_Cell/${d1Id()}`,
      `plane/one/container-uploads/upl_short`,
      `plane/one/container-uploads/nested/${uploadId()}`,
    ]) {
      fake.objects.set(key, { body: Buffer.from('x'), lastModified: now })
    }
    expect((await s3Browser().list()).some((object) => object.cellId === stray)).toBe(false)
    expect((await s3D1().list()).some((object) => object.cellId === stray)).toBe(false)
    expect((await s3D1().list()).some((object) => object.cellId === 'Bad_Cell')).toBe(false)
    expect(
      (await s3Uploads().list()).some(
        (object) => object.uploadId === 'upl_short' || object.uploadId.includes('/')
      )
    ).toBe(false)
  })
})

const noRows = { query: async () => ({ rows: [], rowCount: 0 }) }

describe('orphan prune grace for shared stores', () => {
  it('keeps a fresh unreferenced browser artifact until the grace period passes', async () => {
    const store = new MemoryBrowserRunArtifactStore()
    const bytes = randomBytes(8)
    const browserCell = cell()
    const op = randomUUID()
    await store.put(browserCell, op, sha(bytes), bytes)
    expect(await pruneBrowserRunArtifacts(noRows as never, store)).toBe(0)
    expect(await store.get(browserCell, op, sha(bytes))).not.toBeNull()
    const later = Date.now() + BROWSER_RUN_ARTIFACT_ORPHAN_GRACE_MS + 1
    expect(await pruneBrowserRunArtifacts(noRows as never, store, { now: later })).toBe(1)
    expect(await store.get(browserCell, op, sha(bytes))).toBeNull()
  })

  it('treats an object of unknown age as eligible', async () => {
    const op = randomUUID()
    const deleted: string[] = []
    const store: BrowserRunArtifactStore = {
      put: async () => undefined,
      get: async () => null,
      delete: async (_cell, opId) => void deleted.push(opId),
      list: async () => [{ cellId: 'c', opId: op, digest: 'd', modifiedAtMs: null }],
    }
    expect(await pruneBrowserRunArtifacts(noRows as never, store)).toBe(1)
    expect(deleted).toEqual([op])
  })

  it('keeps a fresh unreferenced D1 transfer artifact until the grace period passes', async () => {
    const store = new MemoryD1TransferArtifactStore()
    const d1Cell = cell()
    const id = d1Id()
    await store.putStream(d1Cell, id, Readable.from([randomBytes(8)]), 8)
    expect(await pruneD1TransferArtifacts(noRows, store)).toBe(0)
    expect(await store.stat(d1Cell, id)).toEqual({ bytes: 8 })
    const later = Date.now() + D1_TRANSFER_ARTIFACT_ORPHAN_GRACE_MS + 1
    expect(await pruneD1TransferArtifacts(noRows, store, { now: later })).toBe(1)
    expect(await store.stat(d1Cell, id)).toBeNull()
  })

  it('applies the grace to objects in a shared S3 bucket', async () => {
    const bytes = randomBytes(8)
    const browserCell = cell()
    const op = randomUUID()
    await s3Browser().put(browserCell, op, sha(bytes), bytes)
    const d1Cell = cell()
    const id = d1Id()
    await s3D1().putStream(d1Cell, id, Readable.from([bytes]), 8)
    // Another replica sweeps right after the write, before the row commits.
    expect(await pruneBrowserRunArtifacts(noRows as never, s3Browser())).toBe(0)
    expect(await pruneD1TransferArtifacts(noRows, s3D1())).toBe(0)
    expect(await s3Browser().get(browserCell, op, sha(bytes))).not.toBeNull()
    expect(await s3D1().stat(d1Cell, id)).not.toBeNull()
  })
})
