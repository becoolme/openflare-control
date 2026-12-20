import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** @param {Uint8Array | string} bytes */
function hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Canonical JSON (openflare-canonical-json-v1): UTF-8 JSON with no
 * insignificant whitespace and object keys sorted in UTF-16 code-unit order.
 * This is the same rule `of-config/src/canonical.rs` and the control-plane
 * `canonicalJson` implement; the fixture re-implements it deliberately so the
 * plane's real validator remains an independent oracle in integration tests.
 *
 * @param {unknown} value
 * @returns {string}
 */
function canonicalJson(value) {
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite number')
    return JSON.stringify(value)
  }
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object') {
    const object = /** @type {Record<string, unknown>} */ (value)
    const keys = Object.keys(object).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(object[k])}`).join(',')}}`
  }
  throw new Error('unsupported canonical JSON value')
}

const TEXT_TYPES = new Set(['esModule', 'commonJs', 'text', 'json'])
/** @param {Uint8Array | string} bytes */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** @param {{ type: string, name: string, text?: string, dataBase64?: string }} module */
function moduleContent(module) {
  if (TEXT_TYPES.has(module.type)) {
    if (typeof module.text !== 'string') throw new Error(`module ${module.name}: text required`)
    if (module.type === 'json') {
      return Buffer.from(canonicalJson(JSON.parse(module.text)), 'utf8')
    }
    return Buffer.from(module.text, 'utf8')
  }
  if (typeof module.dataBase64 !== 'string' || !module.dataBase64) {
    throw new Error(`module ${module.name}: dataBase64 required`)
  }
  return Buffer.from(module.dataBase64, 'base64')
}

/**
 * Build a real of-version-bundle stored document exactly the way
 * `VersionBundle::from_pack` (and the control-plane mirror) does: module
 * content digests in the canonical manifest, the digest of that manifest as
 * the bundle digest, and the canonical stored document as the payload bytes.
 *
 * @param {{ mainModule: string, modules: readonly { name: string, type: string, text?: string, dataBase64?: string }[], compatibilityDate: string, compatibilityFlags?: readonly string[] }} input
 * @returns {{ digest: string, bytes: Buffer, modules: { name: string, type: string, size: number, sha256: string }[] }}
 */
export function buildRealRuntimeBundle(input) {
  const compatibilityFlags = [...(input.compatibilityFlags ?? [])]
  const modules = [...input.modules].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  )
  if (!modules.some((module) => module.name === input.mainModule)) {
    throw new Error(`mainModule ${input.mainModule} is not among the modules`)
  }
  const seen = new Set()
  const manifestModules = modules.map((module) => {
    if (seen.has(module.name)) throw new Error(`duplicate module name: ${module.name}`)
    seen.add(module.name)
    return { digest: sha256(moduleContent(module)), name: module.name, type: module.type }
  })
  const manifest = {
    compatibilityDate: input.compatibilityDate,
    compatibilityFlags,
    mainModule: input.mainModule,
    modules: manifestModules,
    schemaVersion: 1,
  }
  const digest = sha256(canonicalJson(manifest))
  const stored = {
    compatibilityDate: input.compatibilityDate,
    compatibilityFlags,
    digest,
    mainModule: input.mainModule,
    modules: modules.map((module) => {
      if (TEXT_TYPES.has(module.type)) {
        const text =
          module.type === 'json'
            ? canonicalJson(JSON.parse(/** @type {string} */ (module.text)))
            : module.text
        return { name: module.name, text, type: module.type }
      }
      return { dataBase64: module.dataBase64, name: module.name, type: module.type }
    }),
    schemaVersion: 1,
  }
  const bytes = Buffer.from(canonicalJson(stored), 'utf8')
  // The artifact module table is derived from the verified stored document
  // exactly the way artifact.rs derives it: canonical stored text (or decoded
  // base64) byte sizes and content digests, in stored (name-sorted) order.
  const table = stored.modules.map((module) => {
    const content =
      'text' in module
        ? Buffer.from(/** @type {string} */ (module.text), 'utf8')
        : Buffer.from(/** @type {string} */ (module.dataBase64), 'base64')
    return {
      name: module.name,
      type: module.type,
      size: content.byteLength,
      sha256: sha256(content),
    }
  })
  return { digest, bytes, modules: table }
}

const ZERO_DIGEST = '0'.repeat(64)
const DIGEST_ALGORITHM = 'openflare-artifact-sha256-v1'
const CANONICALIZATION = 'openflare-canonical-json-v1'
const CANONICAL_JSON_SPEC =
  'UTF-8 JSON with no insignificant whitespace; object keys sort by UTF-16 code unit; leaf values use deterministic serde_json encoding'
const PREIMAGE_SPEC =
  'sha256(canonicalJson({"algorithm":"openflare-artifact-sha256-v1","manifest":<manifest.json parsed as JSON with integrity.artifact replaced by 64 ASCII zero characters>,"payloads":[{"path":<relative slash path>,"sha256":<lowercase hex sha256(file bytes)>,"size":<byte length>} sorted ascending by path in UTF-16 order]}))'
const TREE_SPEC =
  'payloads are every regular file except manifest.json; reject extra or missing files, symlinks, non-regular files, absolute paths, backslashes, dot/dotdot segments, duplicate paths, unsafe manifest-referenced paths, and every digest or size mismatch; asset manifest file rows sort ascending by path in byte-wise UTF-8 order and artifact asset object rows sort ascending by sha256'

/**
 * Compute the real schema-v1 artifact digest: the sha256 of the canonical
 * preimage binding the zeroed manifest to every payload file's exact digest.
 *
 * @param {Record<string, unknown>} manifest final manifest object (integrity.artifact is replaced)
 * @param {{ path: string, sha256: string, size: number }[]} payloads every payload file
 * @returns {string}
 */
export function computeArtifactDigest(manifest, payloads) {
  const refs = payloads
    .map((payload) => ({ path: payload.path, sha256: payload.sha256, size: payload.size }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const zeroed = JSON.parse(JSON.stringify(manifest))
  zeroed.integrity = { ...zeroed.integrity, artifact: ZERO_DIGEST }
  const preimage = canonicalJson({ algorithm: DIGEST_ALGORITHM, manifest: zeroed, payloads: refs })
  return sha256(preimage)
}

/**
 * Write a structurally exact, fully self-consistent artifact tree to disk:
 * a real canonical of-version-bundle, real content digests/sizes for every
 * payload, a real canonical plane-format asset manifest (when assets are
 * enabled), and the real schema-v1 integrity digest over the exact byte set.
 * This is a faithful re-implementation of what `of build --format
 * openflare-artifact` emits — the control plane's own validators are the
 * independent oracle that rejects drift in either direction.
 *
 * @param {string} dir empty artifact directory
 * @param {{ withAssets?: boolean, workerName?: string, workerTag?: string | null, customize?: (manifest: Record<string, unknown>) => void }} [options]
 */
export async function writeArtifactFixture(dir, options = {}) {
  const withAssets = options.withAssets === true
  const workerName = options.workerName ?? 'demo-worker'
  const workerTag = options.workerTag ?? null

  const workerSource = [
    '// openflare artifact fixture worker',
    'export default {',
    '  async fetch(request, env, ctx) {',
    "    return new Response('hello from the openflare artifact fixture')",
    '  },',
    '}',
    '',
  ].join('\n')
  const bundle = buildRealRuntimeBundle({
    mainModule: 'index.js',
    modules: [{ name: 'index.js', type: 'esModule', text: workerSource }],
    compatibilityDate: '2026-01-01',
    compatibilityFlags: ['nodejs_compat'],
  })
  const bundleBytes = bundle.bytes
  const bundleDigest = bundle.digest
  const bundleSha256 = hex(bundleBytes)

  /** @type {{ path: string, sha256: string, size: number }[]} */
  const objects = []
  /** @type {{ key: string, bytes: Buffer }[]} */
  const objectFiles = []
  /** @type {Buffer | null} */
  let assetManifestBytes = null
  /** @type {string | null} */
  let assetManifestSha256 = null
  if (withAssets) {
    /** @type {{ path: string, mime: string, bytes: Buffer }[]} */
    const assetFiles = [
      {
        path: '/index.html',
        mime: 'text/html',
        bytes: Buffer.from('<!doctype html><html><body>openflare fixture</body></html>\n'),
      },
      {
        path: '/assets/app.css',
        mime: 'text/css',
        bytes: Buffer.from('body { margin: 0; }\n'),
      },
    ]
    const rows = []
    for (const file of assetFiles) {
      const fileSha256 = hex(file.bytes)
      objectFiles.push({ key: fileSha256, bytes: file.bytes })
      rows.push({
        path: file.path,
        sha256: fileSha256,
        size: file.bytes.byteLength,
        mime: file.mime,
      })
    }
    rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    objectFiles.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    for (const file of objectFiles) {
      objects.push({
        path: `assets/objects/${file.key}`,
        sha256: file.key,
        size: file.bytes.byteLength,
      })
    }
    const manifestDocument = {
      schemaVersion: 1,
      htmlHandling: 'auto-trailing-slash',
      notFoundHandling: 'single-page-application',
      files: rows,
    }
    // The plane requires byte-exact canonical JSON whose file rows sort
    // ascending by path; rows were sorted above in byte-wise order (ASCII).
    assetManifestBytes = Buffer.from(canonicalJson(manifestDocument), 'utf8')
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
      format: 'of-version-bundle',
      schemaVersion: 1,
      digest: bundleDigest,
      path: `bundle/${bundleDigest}`,
      sha256: bundleSha256,
      size: bundleBytes.byteLength,
    },
    modules: bundle.modules,
    deployment: {
      planeApi: 'v1',
      entrypoint: 'index.js',
      vars: { A: 'x', N: 4 },
      secretBindings: ['API_KEY', 'TOKEN'],
      bindings: {
        kv: { CACHE: 'cache-namespace' },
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
      algorithm: DIGEST_ALGORITHM,
      artifact: ZERO_DIGEST,
      specification: {
        canonicalization: CANONICALIZATION,
        canonicalJson: CANONICAL_JSON_SPEC,
        preimage: PREIMAGE_SPEC,
        treeRules: TREE_SPEC,
      },
    },
  }
  if (options.customize) options.customize(manifest)

  // The exact payload byte set is fixed before the digest is computed:
  // every regular file except manifest.json, referenced by real content.
  /** @type {{ path: string, sha256: string, size: number, bytes: Buffer }[]} */
  const payloads = [
    {
      path: `bundle/${bundleDigest}`,
      sha256: bundleSha256,
      size: bundleBytes.byteLength,
      bytes: bundleBytes,
    },
  ]
  if (withAssets && assetManifestSha256 && assetManifestBytes) {
    payloads.push({
      path: `assets/manifests/${assetManifestSha256}`,
      sha256: assetManifestSha256,
      size: assetManifestBytes.byteLength,
      bytes: assetManifestBytes,
    })
    for (const file of objectFiles) {
      payloads.push({
        path: `assets/objects/${file.key}`,
        sha256: file.key,
        size: file.bytes.byteLength,
        bytes: file.bytes,
      })
    }
  }
  manifest.integrity = {
    .../** @type {Record<string, unknown>} */ (manifest.integrity),
    artifact: computeArtifactDigest(manifest, payloads),
  }

  for (const payload of payloads) {
    const fullPath = join(dir, payload.path)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, payload.bytes)
  }
  await writeFile(join(dir, 'manifest.json'), canonicalJson(manifest))

  const deployment = /** @type {Record<string, unknown>} */ (manifest.deployment)
  const deploymentBindings = /** @type {Record<string, unknown>} */ (deployment.bindings)
  const countLogical = () => {
    let count = 0
    for (const key of [
      'kv',
      'r2',
      'd1',
      'queue',
      'sendEmail',
      'ratelimit',
      'service',
      'flagship',
      'analyticsEngine',
    ]) {
      const value = deploymentBindings[key]
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        count += Object.keys(value).length
      }
    }
    for (const key of ['workerLoaders', 'unsafeEvals', 'images', 'browser']) {
      const value = deploymentBindings[key]
      if (Array.isArray(value)) count += value.length
    }
    return count
  }
  const objectBytes = objects.reduce((sum, object) => sum + object.size, 0)
  const moduleBytes = bundle.modules.reduce((sum, module) => sum + module.size, 0)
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
    modules: { moduleCount: bundle.modules.length, moduleBytes },
    deployment: {
      varCount: Object.keys(/** @type {Record<string, unknown>} */ (deployment.vars)).length,
      secretBindingCount: /** @type {string[]} */ (deployment.secretBindings).length,
      resourceBindingCount:
        countLogical() +
        (Array.isArray(deployment.durableObjectBindings)
          ? deployment.durableObjectBindings.length
          : 0) +
        (withAssets ? 1 : 0),
      cronCount: /** @type {unknown[]} */ (deployment.crons).length,
      queueConsumerCount: /** @type {unknown[]} */ (deployment.queueConsumers).length,
      tailConsumerCount: /** @type {unknown[]} */ (deployment.tailConsumers).length,
      streamingTailConsumerCount: /** @type {unknown[]} */ (deployment.streamingTailConsumers)
        .length,
      hasVersionMetadata: deployment.versionMetadata !== null,
      assetsRouting: deployment.assetsRouting,
      assetsRunWorkerFirstRuleCount: /** @type {string[]} */ (deployment.assetsRunWorkerFirst)
        .length,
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
    artifactDigest: /** @type {string} */ (
      /** @type {Record<string, unknown>} */ (manifest.integrity).artifact
    ),
    objectFiles,
    assetManifestBytes,
    assetManifestSha256,
    deployment,
  }
}
