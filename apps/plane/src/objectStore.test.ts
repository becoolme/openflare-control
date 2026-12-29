import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { bundleKeyFor } from 'openflare-control'
import { DirAssetStore } from './assetStore.js'
import {
  S3BrowserRunArtifactStore,
  S3ContainerUploadStore,
  S3D1TransferArtifactStore,
} from './artifactObjectStores.js'
import { DirBrowserRunArtifactStore } from './browserRunArtifacts.js'
import { DirBundleStore } from './bundleStore.js'
import { DirContainerUploadStore } from './containerUploadStore.js'
import { DirD1TransferArtifactStore } from './d1TransferArtifacts.js'
import {
  OBJECT_STORE_TRANSPORT,
  S3AssetStore,
  S3BundleStore,
  createObjectStores,
  objectStoreConfigFromEnv,
} from './objectStore.js'
import { getObjectBytes, getObjectStream, listObjectsV2, type S3Destination } from './s3Client.js'
import {
  FakeS3Server,
  assetStoreContract,
  bundleStoreContract,
} from './testing/objectStoreContract.js'

const tempDirs: string[] = []
afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})
const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'of-object-store-'))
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
  fake.stallNextGet = false
})

describe('directory bundle store contract', () => {
  bundleStoreContract(async () => {
    const dir = await tempDir()
    return { writer: new DirBundleStore(dir), reader: new DirBundleStore(dir) }
  })
})

describe('S3 bundle store contract', () => {
  bundleStoreContract(async () => ({
    writer: new S3BundleStore(destination),
    reader: new S3BundleStore(destination),
  }))
})

describe('directory asset store contract', () => {
  assetStoreContract(async () => {
    const dir = await tempDir()
    return { writer: new DirAssetStore(dir), reader: new DirAssetStore(dir) }
  })
})

describe('S3 asset store contract', () => {
  assetStoreContract(async () => ({
    writer: new S3AssetStore(destination),
    reader: new S3AssetStore(destination),
  }))
})

describe('S3 object store layout and failures', () => {
  it('mirrors the directory layout under the prefix so a dir install migrates by copying', async () => {
    const bundles = new S3BundleStore(destination)
    const assets = new S3AssetStore(destination)
    const digest = 'a'.repeat(64)
    await bundles.put(bundleKeyFor(digest), new TextEncoder().encode('b'))
    const object = new TextEncoder().encode('asset')
    const objectDigest = (await import('node:crypto'))
      .createHash('sha256')
      .update(object)
      .digest('hex')
    await assets.putObject('team/one', objectDigest, object)
    expect(fake.objects.has(`plane/one/bundles/${digest}`)).toBe(true)
    // Team segments use the directory store's encoding, byte for byte.
    expect(fake.objects.has(`plane/one/assets/team%2Fone/objects/${objectDigest}`)).toBe(true)
  })

  it('ignores listed keys outside the asset layout', async () => {
    const assets = new S3AssetStore({ ...destination, prefix: 'layout' })
    const now = new Date()
    for (const key of [
      'layout/assets/team/manifests',
      'layout/assets/team/other/x',
      'layout/assets/%E0%A4%A/objects/x',
      'layout/assets/team/objects/a/b',
      'layout/assets/team/objects/..',
    ]) {
      fake.objects.set(key, { body: Buffer.from('x'), lastModified: now })
    }
    fake.objects.set('layout/assets/team/objects/tmp.part', {
      body: Buffer.from('x'),
      lastModified: now,
    })
    const files = await assets.listFiles()
    expect(files).toEqual([
      expect.objectContaining({ teamId: 'team', kind: 'objects', key: 'tmp.part', digest: null }),
    ])
  })

  it('surfaces store failures instead of reporting a missing bundle', async () => {
    // A cell treats a bundle 404 as final, so an unreachable or failing
    // store must surface as an error, never as "absent".
    const bundles = new S3BundleStore(destination)
    const digest = 'b'.repeat(64)
    await bundles.put(bundleKeyFor(digest), new TextEncoder().encode('present'))
    fake.failNext = { method: 'GET', status: 500 }
    await expect(bundles.get(bundleKeyFor(digest))).rejects.toThrow(/GetObject failed: HTTP 500/)
    fake.failNext = { method: 'HEAD', status: 503 }
    await expect(bundles.has(bundleKeyFor(digest))).rejects.toThrow(/HTTP 503/)
    fake.failNext = { method: 'PUT', status: 500 }
    await expect(bundles.put(bundleKeyFor(digest), new TextEncoder().encode('x'))).rejects.toThrow(
      /PutObject failed: HTTP 500 InternalError: injected/
    )
    fake.failNext = { method: 'DELETE', status: 500 }
    await expect(bundles.delete(bundleKeyFor(digest))).rejects.toThrow(/DeleteObject failed/)
    await expect(bundles.delete('workers/v1/bundles/nope')).rejects.toThrow(/64-hex/)

    const unreachable = new S3BundleStore({ ...destination, endpoint: 'http://127.0.0.1:1' })
    await expect(unreachable.get(bundleKeyFor(digest))).rejects.toThrow(/S3 GET failed/)
  })

  it('keeps asset deletes best effort and lists fail loudly', async () => {
    const assets = new S3AssetStore(destination)
    const digest = 'c'.repeat(64)
    fake.failNext = { method: 'DELETE', status: 500 }
    await expect(assets.deleteObject('t', digest)).resolves.toBeUndefined()
    fake.failNext = { method: 'DELETE', status: 500 }
    await expect(assets.deleteManifest('t', digest)).resolves.toBeUndefined()
    fake.failNext = { method: 'DELETE', status: 500 }
    await expect(assets.deleteFile('t', 'objects', digest)).rejects.toThrow(/DeleteObject/)
    fake.failNext = { method: 'GET', status: 500 }
    await expect(assets.listFiles()).rejects.toThrow(/ListObjectsV2 failed: HTTP 500/)
  })

  it('refuses oversized asset reads instead of buffering them', async () => {
    const assets = new S3AssetStore(destination)
    const digest = 'd'.repeat(64)
    fake.objects.set(`plane/one/assets/t/objects/${digest}`, {
      body: Buffer.alloc(16 * 1024 * 1024 + 1),
      lastModified: new Date(),
    })
    await expect(assets.getObject('t', digest)).rejects.toThrow(/exceeds/)
  })

  it('streams a bundle without buffering and lets the reader cancel it', async () => {
    const bundles = new S3BundleStore(destination)
    const digest = 'e'.repeat(64)
    await bundles.put(bundleKeyFor(digest), new Uint8Array(64 * 1024).fill(7))
    const object = await bundles.get(bundleKeyFor(digest))
    const reader = object!.stream.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    await reader.cancel()
  })

  it('selects the stores from configuration', () => {
    const dir = createObjectStores({
      kind: 'dir',
      bundleDir: '/b',
      assetDir: '/a',
      browserArtifactDir: '/br',
      d1TransferArtifactDir: '/d1',
      containerUploadDir: '/cu',
    })
    expect(dir.bundleStore).toBeInstanceOf(DirBundleStore)
    expect(dir.assetStore).toBeInstanceOf(DirAssetStore)
    expect(dir.browserRunArtifactStore).toBeInstanceOf(DirBrowserRunArtifactStore)
    expect(dir.d1TransferArtifactStore).toBeInstanceOf(DirD1TransferArtifactStore)
    expect(dir.containerUploadStore).toBeInstanceOf(DirContainerUploadStore)
    const s3 = createObjectStores({ kind: 's3', destination })
    expect(s3.bundleStore).toBeInstanceOf(S3BundleStore)
    expect(s3.assetStore).toBeInstanceOf(S3AssetStore)
    expect(s3.browserRunArtifactStore).toBeInstanceOf(S3BrowserRunArtifactStore)
    expect(s3.d1TransferArtifactStore).toBeInstanceOf(S3D1TransferArtifactStore)
    expect(s3.containerUploadStore).toBeInstanceOf(S3ContainerUploadStore)
  })
})

describe('S3 client object reads and listing', () => {
  const transport = { addressGuard: () => true }

  it('errors a stream whose store stops sending mid-body', async () => {
    fake.objects.set('stall/key', { body: Buffer.from('abcdef'), lastModified: new Date() })
    fake.stallNextGet = true
    const object = await getObjectStream(destination, 'stall/key', transport, 50)
    const reader = object!.body.getReader()
    expect((await reader.read()).value).toEqual(new Uint8Array([97]))
    await expect(reader.read()).rejects.toThrow(/GetObject failed/)
  })

  it('times out a store that never answers', async () => {
    const { createServer } = await import('node:http')
    const silent = createServer(() => undefined)
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    const port = (silent.address() as { port: number }).port
    try {
      await expect(
        getObjectStream(
          { ...destination, endpoint: `http://127.0.0.1:${port}` },
          'k',
          transport,
          50
        )
      ).rejects.toThrow(/S3 GET failed/)
    } finally {
      silent.closeAllConnections()
      await new Promise((resolve) => silent.close(resolve))
    }
  })

  it('caps buffered reads even when the length is not announced', async () => {
    fake.objects.set('cap/key', { body: Buffer.alloc(32), lastModified: new Date() })
    await expect(getObjectBytes(destination, 'cap/key', 16, transport)).rejects.toThrow(
      /exceeds 16 bytes/
    )
    expect(await getObjectBytes(destination, 'cap/key', 32, transport)).toHaveLength(32)
    expect(await getObjectBytes(destination, 'cap/missing', 32, transport)).toBeNull()
  })

  it('pages through a listing and refuses a truncated page without a token', async () => {
    for (const name of ['a', 'b', 'c']) {
      fake.objects.set(`page/${name}`, { body: Buffer.from(name), lastModified: new Date() })
    }
    const first = await listObjectsV2(destination, 'page/', null, transport)
    expect(first.objects.map((object) => object.key)).toEqual(['page/a', 'page/b'])
    expect(first.objects[0]).toMatchObject({ size: 1 })
    const second = await listObjectsV2(destination, 'page/', first.nextContinuationToken, transport)
    expect(second.objects.map((object) => object.key)).toEqual(['page/c'])
    expect(second.nextContinuationToken).toBeNull()

    const { createServer } = await import('node:http')
    const broken = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(
        '<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>x</Key><LastModified>bogus</LastModified></Contents></ListBucketResult>'
      )
    })
    await new Promise<void>((resolve) => broken.listen(0, '127.0.0.1', resolve))
    const port = (broken.address() as { port: number }).port
    try {
      await expect(
        listObjectsV2({ ...destination, endpoint: `http://127.0.0.1:${port}` }, '', null, transport)
      ).rejects.toThrow(/truncated without a continuation token/)
    } finally {
      await new Promise((resolve) => broken.close(resolve))
    }
  })
})

describe('object store transport policy', () => {
  it('allows loopback and private endpoints but never cloud metadata', () => {
    const guard = OBJECT_STORE_TRANSPORT.addressGuard!
    expect(guard('127.0.0.1')).toBe(true)
    expect(guard('::1')).toBe(true)
    expect(guard('10.0.0.5')).toBe(true)
    expect(guard('52.216.0.10')).toBe(true)
    expect(guard('169.254.169.254')).toBe(false)
    const blocked = OBJECT_STORE_TRANSPORT.blockedHostname!
    expect(blocked('localhost')).toBe(false)
    expect(blocked('minio')).toBe(false)
    expect(blocked('metadata.google.internal')).toBe(true)
  })

  it('refuses a metadata endpoint before dialing', async () => {
    const bundles = new S3BundleStore({ ...destination, endpoint: 'http://169.254.169.254' })
    await expect(bundles.has(bundleKeyFor('f'.repeat(64)))).rejects.toThrow(/not allowed/)
  })
})

describe('object store configuration', () => {
  const secrets = (values: Record<string, string>) => (name: string) => values[name]
  const s3Env = {
    PLANE_OBJECT_STORE: 's3',
    PLANE_OBJECT_STORE_S3_ENDPOINT: 'http://minio:9000/',
    PLANE_OBJECT_STORE_S3_BUCKET: 'openflare-objects',
  }
  const keys = secrets({
    PLANE_OBJECT_STORE_S3_ACCESS_KEY_ID: 'AKID',
    PLANE_OBJECT_STORE_S3_SECRET_ACCESS_KEY: 'SECRET',
  })

  it('defaults to the directory stores', () => {
    expect(objectStoreConfigFromEnv({}, keys)).toEqual({
      kind: 'dir',
      bundleDir: './data/bundles',
      assetDir: './data/assets',
      browserArtifactDir: './data/browser-artifacts',
      d1TransferArtifactDir: './data/d1-transfer-artifacts',
      containerUploadDir: './data/container-uploads',
    })
    expect(
      objectStoreConfigFromEnv(
        {
          PLANE_OBJECT_STORE: ' dir ',
          PLANE_BUNDLE_DIR: '/b',
          PLANE_ASSET_DIR: '/a',
          PLANE_BROWSER_ARTIFACT_DIR: '/br',
          PLANE_D1_TRANSFER_ARTIFACT_DIR: '/d1',
          PLANE_CONTAINER_UPLOAD_DIR: '/cu',
        },
        keys
      )
    ).toEqual({
      kind: 'dir',
      bundleDir: '/b',
      assetDir: '/a',
      browserArtifactDir: '/br',
      d1TransferArtifactDir: '/d1',
      containerUploadDir: '/cu',
    })
  })

  it('parses an S3 destination', () => {
    expect(
      objectStoreConfigFromEnv(
        { ...s3Env, PLANE_OBJECT_STORE_S3_PREFIX: '/plane/a/', PLANE_OBJECT_STORE_S3_REGION: 'eu' },
        keys
      )
    ).toEqual({
      kind: 's3',
      destination: {
        endpoint: 'http://minio:9000',
        bucket: 'openflare-objects',
        region: 'eu',
        accessKey: 'AKID',
        secretKey: 'SECRET',
        prefix: 'plane/a',
      },
    })
    expect(objectStoreConfigFromEnv(s3Env, keys)).toMatchObject({
      destination: { region: 'us-east-1', prefix: '' },
    })
  })

  it('reads the credentials through the file-first secret helper by default', async () => {
    const dir = await tempDir()
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(dir, 'id'), 'FILEKEY\n')
    await writeFile(join(dir, 'secret'), 'FILESECRET\n')
    const previous = { ...process.env }
    process.env.PLANE_OBJECT_STORE_S3_ACCESS_KEY_ID_FILE = join(dir, 'id')
    process.env.PLANE_OBJECT_STORE_S3_SECRET_ACCESS_KEY_FILE = join(dir, 'secret')
    try {
      expect(objectStoreConfigFromEnv(s3Env)).toMatchObject({
        destination: { accessKey: 'FILEKEY', secretKey: 'FILESECRET' },
      })
    } finally {
      delete process.env.PLANE_OBJECT_STORE_S3_ACCESS_KEY_ID_FILE
      delete process.env.PLANE_OBJECT_STORE_S3_SECRET_ACCESS_KEY_FILE
      Object.assign(process.env, previous)
    }
  })

  it.each([
    [{ PLANE_OBJECT_STORE: 'gcs' }, /dir or s3/],
    [{ ...s3Env, PLANE_OBJECT_STORE_S3_ENDPOINT: '' }, /ENDPOINT is required/],
    [{ ...s3Env, PLANE_OBJECT_STORE_S3_ENDPOINT: 'minio:9000' }, /http\(s\) URL/],
    [{ ...s3Env, PLANE_OBJECT_STORE_S3_ENDPOINT: 'not a url' }, /http\(s\) URL/],
    [{ ...s3Env, PLANE_OBJECT_STORE_S3_ENDPOINT: 'ftp://minio' }, /http\(s\) URL/],
    [{ ...s3Env, PLANE_OBJECT_STORE_S3_ENDPOINT: 'https://k:s@minio' }, /credentials/],
    [{ ...s3Env, PLANE_OBJECT_STORE_S3_ENDPOINT: 'https://minio/bucket' }, /origin only/],
    [{ ...s3Env, PLANE_OBJECT_STORE_S3_ENDPOINT: 'https://minio/?x=1' }, /origin only/],
    [{ ...s3Env, PLANE_OBJECT_STORE_S3_BUCKET: '' }, /BUCKET is required/],
    [{ ...s3Env, PLANE_OBJECT_STORE_S3_BUCKET: 'Bad_Bucket' }, /valid S3 bucket/],
    [{ ...s3Env, PLANE_OBJECT_STORE_S3_PREFIX: 'a/../b' }, /\. or \.\./],
    [{ ...s3Env, PLANE_OBJECT_STORE_S3_PREFIX: 'a//b' }, /empty segments/],
  ])('rejects invalid configuration %#', (env, message) => {
    expect(() => objectStoreConfigFromEnv(env, keys)).toThrow(message)
  })

  it('requires both credentials for S3', () => {
    expect(() =>
      objectStoreConfigFromEnv(s3Env, secrets({ PLANE_OBJECT_STORE_S3_ACCESS_KEY_ID: 'AKID' }))
    ).toThrow(/SECRET_ACCESS_KEY is required/)
    expect(() => objectStoreConfigFromEnv(s3Env, secrets({}))).toThrow(/ACCESS_KEY_ID is required/)
  })
})
