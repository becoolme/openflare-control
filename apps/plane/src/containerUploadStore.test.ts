import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DirContainerUploadStore } from './containerUploadStore.js'

const uploadId = 'upl_' + 'a'.repeat(24)

describe('container upload store streaming reads', () => {
  let root: string
  let store: DirContainerUploadStore

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'openflare-upload-store-'))
    store = new DirContainerUploadStore(root)
    await writeFile(join(root, uploadId), Buffer.from('upload bytes'))
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('opens a stored object as a stream without loading it through get()', async () => {
    const stream = await store.open(uploadId)
    expect(stream).not.toBeNull()
    const chunks: Buffer[] = []
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk))
    expect(Buffer.concat(chunks).toString('utf8')).toBe('upload bytes')
  })

  it('returns null for missing or invalid upload ids', async () => {
    expect(await store.open('upl_' + 'b'.repeat(24))).toBeNull()
    expect(await store.open('../escape')).toBeNull()
  })
})
