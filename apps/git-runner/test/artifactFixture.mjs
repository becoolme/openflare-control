import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** @param {Uint8Array | string} bytes */
function hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Write a structurally exact artifact tree to disk with real digests, and
 * derive both the manifest object and the verifier summary the trusted CLI
 * would attest for it.
 *
 * @param {string} dir empty artifact directory
 * @param {{ withAssets?: boolean, workerName?: string, workerTag?: string | null }} [options]
 */
export async function writeArtifactFixture(dir, options = {}) {
  const withAssets = options.withAssets === true
  const workerName = options.workerName ?? 'demo-worker'
  const workerTag = options.workerTag ?? null

  const bundleBytes = Buffer.from('vrt-version-bundle-canonical-bytes')
  const bundleSha256 = hex(bundleBytes)
  const bundleDigest = hex(`runtime-digest:${bundleSha256}`)

  /** @type {{ path: string, sha256: string, size: number }[]} */
  const objects = []
  /** @type {{ key: string, bytes: Buffer }[]} */
  const objectFiles = []
  let assetManifestBytes = null
  let assetManifestSha256 = null
  if (withAssets) {
    for (const label of ['object-a', 'object-b']) {
      const bytes = Buffer.from(`asset-bytes:${label}`)
      const sha256 = hex(bytes)
      objectFiles.push({ key: sha256, bytes })
      objects.push({ path: `assets/objects/${sha256}`, sha256, size: bytes.byteLength })
    }
    objects.sort((a, b) => (a.sha256 < b.sha256 ? -1 : 1))
    assetManifestBytes = Buffer.from(JSON.stringify({ 'index.html': { hash: 'x', size: 1 } }))
    assetManifestSha256 = hex(assetManifestBytes)
  }

  /** @type {Record<string, unknown>} */
  const manifest = {
    format: 'openflare-artifact',
    schemaVersion: 1,
    producer: { tool: 'of', version: '0.2.0', crateVersion: '0.2.0', revision: 'abc123' },
    worker: { name: workerName, tag: workerTag },
    compatibility: { date: '2026-01-01', flags: ['nodejs_compat'] },
    mainModule: 'index.js',
    bundle: {
      format: 'vrt-version-bundle',
      schemaVersion: 1,
      digest: bundleDigest,
      path: `bundle/${bundleDigest}`,
      sha256: bundleSha256,
      size: bundleBytes.byteLength,
    },
    modules: [{ name: 'index.js', type: 'esModule', size: 100, sha256: hex('module:index.js') }],
    deployment: {
      planeApi: 'v1',
      entrypoint: 'index.js',
      vars: { A: 'x', N: 4 },
      secretBindings: ['API_KEY', 'TOKEN'],
      bindings: {
        kv: { CACHE: { nameOrId: 'cache-namespace' } },
        r2: {},
        d1: {},
        queue: {},
        sendEmail: {},
        ratelimit: {},
        service: {},
        analyticsEngine: {},
        workerLoaders: [],
        unsafeEvals: [],
        images: [],
        browser: [],
      },
      crons: [{ scheduleId: 'cron-nightly', expression: '0 0 * * *' }],
      queueConsumers: [{ queue: 'jobs', maxBatchSize: 5 }],
      tailConsumers: [],
      streamingTailConsumers: [],
      versionMetadata: null,
      observability: null,
      quotas: null,
      assetsRouting: withAssets ? 'ASSETS_FIRST' : null,
      assetsRunWorkerFirst: withAssets ? ['/api/*'] : [],
      resolution: {
        bindings: 'plane-resources-unresolved',
        queueConsumers: 'plane-resources-unresolved',
        tailConsumers: 'worker-names-unresolved',
        secretBindings: 'existing-values-required',
      },
    },
    assets:
      withAssets && assetManifestSha256 && assetManifestBytes
        ? {
            binding: 'ASSETS',
            manifest: {
              path: `assets/manifests/${assetManifestSha256}`,
              sha256: assetManifestSha256,
              size: assetManifestBytes.byteLength,
              files: 2,
              htmlHandling: 'auto-trailing-slash',
              notFoundHandling: 'single-page-application',
            },
            objects,
          }
        : null,
    integrity: {
      algorithm: 'openflare-artifact-sha256-v1',
      artifact: hex(`artifact:${workerName}`),
      specification: {
        canonicalization: 'c',
        canonicalJson: 'j',
        preimage: 'p',
        treeRules: 't',
      },
    },
  }

  await mkdir(join(dir, 'bundle'), { recursive: true })
  await writeFile(join(dir, 'bundle', bundleDigest), bundleBytes)
  if (withAssets) {
    await mkdir(join(dir, 'assets', 'objects'), { recursive: true })
    await mkdir(join(dir, 'assets', 'manifests'), { recursive: true })
    for (const file of objectFiles) {
      await writeFile(join(dir, 'assets', 'objects', file.key), file.bytes)
    }
    await writeFile(
      join(dir, 'assets', 'manifests', /** @type {string} */ (assetManifestSha256)),
      /** @type {Buffer} */ (assetManifestBytes)
    )
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))

  const deployment = /** @type {Record<string, unknown>} */ (manifest.deployment)
  const objectBytes = objects.reduce((sum, object) => sum + object.size, 0)
  /** @type {Record<string, unknown>} */
  const summary = {
    ok: true,
    format: 'openflare-artifact',
    schemaVersion: 1,
    artifactDigest: /** @type {Record<string, unknown>} */ (manifest.integrity).artifact,
    worker: { name: workerName, tag: workerTag },
    producer: manifest.producer,
    compatibility: manifest.compatibility,
    mainModule: 'index.js',
    bundle: { digest: bundleDigest, sha256: bundleSha256, size: bundleBytes.byteLength },
    modules: { moduleCount: 1, moduleBytes: 100 },
    deployment: {
      varCount: 2,
      secretBindingCount: 2,
      resourceBindingCount: 1 + (withAssets ? 1 : 0),
      cronCount: 1,
      queueConsumerCount: 1,
      tailConsumerCount: 0,
      streamingTailConsumerCount: 0,
      hasVersionMetadata: false,
      assetsRouting: withAssets ? 'ASSETS_FIRST' : null,
      assetsRunWorkerFirstRuleCount: withAssets ? 1 : 0,
    },
    assets:
      withAssets && assetManifestSha256 && assetManifestBytes
        ? {
            manifestSha256: assetManifestSha256,
            manifestSize: assetManifestBytes.byteLength,
            fileCount: 2,
            objectCount: objects.length,
            objectBytes,
          }
        : null,
  }
  return {
    manifest,
    summary,
    bundleBytes,
    bundleDigest,
    artifactDigest: /** @type {string} */ (/** @type {Record<string, unknown>} */ (manifest.integrity).artifact),
    objectFiles,
    assetManifestBytes,
    assetManifestSha256,
    deployment,
  }
}
