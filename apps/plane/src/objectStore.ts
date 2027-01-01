/**
 * Object storage backends for plane bundles, assets and operational
 * artifacts (#2540).
 *
 * `PLANE_OBJECT_STORE=dir` (the default) keeps everything on the local
 * filesystem under `PLANE_BUNDLE_DIR`, `PLANE_ASSET_DIR` and the artifact
 * directories. `PLANE_OBJECT_STORE=s3` puts all of it in one S3-compatible
 * bucket, so several plane processes that share a database also share the
 * bytes: a bundle written through one replica is served by every other, and
 * retention deletes reach every replica at once. The artifact layout lives
 * in artifactObjectStores.ts.
 *
 * Key layout mirrors the directory layout under the configured prefix, so an
 * existing install migrates by copying its directories into the bucket:
 *
 *   <prefix>/bundles/<digest>                          ← PLANE_BUNDLE_DIR/<digest>
 *   <prefix>/assets/<team>/manifests/<digest>.json     ← PLANE_ASSET_DIR/<team>/manifests/…
 *   <prefix>/assets/<team>/objects/<digest>            ← PLANE_ASSET_DIR/<team>/objects/…
 *
 * Every key is content-addressed, so a PUT of an existing key rewrites the
 * same bytes and replicas never conflict.
 */
import type { BundleStore, BundleStoreObject } from 'openflare-control'
import {
  assertDigest,
  canonicalFileDigest,
  hex,
  mapBounded,
  segmentDecode,
  segmentEncode,
  validFileKey,
  DirAssetStore,
  type AssetStore,
  type AssetStoreFile,
} from './assetStore.js'
import {
  S3BrowserRunArtifactStore,
  S3ContainerUploadStore,
  S3D1TransferArtifactStore,
} from './artifactObjectStores.js'
import { DirBrowserRunArtifactStore, type BrowserRunArtifactStore } from './browserRunArtifacts.js'
import { DirBundleStore } from './bundleStore.js'
import { DirContainerUploadStore, type ContainerUploadStore } from './containerUploadStore.js'
import { DirD1TransferArtifactStore, type D1TransferArtifactStore } from './d1TransferArtifacts.js'
import { envSecret } from './envSecret.js'
import {
  CLOUD_METADATA_HOSTNAMES,
  normalizeHostname,
  privateNetworkOrPublicIp,
} from './outboundUrl.js'
import {
  deleteObject,
  getObjectBytes,
  getObjectStream,
  listObjectsV2,
  prefixedKey,
  putObject,
  statObject,
  type S3Destination,
  type S3TransportOptions,
} from './s3Client.js'

/** Asset objects are capped at 8 MiB and manifests at 1 MiB by the upload
 * routes; reads refuse anything far past that instead of buffering it. */
const ASSET_READ_MAX_BYTES = 16 * 1024 * 1024
/** A bundle PUT is one request of up to PLANE_MAX_BUNDLE_BYTES; give it far
 * longer than the 30 s default small writes use. */
const BUNDLE_PUT_TIMEOUT_MS = 10 * 60_000
const DIGEST = /^[0-9a-f]{64}$/

export type ObjectStoreConfig =
  | {
      kind: 'dir'
      bundleDir: string
      assetDir: string
      browserArtifactDir: string
      d1TransferArtifactDir: string
      containerUploadDir: string
    }
  | { kind: 's3'; destination: S3Destination }

type Env = Readonly<Record<string, string | undefined>>

/**
 * Parse the object store selection. Deployment configuration: the bucket is
 * where the plane's bytes live, so changing it needs a restart (and a copy of
 * the existing objects), never a console toggle.
 */
export function objectStoreConfigFromEnv(
  env: Env = process.env,
  secret: (name: string) => string | undefined = envSecret
): ObjectStoreConfig {
  const kind = (env.PLANE_OBJECT_STORE ?? '').trim() || 'dir'
  if (kind === 'dir') {
    return {
      kind: 'dir',
      bundleDir: env.PLANE_BUNDLE_DIR || './data/bundles',
      assetDir: env.PLANE_ASSET_DIR || './data/assets',
      browserArtifactDir: env.PLANE_BROWSER_ARTIFACT_DIR || './data/browser-artifacts',
      d1TransferArtifactDir: env.PLANE_D1_TRANSFER_ARTIFACT_DIR || './data/d1-transfer-artifacts',
      containerUploadDir: env.PLANE_CONTAINER_UPLOAD_DIR || './data/container-uploads',
    }
  }
  if (kind !== 's3') throw new Error('PLANE_OBJECT_STORE must be dir or s3')
  const required = (name: string, value: string | undefined): string => {
    if (!value) throw new Error(`${name} is required when PLANE_OBJECT_STORE=s3`)
    return value
  }
  const endpoint = required(
    'PLANE_OBJECT_STORE_S3_ENDPOINT',
    env.PLANE_OBJECT_STORE_S3_ENDPOINT?.trim()
  )
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    throw new Error('PLANE_OBJECT_STORE_S3_ENDPOINT must be an http(s) URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('PLANE_OBJECT_STORE_S3_ENDPOINT must be an http(s) URL')
  }
  if (url.username || url.password) {
    throw new Error(
      'PLANE_OBJECT_STORE_S3_ENDPOINT must not carry credentials; use PLANE_OBJECT_STORE_S3_ACCESS_KEY_ID / _SECRET_ACCESS_KEY'
    )
  }
  if (url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error(
      'PLANE_OBJECT_STORE_S3_ENDPOINT must be the service origin only; set the bucket in PLANE_OBJECT_STORE_S3_BUCKET'
    )
  }
  const bucket = required('PLANE_OBJECT_STORE_S3_BUCKET', env.PLANE_OBJECT_STORE_S3_BUCKET?.trim())
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error('PLANE_OBJECT_STORE_S3_BUCKET must be a valid S3 bucket name')
  }
  const prefix = (env.PLANE_OBJECT_STORE_S3_PREFIX ?? '').trim().replace(/^\/+|\/+$/g, '')
  if (prefix.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new Error('PLANE_OBJECT_STORE_S3_PREFIX must not contain . or .. segments')
  }
  if (prefix.includes('//')) {
    throw new Error('PLANE_OBJECT_STORE_S3_PREFIX must not contain empty segments')
  }
  return {
    kind: 's3',
    destination: {
      endpoint: url.origin,
      bucket,
      region: env.PLANE_OBJECT_STORE_S3_REGION?.trim() || 'us-east-1',
      accessKey: required(
        'PLANE_OBJECT_STORE_S3_ACCESS_KEY_ID',
        secret('PLANE_OBJECT_STORE_S3_ACCESS_KEY_ID')
      ),
      secretKey: required(
        'PLANE_OBJECT_STORE_S3_SECRET_ACCESS_KEY',
        secret('PLANE_OBJECT_STORE_S3_SECRET_ACCESS_KEY')
      ),
      prefix,
    },
  }
}

const loopbackIp = (address: string): boolean =>
  address === '::1' || /^127\./.test(address) || /^::ffff:127\./i.test(address)

/**
 * The object store endpoint is operator deployment configuration, not tenant
 * input, so it may live on loopback (a MinIO beside a bare-metal plane) or a
 * private network (a compose service). Cloud metadata endpoints stay refused:
 * no legitimate bucket lives there, and a signed request to one would leak
 * nothing useful but must never be dialed.
 */
export const OBJECT_STORE_TRANSPORT: S3TransportOptions = {
  addressGuard: (address) => privateNetworkOrPublicIp(address) || loopbackIp(address),
  blockedHostname: (hostname) => CLOUD_METADATA_HOSTNAMES.has(normalizeHostname(hostname)),
}

/** Bundles in an S3-compatible bucket: `<prefix>/bundles/<digest>`. */
export class S3BundleStore implements BundleStore {
  constructor(
    private readonly destination: S3Destination,
    private readonly transport: S3TransportOptions = OBJECT_STORE_TRANSPORT
  ) {}

  private objectKey(key: string): string | null {
    const digest = key.split('/').pop() ?? ''
    return DIGEST.test(digest) ? prefixedKey(this.destination, `bundles/${digest}`) : null
  }

  async put(key: string, body: Uint8Array): Promise<{ key: string; sha256: string }> {
    // Same contract as DirBundleStore: the key's digest is the bundle digest
    // (verified by the route), not necessarily sha256(body). A single PUT is
    // atomic on S3, so readers never see a partial object.
    const objectKey = this.objectKey(key)
    if (!objectKey) throw new Error('bundle key must end in a 64-hex digest')
    await putObject(
      this.destination,
      objectKey,
      body,
      'application/octet-stream',
      this.transport,
      BUNDLE_PUT_TIMEOUT_MS
    )
    return { key, sha256: key.split('/').pop()! }
  }

  async get(key: string): Promise<BundleStoreObject | null> {
    const objectKey = this.objectKey(key)
    if (!objectKey) return null
    const object = await getObjectStream(this.destination, objectKey, this.transport)
    if (!object) return null
    return { stream: object.body, bytes: object.contentLength }
  }

  async has(key: string): Promise<boolean> {
    const objectKey = this.objectKey(key)
    if (!objectKey) return false
    return (await statObject(this.destination, objectKey, this.transport)) !== null
  }

  /** Retention GC. S3 DELETE of an absent key succeeds, which is the
   * interface's idempotency requirement; the GC's signal aborts the request
   * in flight. */
  async delete(key: string, opts: { signal?: AbortSignal } = {}): Promise<void> {
    opts.signal?.throwIfAborted()
    const objectKey = this.objectKey(key)
    if (!objectKey) throw new Error('bundle key must end in a 64-hex digest')
    await deleteObject(this.destination, objectKey, this.transport, opts.signal)
  }
}

type AssetKind = 'manifests' | 'objects'

/** Assets in an S3-compatible bucket, mirroring the DirAssetStore layout
 * under `<prefix>/assets/`. */
export class S3AssetStore implements AssetStore {
  constructor(
    private readonly destination: S3Destination,
    private readonly transport: S3TransportOptions = OBJECT_STORE_TRANSPORT
  ) {}

  private root(): string {
    return prefixedKey(this.destination, 'assets/')
  }

  private fileKey(teamId: string, kind: AssetKind, key: string): string {
    return `${this.root()}${segmentEncode(teamId)}/${kind}/${key}`
  }

  private async put(teamId: string, kind: AssetKind, key: string, bytes: Uint8Array) {
    await putObject(
      this.destination,
      this.fileKey(teamId, kind, key),
      bytes,
      kind === 'manifests' ? 'application/json' : 'application/octet-stream',
      this.transport
    )
  }

  private async exists(teamId: string, kind: AssetKind, key: string): Promise<boolean> {
    return (
      (await statObject(this.destination, this.fileKey(teamId, kind, key), this.transport)) !== null
    )
  }

  async putManifest(teamId: string, digest: string, bytes: Uint8Array): Promise<void> {
    assertDigest(digest)
    if (hex(bytes) !== digest) throw new Error('manifest digest mismatch')
    await this.put(teamId, 'manifests', `${digest}.json`, bytes)
  }

  async hasManifest(teamId: string, digest: string): Promise<boolean> {
    assertDigest(digest)
    return this.exists(teamId, 'manifests', `${digest}.json`)
  }

  async putObject(teamId: string, digest: string, bytes: Uint8Array): Promise<void> {
    assertDigest(digest)
    if (hex(bytes) !== digest) throw new Error('object digest mismatch')
    await this.put(teamId, 'objects', digest, bytes)
  }

  async hasObject(teamId: string, digest: string): Promise<boolean> {
    assertDigest(digest)
    return this.exists(teamId, 'objects', digest)
  }

  async getManifest(teamId: string, digest: string): Promise<Uint8Array | null> {
    assertDigest(digest)
    return getObjectBytes(
      this.destination,
      this.fileKey(teamId, 'manifests', `${digest}.json`),
      ASSET_READ_MAX_BYTES,
      this.transport
    )
  }

  async getObject(teamId: string, digest: string): Promise<Uint8Array | null> {
    assertDigest(digest)
    return getObjectBytes(
      this.destination,
      this.fileKey(teamId, 'objects', digest),
      ASSET_READ_MAX_BYTES,
      this.transport
    )
  }

  async statObject(teamId: string, digest: string): Promise<number | null> {
    assertDigest(digest)
    const head = await statObject(
      this.destination,
      this.fileKey(teamId, 'objects', digest),
      this.transport
    )
    return head ? head.contentLength : null
  }

  async statObjects(
    teamId: string,
    digests: readonly string[]
  ): Promise<ReadonlyMap<string, number | null>> {
    const unique = [...new Set(digests)]
    const sizes = await mapBounded(unique, 32, (digest) => this.statObject(teamId, digest))
    return new Map(unique.map((digest, index) => [digest, sizes[index] ?? null]))
  }

  /** Every asset file in the bucket. The orphan sweep compares these with
   * the database; `modifiedAt` is the object's LastModified, which a
   * content-addressed re-upload refreshes exactly like the directory
   * store's rename refreshes mtime. */
  async listFiles(): Promise<AssetStoreFile[]> {
    const root = this.root()
    const out: AssetStoreFile[] = []
    let token: string | null = null
    do {
      const page = await listObjectsV2(this.destination, root, token, this.transport)
      for (const object of page.objects) {
        if (!object.key.startsWith(root)) continue
        const parts = object.key.slice(root.length).split('/')
        if (parts.length !== 3) continue
        const [teamSegment, kind, key] = parts as [string, string, string]
        if (kind !== 'manifests' && kind !== 'objects') continue
        const teamId = segmentDecode(teamSegment)
        if (teamId === null || !validFileKey(key)) continue
        out.push({
          teamId,
          kind,
          key,
          digest: canonicalFileDigest(kind, key),
          modifiedAt: object.lastModified,
        })
      }
      token = page.nextContinuationToken
    } while (token)
    return out
  }

  async deleteFile(teamId: string, kind: AssetKind, key: string): Promise<void> {
    if (!validFileKey(key)) throw new Error('invalid asset file key')
    await deleteObject(this.destination, this.fileKey(teamId, kind, key), this.transport)
  }

  async deleteManifest(teamId: string, digest: string): Promise<void> {
    assertDigest(digest)
    try {
      await deleteObject(
        this.destination,
        this.fileKey(teamId, 'manifests', `${digest}.json`),
        this.transport
      )
    } catch {
      // ignore: byte deletion is best effort; retention or the orphan sweep can retry it.
    }
  }

  async deleteObject(teamId: string, digest: string): Promise<void> {
    assertDigest(digest)
    try {
      await deleteObject(this.destination, this.fileKey(teamId, 'objects', digest), this.transport)
    } catch {
      // ignore: byte deletion is best effort; retention or the orphan sweep can retry it.
    }
  }
}

export interface ObjectStores {
  bundleStore: BundleStore
  assetStore: AssetStore
  browserRunArtifactStore: BrowserRunArtifactStore
  d1TransferArtifactStore: D1TransferArtifactStore
  containerUploadStore: ContainerUploadStore
}

/** Build every byte store the configuration selects. */
export function createObjectStores(
  config: ObjectStoreConfig,
  transport: S3TransportOptions = OBJECT_STORE_TRANSPORT
): ObjectStores {
  if (config.kind === 'dir') {
    return {
      bundleStore: new DirBundleStore(config.bundleDir),
      assetStore: new DirAssetStore(config.assetDir),
      browserRunArtifactStore: new DirBrowserRunArtifactStore(config.browserArtifactDir),
      d1TransferArtifactStore: new DirD1TransferArtifactStore(config.d1TransferArtifactDir),
      containerUploadStore: new DirContainerUploadStore(config.containerUploadDir),
    }
  }
  return {
    bundleStore: new S3BundleStore(config.destination, transport),
    assetStore: new S3AssetStore(config.destination, transport),
    browserRunArtifactStore: new S3BrowserRunArtifactStore(config.destination, transport),
    d1TransferArtifactStore: new S3D1TransferArtifactStore(config.destination, transport),
    containerUploadStore: new S3ContainerUploadStore(config.destination, transport),
  }
}
