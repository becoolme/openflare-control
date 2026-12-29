/**
 * Shared behaviour contract for the operational artifact stores (#2540):
 * Browser Run artifacts, D1 transfer artifacts and container uploads. The
 * unit suite runs it against the directory stores and the S3 stores over
 * the in-process fake S3 server; the gated e2e suite runs it against a real
 * S3-compatible server. `make()` returns two handles on the same backing
 * storage (two "replicas").
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { expect, it } from 'vitest'
import type { BrowserRunArtifactStore } from '../browserRunArtifacts.js'
import { ContainerUploadTooLargeError, type ContainerUploadStore } from '../containerUploadStore.js'
import {
  D1TransferArtifactTooLargeError,
  type D1TransferArtifactStore,
} from '../d1TransferArtifacts.js'

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const cellId = (): string => `cell-${randomBytes(4).toString('hex')}`
/** 26 chars of [0-9a-z], the D1 transfer artifact id shape. */
const artifactId = (): string =>
  [...randomBytes(26)].map((byte) => '0123456789abcdefghijklmnopqrstuvwxyz'[byte % 36]).join('')
const uploadId = (): string => `upl_${randomBytes(12).toString('hex')}`

/** Second-granularity backends (S3 LastModified) may round down. */
const SKEW_MS = 2_000

/** `bytes` as a stream of `chunk`-sized pieces. */
function chunked(bytes: Uint8Array, chunk = 64 * 1024): Readable {
  const pieces: Uint8Array[] = []
  for (let offset = 0; offset < bytes.byteLength; offset += chunk) {
    pieces.push(bytes.subarray(offset, offset + chunk))
  }
  return Readable.from(pieces)
}

/** A stream that yields `bytes` and then fails. */
function failingAfter(bytes: Uint8Array): Readable {
  return Readable.from(
    (async function* () {
      yield bytes
      throw new Error('source failed mid-stream')
    })()
  )
}

async function drain(stream: NodeJS.ReadableStream): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array))
  return new Uint8Array(Buffer.concat(chunks))
}

export function browserRunArtifactStoreContract(
  make: () => Promise<{ writer: BrowserRunArtifactStore; reader: BrowserRunArtifactStore }>
): void {
  it('serves an artifact written through another replica and lists it with its age', async () => {
    const { writer, reader } = await make()
    const cell = cellId()
    const op = randomUUID()
    const bytes = randomBytes(4096)
    const digest = sha(bytes)
    const before = Date.now()
    await writer.put(cell, op, digest, bytes)
    expect(await reader.get(cell, op, digest)).toEqual(new Uint8Array(bytes))
    const listed = (await reader.list()).filter((object) => object.cellId === cell)
    expect(listed).toEqual([{ cellId: cell, opId: op, digest, modifiedAtMs: expect.any(Number) }])
    expect(listed[0]!.modifiedAtMs!).toBeGreaterThanOrEqual(before - SKEW_MS)
  })

  it('deletes across replicas and treats absent and malformed keys as missing', async () => {
    const { writer, reader } = await make()
    const cell = cellId()
    const op = randomUUID()
    const bytes = randomBytes(64)
    const digest = sha(bytes)
    await writer.put(cell, op, digest, bytes)
    await reader.delete(cell, op, digest)
    expect(await writer.get(cell, op, digest)).toBeNull()
    expect((await writer.list()).filter((object) => object.cellId === cell)).toEqual([])
    await expect(writer.delete(cell, op, digest)).resolves.toBeUndefined()
    await expect(writer.put('../escape', op, digest, bytes)).rejects.toThrow(/invalid/)
    expect(await writer.get('../escape', op, digest)).toBeNull()
    expect(await writer.get(cell, 'not-an-op', digest)).toBeNull()
    await expect(writer.delete(cell, op, 'not-a-digest')).resolves.toBeUndefined()
  })
}

export function d1TransferArtifactStoreContract(
  make: () => Promise<{ writer: D1TransferArtifactStore; reader: D1TransferArtifactStore }>,
  /** Size of the "large" body: past the S3 store's part size, so it takes
   * the multipart path there. */
  largeBytes: number
): void {
  it('streams an artifact in and serves it through another replica', async () => {
    const { writer, reader } = await make()
    const cell = cellId()
    const id = artifactId()
    const bytes = randomBytes(200 * 1024)
    const before = Date.now()
    await expect(writer.putStream(cell, id, chunked(bytes), bytes.byteLength)).resolves.toEqual({
      sha256: sha(bytes),
      bytes: bytes.byteLength,
    })
    expect(await reader.stat(cell, id)).toEqual({ bytes: bytes.byteLength })
    expect(await drain((await reader.createReadStream(cell, id))!)).toEqual(new Uint8Array(bytes))
    const listed = (await reader.list()).filter((object) => object.cellId === cell)
    expect(listed).toEqual([{ cellId: cell, artifactId: id, modifiedAtMs: expect.any(Number) }])
    expect(listed[0]!.modifiedAtMs!).toBeGreaterThanOrEqual(before - SKEW_MS)
  })

  it('round-trips a body larger than one upload part', async () => {
    const { writer, reader } = await make()
    const cell = cellId()
    const id = artifactId()
    const bytes = randomBytes(largeBytes)
    const result = await writer.putStream(cell, id, chunked(bytes, 256 * 1024), largeBytes)
    expect(result).toEqual({ sha256: sha(bytes), bytes: largeBytes })
    expect(await reader.stat(cell, id)).toEqual({ bytes: largeBytes })
    expect(sha(await drain((await reader.createReadStream(cell, id))!))).toBe(sha(bytes))
  })

  it('leaves no object behind when the cap is exceeded or the source fails', async () => {
    const { writer, reader } = await make()
    const cell = cellId()
    const small = artifactId()
    await expect(writer.putStream(cell, small, chunked(randomBytes(1024)), 1023)).rejects.toThrow(
      D1TransferArtifactTooLargeError
    )
    expect(await reader.stat(cell, small)).toBeNull()
    // Past a part boundary, so the S3 store has a multipart upload to abort.
    const large = artifactId()
    await expect(
      writer.putStream(cell, large, chunked(randomBytes(largeBytes)), largeBytes - 1)
    ).rejects.toThrow(D1TransferArtifactTooLargeError)
    expect(await reader.stat(cell, large)).toBeNull()
    const failed = artifactId()
    await expect(
      writer.putStream(cell, failed, failingAfter(randomBytes(512)), 4096)
    ).rejects.toThrow(/mid-stream/)
    expect(await reader.stat(cell, failed)).toBeNull()
    expect((await reader.list()).filter((object) => object.cellId === cell)).toEqual([])
  })

  it('deletes across replicas and treats malformed keys as missing', async () => {
    const { writer, reader } = await make()
    const cell = cellId()
    const id = artifactId()
    await writer.putStream(cell, id, chunked(randomBytes(32)), 32)
    await reader.delete(cell, id)
    expect(await writer.stat(cell, id)).toBeNull()
    await expect(writer.delete(cell, id)).resolves.toBeUndefined()
    await expect(writer.putStream(cell, 'BAD', chunked(randomBytes(1)), 1)).rejects.toThrow(
      /invalid/
    )
    expect(await writer.stat(cell, 'BAD')).toBeNull()
    expect(await writer.createReadStream('../escape', id)).toBeNull()
    await expect(writer.delete('../escape', id)).resolves.toBeUndefined()
  })
}

export function containerUploadStoreContract(
  make: () => Promise<{ writer: ContainerUploadStore; reader: ContainerUploadStore }>,
  largeBytes: number
): void {
  it('streams an upload in and serves it through another replica', async () => {
    const { writer, reader } = await make()
    const id = uploadId()
    const bytes = randomBytes(100 * 1024)
    const before = Date.now()
    await expect(writer.putStream(id, chunked(bytes), bytes.byteLength)).resolves.toEqual({
      sha256: sha(bytes),
      bytes: bytes.byteLength,
    })
    expect(await reader.get(id)).toEqual(new Uint8Array(bytes))
    expect(await drain((await reader.open(id))!)).toEqual(new Uint8Array(bytes))
    const listed = (await reader.list()).filter((object) => object.uploadId === id)
    expect(listed).toEqual([{ uploadId: id, createdAtMs: expect.any(Number) }])
    expect(listed[0]!.createdAtMs!).toBeGreaterThanOrEqual(before - SKEW_MS)
  })

  it('round-trips a body larger than one upload part', async () => {
    const { writer, reader } = await make()
    const id = uploadId()
    const bytes = randomBytes(largeBytes)
    await expect(writer.putStream(id, chunked(bytes, 256 * 1024), largeBytes)).resolves.toEqual({
      sha256: sha(bytes),
      bytes: largeBytes,
    })
    expect(sha(await drain((await reader.open(id))!))).toBe(sha(bytes))
  })

  it('never replaces an existing upload', async () => {
    const { writer, reader } = await make()
    const id = uploadId()
    const original = randomBytes(64)
    await writer.putStream(id, chunked(original), 64)
    await expect(reader.putStream(id, chunked(randomBytes(64)), 64)).rejects.toThrow()
    expect(await writer.get(id)).toEqual(new Uint8Array(original))
  })

  it('leaves no object behind when the cap is exceeded', async () => {
    const { writer, reader } = await make()
    const small = uploadId()
    await expect(writer.putStream(small, chunked(randomBytes(1024)), 1023)).rejects.toThrow(
      ContainerUploadTooLargeError
    )
    expect(await reader.get(small)).toBeNull()
    const large = uploadId()
    await expect(
      writer.putStream(large, chunked(randomBytes(largeBytes)), largeBytes - 1)
    ).rejects.toThrow(ContainerUploadTooLargeError)
    expect(await reader.open(large)).toBeNull()
  })

  it('deletes across replicas and treats malformed ids as missing', async () => {
    const { writer, reader } = await make()
    const id = uploadId()
    await writer.putStream(id, chunked(randomBytes(16)), 16)
    await reader.delete(id)
    expect(await writer.get(id)).toBeNull()
    expect(await writer.open(id)).toBeNull()
    expect((await writer.list()).some((object) => object.uploadId === id)).toBe(false)
    await expect(writer.delete(id)).resolves.toBeUndefined()
    await expect(writer.putStream('../escape', chunked(randomBytes(1)), 1)).rejects.toThrow(
      /invalid/
    )
    expect(await writer.get('../escape')).toBeNull()
    expect(await writer.open('upl_short')).toBeNull()
  })
}
