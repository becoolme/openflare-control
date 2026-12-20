import { RunnerError } from 'openflare-runner-core'

/**
 * Strict reader-side validation for the openflare-artifact schema v1. This
 * module never trusts the artifact: the trusted `of artifact verify` execution
 * is the admission check, and everything here is defense-in-depth shape
 * enforcement plus the exact cross-binding between the verifier's attested
 * summary and the manifest bytes the runner uses for deployment metadata.
 *
 * The shapes mirror `of-local/src/artifact.rs` exactly (serde camelCase,
 * deny_unknown_fields): every object is exact-keys validated, so schema drift
 * in either direction fails closed instead of silently dropping metadata.
 */

const HEX64 = /^[0-9a-f]{64}$/
const MODULE_TYPES = new Set(['esModule', 'commonJs', 'text', 'json', 'data', 'wasm'])
export const ARTIFACT_FORMAT = 'openflare-artifact'
export const ARTIFACT_SCHEMA_VERSION = 1
export const DIGEST_ALGORITHM = 'openflare-artifact-sha256-v1'
export const BUNDLE_FORMAT = 'of-version-bundle'
export const MAX_MANIFEST_BYTES = 1024 * 1024

/**
 * @typedef {object} ArtifactManifestEntry
 * @property {string} name
 * @property {string} type
 * @property {number} size
 * @property {string} sha256
 */

/**
 * @typedef {object} ParsedArtifactManifest
 * @property {string} artifactDigest integrity.artifact, the schema-v1 tree digest
 * @property {string} workerName
 * @property {string | null} workerTag
 * @property {{ tool: string, version: string, crateVersion: string, revision: string }} producer
 * @property {{ date: string, flags: string[] }} compatibility
 * @property {string} mainModule
 * @property {{ digest: string, path: string, sha256: string, size: number, schemaVersion: number }} bundle
 * @property {ArtifactManifestEntry[]} modules
 * @property {{
 *   planeApi: string,
 *   entrypoint: string,
 *   vars: Record<string, unknown>,
 *   secretBindings: string[],
 *   bindings: Record<string, unknown>,
 *   crons: unknown[],
 *   queueConsumers: unknown[],
 *   tailConsumers: unknown[],
 *   streamingTailConsumers: unknown[],
 *   versionMetadata: string | null,
 *   observability: unknown,
 *   quotas: unknown,
 *   assetsRouting: string | null,
 *   assetsRunWorkerFirst: string[],
 *   hostnames: { hostnames: string[], routeHostnames: string[], customDomains: string[] },
 *   durableObjectBindings: { name: string, className: string, scriptName?: string | null }[],
 *   durableObjectMigrations: Record<string, unknown>[],
 *   workflows: Record<string, unknown>[],
 *   flagshipApps: { appId: string, config: string }[],
 * }} deployment
 * @property {{ binding: string, manifest: { path: string, sha256: string, size: number, files: number, htmlHandling: string, notFoundHandling: string }, objects: { path: string, sha256: string, size: number }[] } | null} assets
 * @property {Record<string, unknown>} raw the exact parsed manifest object
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value */
function isUint(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** @param {unknown} value */
function isHex64(value) {
  return typeof value === 'string' && HEX64.test(value)
}

/**
 * @param {Record<string, unknown>} object
 * @param {readonly string[]} keys exact expected key set
 * @returns {boolean}
 */
function exactKeys(object, keys) {
  const actual = Object.keys(object)
  return actual.length === keys.length && keys.every((key) => key in object)
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isStringArray(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

/**
 * @param {string} detail
 * @returns {never}
 */
function invalid(detail) {
  throw new RunnerError('ARTIFACT_MANIFEST_INVALID', `artifact manifest is invalid: ${detail}`, {
    step: 'artifact',
  })
}

/** @param {unknown} value @param {string} label */
function requireObject(value, label) {
  if (!isPlainObject(value)) invalid(`${label} must be an object`)
  return value
}

/** @param {unknown} value @param {string} label */
function requireString(value, label) {
  if (typeof value !== 'string' || value.length === 0)
    invalid(`${label} must be a non-empty string`)
  return value
}

/** @param {unknown} value @param {string} label */
function requireUint(value, label) {
  if (!isUint(value)) invalid(`${label} must be a non-negative safe integer`)
  return /** @type {number} */ (value)
}

/** @param {unknown} value @param {string} label */
function requireHex64(value, label) {
  if (!isHex64(value)) invalid(`${label} must be lowercase sha256 hex`)
  return /** @type{string} */ (value)
}

const BINDING_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/
const WORKFLOW_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/
const WORKFLOW_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/
const FLAGSHIP_APP_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const PLANE_WORKER_NAME_RE = /^(?=.{1,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/
const REQUIRED_DEPLOYMENT_KEYS = [
  'planeApi',
  'entrypoint',
  'vars',
  'secretBindings',
  'bindings',
  'crons',
  'queueConsumers',
  'tailConsumers',
  'streamingTailConsumers',
  'versionMetadata',
  'observability',
  'quotas',
  'assetsRouting',
  'assetsRunWorkerFirst',
  'resolution',
]
const OPTIONAL_DEPLOYMENT_KEYS = [
  'hostnames',
  'durableObjectBindings',
  'durableObjectMigrations',
  'workflows',
  'flagshipApps',
]

/** @param {unknown} value @returns {value is string} */
function isArtifactHostname(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 253) return false
  const labels = value.split('.')
  if (labels.length < 2) return false
  return labels.every((label) => {
    if (label.length === 0 || label.length > 63) return false
    return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  })
}

/** @param {unknown} raw @returns {{ hostnames: string[], routeHostnames: string[], customDomains: string[] }} */
function parseDeploymentHostnames(raw) {
  const hostnames = requireObject(raw, 'deployment.hostnames')
  if (!exactKeys(hostnames, ['hostnames', 'routeHostnames', 'customDomains'])) {
    invalid('deployment.hostnames keys are invalid')
  }
  const out = {
    hostnames: /** @type {string[]} */ ([]),
    routeHostnames: /** @type {string[]} */ ([]),
    customDomains: /** @type {string[]} */ ([]),
  }
  for (const key of /** @type {const} */ (['hostnames', 'routeHostnames', 'customDomains'])) {
    const list = hostnames[key]
    if (!isStringArray(list)) invalid(`deployment.hostnames.${key} must be a string array`)
    for (const [index, hostname] of list.entries()) {
      if (!isArtifactHostname(hostname)) {
        invalid(
          `deployment.hostnames.${key}[${index}] must be a lowercase FQDN with DNS labels of 1-63 letters, digits, or hyphens`
        )
      }
    }
    out[key] = [...list]
  }
  return out
}

/** @param {unknown} raw */
function parseDeploymentDurableObjectBindings(raw) {
  if (!Array.isArray(raw)) invalid('deployment.durableObjectBindings must be an array')
  if (raw.length > 64) {
    invalid('deployment.durableObjectBindings accepts at most 64 entries')
  }
  /** @type {{ name: string, className: string, scriptName?: string | null }[]} */
  const out = []
  const names = new Set()
  for (const [index, entry] of raw.entries()) {
    const label = `deployment.durableObjectBindings[${index}]`
    const binding = requireObject(entry, label)
    for (const key of Object.keys(binding)) {
      if (!['name', 'className', 'scriptName'].includes(key)) {
        invalid(`${label} has unknown field '${key}'`)
      }
    }
    const name = binding.name
    if (typeof name !== 'string' || !BINDING_NAME_RE.test(name)) {
      invalid(`${label}.name must be a valid binding-name string`)
    }
    const className = binding.className
    if (typeof className !== 'string' || !BINDING_NAME_RE.test(className)) {
      invalid(`${label}.className must be a valid class-name string`)
    }
    if (names.has(name)) {
      invalid(`durable object binding '${name}' is declared more than once`)
    }
    names.add(name)
    /** @type {{ name: string, className: string, scriptName?: string | null }} */
    const normalized = { name, className }
    if (binding.scriptName !== undefined) {
      if (
        binding.scriptName !== null &&
        (typeof binding.scriptName !== 'string' || !PLANE_WORKER_NAME_RE.test(binding.scriptName))
      ) {
        invalid(`${label}.scriptName must be null or a valid worker name`)
      }
      normalized.scriptName = binding.scriptName
    }
    out.push(normalized)
  }
  return out
}

/** @param {unknown} raw */
function parseDeploymentDurableObjectMigrations(raw) {
  if (!Array.isArray(raw)) invalid('deployment.durableObjectMigrations must be an array')
  if (raw.length > 64) {
    invalid('deployment.durableObjectMigrations accepts at most 64 entries')
  }
  const classes = new Set()
  let classCount = 0
  /** @type {Record<string, unknown>[]} */
  const out = []
  for (const [index, entry] of raw.entries()) {
    const label = `deployment.durableObjectMigrations[${index}]`
    const migration = requireObject(entry, label)
    for (const key of Object.keys(migration)) {
      if (
        !['tag', 'newClasses', 'newSqliteClasses', 'renamedClasses', 'deletedClasses'].includes(key)
      ) {
        invalid(`${label} has unknown field '${key}'`)
      }
    }
    if (
      migration.tag !== undefined &&
      migration.tag !== null &&
      typeof migration.tag !== 'string'
    ) {
      invalid(`${label}.tag must be a string`)
    }
    for (const key of ['renamedClasses', 'deletedClasses']) {
      const rows = migration[key]
      if (rows === undefined || rows === null) continue
      if (!Array.isArray(rows)) invalid(`${label}.${key} must be an array`)
      if (rows.length > 0) {
        invalid(
          `deployment durable-object migrations support additive declarations only; ${label}.${key} is refused`
        )
      }
    }
    /** @type {Record<string, unknown>} */
    const normalized = {}
    if (migration.tag !== undefined) normalized.tag = migration.tag
    for (const key of ['newClasses', 'newSqliteClasses']) {
      const rows = migration[key]
      if (rows === undefined || rows === null) continue
      if (!Array.isArray(rows)) invalid(`${label}.${key} must be an array`)
      for (const [classIndex, className] of rows.entries()) {
        if (typeof className !== 'string' || !BINDING_NAME_RE.test(className)) {
          invalid(`${label}.${key}[${classIndex}] must be a class-name string`)
        }
        if (classes.has(className)) {
          invalid(`durable object class '${className}' is declared more than once`)
        }
        classes.add(className)
        classCount += 1
      }
      normalized[key] = [...rows]
    }
    out.push(normalized)
  }
  if (classCount > 64) {
    invalid(
      'deployment.durableObjectMigrations accepts at most 64 durable-object classes per worker'
    )
  }
  return out
}

/** @param {unknown} raw */
function parseDeploymentWorkflows(raw) {
  if (!Array.isArray(raw)) invalid('deployment.workflows must be an array')
  if (raw.length > 32) {
    invalid('deployment.workflows accepts at most 32 workflows per worker')
  }
  const names = new Set()
  const bindings = new Set()
  /** @type {Record<string, unknown>[]} */
  const out = []
  for (const [index, entry] of raw.entries()) {
    const label = `deployment.workflows[${index}]`
    const workflow = requireObject(entry, label)
    for (const key of Object.keys(workflow)) {
      if (
        ![
          'name',
          'binding',
          'className',
          'scriptName',
          'limitsSteps',
          'admissionMode',
          'queueDepthLimit',
        ].includes(key)
      ) {
        invalid(`${label} has unknown field '${key}'`)
      }
    }
    const name = workflow.name
    if (typeof name !== 'string' || !WORKFLOW_NAME_RE.test(name)) {
      invalid(`${label}.name must match [A-Za-z0-9_-]{1,64}`)
    }
    const binding = workflow.binding
    if (typeof binding !== 'string' || !BINDING_NAME_RE.test(binding)) {
      invalid(`${label}.binding must be a binding-name string`)
    }
    const className = workflow.className
    if (typeof className !== 'string' || !WORKFLOW_IDENT_RE.test(className)) {
      invalid(`${label}.className must be a class-name string`)
    }
    if (names.has(name)) invalid(`workflow name '${name}' is declared more than once`)
    if (bindings.has(binding)) invalid(`workflow binding '${binding}' is declared more than once`)
    names.add(name)
    bindings.add(binding)
    /** @type {Record<string, unknown>} */
    const normalized = { name, binding, className }
    if (workflow.scriptName !== undefined && workflow.scriptName !== null) {
      if (
        typeof workflow.scriptName !== 'string' ||
        !PLANE_WORKER_NAME_RE.test(workflow.scriptName)
      ) {
        invalid(`${label}.scriptName must be a valid worker name`)
      }
      normalized.scriptName = workflow.scriptName
    }
    if (workflow.limitsSteps !== undefined && workflow.limitsSteps !== null) {
      if (
        typeof workflow.limitsSteps !== 'number' ||
        !Number.isSafeInteger(workflow.limitsSteps) ||
        workflow.limitsSteps < 1 ||
        workflow.limitsSteps > 100_000
      ) {
        invalid(`${label}.limitsSteps must be an integer within 1..100000`)
      }
      normalized.limitsSteps = workflow.limitsSteps
    }
    if (workflow.admissionMode !== undefined && workflow.admissionMode !== null) {
      if (workflow.admissionMode !== 'reject' && workflow.admissionMode !== 'queue') {
        invalid(`${label}.admissionMode must be 'reject' or 'queue'`)
      }
      normalized.admissionMode = workflow.admissionMode
    }
    if (workflow.queueDepthLimit !== undefined && workflow.queueDepthLimit !== null) {
      if (
        typeof workflow.queueDepthLimit !== 'number' ||
        !Number.isSafeInteger(workflow.queueDepthLimit) ||
        workflow.queueDepthLimit < 1 ||
        workflow.queueDepthLimit > 100_000
      ) {
        invalid(`${label}.queueDepthLimit must be an integer within 1..100000`)
      }
      normalized.queueDepthLimit = workflow.queueDepthLimit
    }
    out.push(normalized)
  }
  return out
}

/** @param {unknown} raw */
function parseDeploymentFlagshipApps(raw) {
  if (!Array.isArray(raw)) invalid('deployment.flagshipApps must be an array')
  if (raw.length > 64) invalid('deployment.flagshipApps accepts at most 64 entries')
  /** @type {{ appId: string, config: string }[]} */
  const out = []
  for (const [index, entry] of raw.entries()) {
    const label = `deployment.flagshipApps[${index}]`
    const app = requireObject(entry, label)
    if (!exactKeys(app, ['appId', 'config'])) invalid(`${label} keys are invalid`)
    const appId = app.appId
    if (typeof appId !== 'string' || !FLAGSHIP_APP_ID_RE.test(appId)) {
      invalid(`${label}.appId must match [A-Za-z0-9_.:-]{1,128}`)
    }
    if (typeof app.config !== 'string') invalid(`${label}.config must be a JSON string`)
    let parsed
    try {
      parsed = JSON.parse(app.config)
    } catch {
      invalid(`${label}.config is not JSON`)
    }
    if (!isPlainObject(parsed)) invalid(`${label}.config must be a JSON object`)
    if (parsed.appId !== appId) invalid(`${label}.config appId mismatch`)
    if (index > 0 && out[index - 1].appId >= appId) {
      invalid('deployment.flagshipApps is not canonically ordered')
    }
    out.push({ appId, config: app.config })
  }
  return out
}

/**
 * Parse and strictly validate manifest.json decoded JSON. Every object shape
 * is exact-keys validated; pass-through deployment metadata (vars/bindings/
 * crons/consumers/observability/quotas) is container-validated only because
 * the trusted verifier already enforced its exact semantics and the plane
 * re-validates it at the resolve/deploy boundaries.
 *
 * @param {unknown} input decoded manifest.json
 * @returns {ParsedArtifactManifest}
 */
export function parseArtifactManifest(input) {
  const root = requireObject(input, 'manifest')
  if (
    !exactKeys(root, [
      'format',
      'schemaVersion',
      'producer',
      'worker',
      'compatibility',
      'mainModule',
      'bundle',
      'modules',
      'deployment',
      'assets',
      'integrity',
    ])
  ) {
    invalid('top-level keys are not the exact schema v1 set')
  }
  if (root.format !== ARTIFACT_FORMAT) invalid('format is not openflare-artifact')
  if (root.schemaVersion !== ARTIFACT_SCHEMA_VERSION) invalid('unsupported schemaVersion')

  const producer = requireObject(root.producer, 'producer')
  if (!exactKeys(producer, ['tool', 'version', 'crateVersion', 'revision'])) {
    invalid('producer keys are invalid')
  }
  for (const key of ['tool', 'version', 'crateVersion', 'revision']) {
    requireString(producer[key], `producer.${key}`)
  }

  const worker = requireObject(root.worker, 'worker')
  if (!exactKeys(worker, ['name', 'tag'])) invalid('worker keys are invalid')
  const workerName = requireString(worker.name, 'worker.name')
  if (worker.tag !== null && typeof worker.tag !== 'string') {
    invalid('worker.tag must be null or a string')
  }

  const compatibility = requireObject(root.compatibility, 'compatibility')
  if (!exactKeys(compatibility, ['date', 'flags'])) invalid('compatibility keys are invalid')
  requireString(compatibility.date, 'compatibility.date')
  if (!isStringArray(compatibility.flags)) invalid('compatibility.flags must be a string array')

  const mainModule = requireString(root.mainModule, 'mainModule')

  const bundle = requireObject(root.bundle, 'bundle')
  if (!exactKeys(bundle, ['format', 'schemaVersion', 'digest', 'path', 'sha256', 'size'])) {
    invalid('bundle keys are invalid')
  }
  if (bundle.format !== BUNDLE_FORMAT) invalid('bundle.format is not of-version-bundle')
  if (!isUint(bundle.schemaVersion)) invalid('bundle.schemaVersion must be an integer')
  const bundleDigest = requireHex64(bundle.digest, 'bundle.digest')
  const bundleSha256 = requireHex64(bundle.sha256, 'bundle.sha256')
  const bundleSize = requireUint(bundle.size, 'bundle.size')
  const bundlePath = requireString(bundle.path, 'bundle.path')
  if (bundlePath !== `bundle/${bundleDigest}`) {
    invalid('bundle.path does not match its digest')
  }

  if (!Array.isArray(root.modules) || root.modules.length < 1) {
    invalid('modules must be a non-empty array')
  }
  /** @type {ArtifactManifestEntry[]} */
  const modules = []
  for (const [index, rawModule] of root.modules.entries()) {
    const module = requireObject(rawModule, `modules[${index}]`)
    if (!exactKeys(module, ['name', 'type', 'size', 'sha256'])) {
      invalid(`modules[${index}] keys are invalid`)
    }
    const name = requireString(module.name, `modules[${index}].name`)
    if (typeof module.type !== 'string' || !MODULE_TYPES.has(module.type)) {
      invalid(`modules[${index}].type is unsupported`)
    }
    modules.push({
      name,
      type: module.type,
      size: requireUint(module.size, `modules[${index}].size`),
      sha256: requireHex64(module.sha256, `modules[${index}].sha256`),
    })
  }

  const deployment = requireObject(root.deployment, 'deployment')
  for (const key of Object.keys(deployment)) {
    if (!REQUIRED_DEPLOYMENT_KEYS.includes(key) && !OPTIONAL_DEPLOYMENT_KEYS.includes(key)) {
      invalid(`deployment keys are invalid: unsupported field '${key}'`)
    }
  }
  for (const key of REQUIRED_DEPLOYMENT_KEYS) {
    if (!(key in deployment)) {
      invalid(`deployment keys are invalid: missing field '${key}'`)
    }
  }
  if (deployment.planeApi !== 'v1') invalid('deployment.planeApi is unsupported')
  const entrypoint = requireString(deployment.entrypoint, 'deployment.entrypoint')
  if (entrypoint !== mainModule) invalid('deployment.entrypoint does not match mainModule')
  if (!isPlainObject(deployment.vars)) invalid('deployment.vars must be an object')
  if (!isStringArray(deployment.secretBindings)) {
    invalid('deployment.secretBindings must be a string array')
  }
  for (const [index, name] of deployment.secretBindings.entries()) {
    if (index > 0 && deployment.secretBindings[index - 1] >= name) {
      invalid('deployment.secretBindings is not canonically ordered')
    }
  }
  if (!isPlainObject(deployment.bindings)) invalid('deployment.bindings must be an object')
  for (const key of ['crons', 'queueConsumers', 'tailConsumers', 'streamingTailConsumers']) {
    if (!Array.isArray(deployment[key])) invalid(`deployment.${key} must be an array`)
  }
  if (deployment.versionMetadata !== null && typeof deployment.versionMetadata !== 'string') {
    invalid('deployment.versionMetadata must be null or a string')
  }
  if (deployment.assetsRouting !== null && typeof deployment.assetsRouting !== 'string') {
    invalid('deployment.assetsRouting must be null or a string')
  }
  if (!isStringArray(deployment.assetsRunWorkerFirst)) {
    invalid('deployment.assetsRunWorkerFirst must be a string array')
  }
  const hostnames =
    deployment.hostnames === undefined
      ? { hostnames: [], routeHostnames: [], customDomains: [] }
      : parseDeploymentHostnames(deployment.hostnames)
  const durableObjectBindings =
    deployment.durableObjectBindings === undefined
      ? []
      : parseDeploymentDurableObjectBindings(deployment.durableObjectBindings)
  const durableObjectMigrations =
    deployment.durableObjectMigrations === undefined
      ? []
      : parseDeploymentDurableObjectMigrations(deployment.durableObjectMigrations)
  const workflows =
    deployment.workflows === undefined ? [] : parseDeploymentWorkflows(deployment.workflows)
  const flagshipApps =
    deployment.flagshipApps === undefined
      ? []
      : parseDeploymentFlagshipApps(deployment.flagshipApps)
  const resolution = requireObject(deployment.resolution, 'deployment.resolution')
  if (!exactKeys(resolution, ['bindings', 'queueConsumers', 'tailConsumers', 'secretBindings'])) {
    invalid('deployment.resolution keys are invalid')
  }
  if (
    resolution.bindings !== 'plane-resources-unresolved' ||
    resolution.queueConsumers !== 'plane-resources-unresolved' ||
    resolution.tailConsumers !== 'worker-names-unresolved' ||
    resolution.secretBindings !== 'existing-values-required'
  ) {
    invalid('deployment resolution markers are not the schema v1 logical markers')
  }

  /** @type {ParsedArtifactManifest['assets']} */
  let assets = null
  if (root.assets !== null) {
    const rawAssets = requireObject(root.assets, 'assets')
    if (!exactKeys(rawAssets, ['binding', 'manifest', 'objects'])) {
      invalid('assets keys are invalid')
    }
    const binding = requireString(rawAssets.binding, 'assets.binding')
    const assetManifest = requireObject(rawAssets.manifest, 'assets.manifest')
    if (
      !exactKeys(assetManifest, [
        'path',
        'sha256',
        'size',
        'files',
        'htmlHandling',
        'notFoundHandling',
      ])
    ) {
      invalid('assets.manifest keys are invalid')
    }
    const manifestSha256 = requireHex64(assetManifest.sha256, 'assets.manifest.sha256')
    const manifestPath = requireString(assetManifest.path, 'assets.manifest.path')
    if (manifestPath !== `assets/manifests/${manifestSha256}`) {
      invalid('assets.manifest.path does not match its digest')
    }
    if (!Array.isArray(rawAssets.objects)) invalid('assets.objects must be an array')
    /** @type {{ path: string, sha256: string, size: number }[]} */
    const objects = []
    for (const [index, rawObject] of rawAssets.objects.entries()) {
      const object = requireObject(rawObject, `assets.objects[${index}]`)
      if (!exactKeys(object, ['path', 'sha256', 'size'])) {
        invalid(`assets.objects[${index}] keys are invalid`)
      }
      const sha256 = requireHex64(object.sha256, `assets.objects[${index}].sha256`)
      const path = requireString(object.path, `assets.objects[${index}].path`)
      if (path !== `assets/objects/${sha256}`) {
        invalid(`assets.objects[${index}].path does not match its digest`)
      }
      if (index > 0 && objects[index - 1].sha256 >= sha256) {
        invalid('assets.objects is not canonically ordered')
      }
      objects.push({
        path,
        sha256,
        size: requireUint(object.size, `assets.objects[${index}].size`),
      })
    }
    assets = {
      binding,
      manifest: {
        path: manifestPath,
        sha256: manifestSha256,
        size: requireUint(assetManifest.size, 'assets.manifest.size'),
        files: requireUint(assetManifest.files, 'assets.manifest.files'),
        htmlHandling: requireString(assetManifest.htmlHandling, 'assets.manifest.htmlHandling'),
        notFoundHandling: requireString(
          assetManifest.notFoundHandling,
          'assets.manifest.notFoundHandling'
        ),
      },
      objects,
    }
  }

  const integrity = requireObject(root.integrity, 'integrity')
  if (!exactKeys(integrity, ['algorithm', 'artifact', 'specification'])) {
    invalid('integrity keys are invalid')
  }
  if (integrity.algorithm !== DIGEST_ALGORITHM) invalid('integrity.algorithm is invalid')
  const artifactDigest = requireHex64(integrity.artifact, 'integrity.artifact')
  const specification = requireObject(integrity.specification, 'integrity.specification')
  if (!exactKeys(specification, ['canonicalization', 'canonicalJson', 'preimage', 'treeRules'])) {
    invalid('integrity.specification keys are invalid')
  }
  for (const key of ['canonicalization', 'canonicalJson', 'preimage', 'treeRules']) {
    requireString(specification[key], `integrity.specification.${key}`)
  }

  return {
    artifactDigest,
    workerName,
    workerTag: /** @type {string | null} */ (worker.tag),
    producer: {
      tool: /** @type {string} */ (producer.tool),
      version: /** @type {string} */ (producer.version),
      crateVersion: /** @type {string} */ (producer.crateVersion),
      revision: /** @type {string} */ (producer.revision),
    },
    compatibility: {
      date: /** @type {string} */ (compatibility.date),
      flags: /** @type {string[]} */ (compatibility.flags),
    },
    mainModule,
    bundle: {
      digest: bundleDigest,
      path: bundlePath,
      sha256: bundleSha256,
      size: bundleSize,
      schemaVersion: /** @type {number} */ (bundle.schemaVersion),
    },
    modules,
    deployment: {
      planeApi: 'v1',
      entrypoint,
      vars: /** @type {Record<string, unknown>} */ (deployment.vars),
      secretBindings: /** @type {string[]} */ (deployment.secretBindings),
      bindings: /** @type {Record<string, unknown>} */ (deployment.bindings),
      crons: /** @type {unknown[]} */ (deployment.crons),
      queueConsumers: /** @type {unknown[]} */ (deployment.queueConsumers),
      tailConsumers: /** @type {unknown[]} */ (deployment.tailConsumers),
      streamingTailConsumers: /** @type {unknown[]} */ (deployment.streamingTailConsumers),
      versionMetadata: /** @type {string | null} */ (deployment.versionMetadata),
      observability: deployment.observability,
      quotas: deployment.quotas,
      assetsRouting: /** @type {string | null} */ (deployment.assetsRouting),
      assetsRunWorkerFirst: /** @type {string[]} */ (deployment.assetsRunWorkerFirst),
      hostnames,
      durableObjectBindings,
      durableObjectMigrations,
      workflows,
      flagshipApps,
    },
    assets,
    raw: root,
  }
}

/**
 * Derive additive Durable Object class declarations from validated artifact
 * migrations, mirroring `parse_plane_do_migrations` in the CLI.
 *
 * @param {Record<string, unknown>[]} migrations
 * @returns {{ className: string, enableSql: boolean }[]}
 */
export function durableObjectClassDeclarations(migrations) {
  /** @type {Map<string, boolean>} */
  const declared = new Map()
  for (const migration of migrations) {
    for (const [key, enableSql] of /** @type {const} */ ([
      ['newClasses', false],
      ['newSqliteClasses', true],
    ])) {
      const rows = migration[key]
      if (!Array.isArray(rows)) continue
      for (const className of rows) {
        if (typeof className === 'string') declared.set(className, enableSql)
      }
    }
  }
  return [...declared.entries()]
    .map(([className, enableSql]) => ({ className, enableSql }))
    .sort((left, right) => (left.className < right.className ? -1 : 1))
}

/**
 * Logical binding entry counter mirroring `count_logical_binding_entries` in
 * the `of` CLI byte-for-byte: the map families count their entries and the
 * capability arrays count their rows.
 *
 * @param {Record<string, unknown>} bindings exact artifact deployment.bindings
 * @returns {number}
 */
export function countLogicalBindingEntries(bindings) {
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
    const value = bindings[key]
    if (isPlainObject(value)) count += Object.keys(value).length
  }
  for (const key of ['workerLoaders', 'unsafeEvals', 'images', 'browser']) {
    const value = bindings[key]
    if (Array.isArray(value)) count += value.length
  }
  return count
}

/**
 * @typedef {object} ArtifactVerifySummary
 * @property {string} artifactDigest
 * @property {string} workerName
 * @property {string | null} workerTag
 * @property {{ tool: string, version: string, crateVersion: string, revision: string }} producer
 * @property {{ date: string, flags: string[] }} compatibility
 * @property {string} mainModule
 * @property {{ digest: string, sha256: string, size: number }} bundle
 * @property {{ moduleCount: number, moduleBytes: number }} modules
 * @property {Record<string, unknown>} deployment counts/routing projection
 * @property {{ manifestSha256: string, manifestSize: number, fileCount: number, objectCount: number, objectBytes: number } | null} assets
 */

/**
 * @param {string} detail
 * @returns {never}
 */
function invalidSummary(detail) {
  throw new RunnerError(
    'ARTIFACT_VERIFY_OUTPUT_INVALID',
    `of artifact verify output is invalid: ${detail}`,
    { step: 'artifact' }
  )
}

/** @param {unknown} value @param {string} label */
function summaryUint(value, label) {
  if (!isUint(value)) invalidSummary(`${label} must be a non-negative safe integer`)
  return /** @type {number} */ (value)
}

/**
 * Parse the exact `--json` stdout of `of artifact verify`. The output must be
 * one complete JSON document with the exact summary key set — anything else
 * means the executed binary is not the verifier contract this runner trusts.
 *
 * @param {string} stdout exact process stdout
 * @returns {ArtifactVerifySummary}
 */
export function parseArtifactVerifySummary(stdout) {
  /** @type {unknown} */
  let decoded
  try {
    decoded = JSON.parse(stdout)
  } catch {
    invalidSummary('stdout is not a single JSON document')
  }
  const root = requireObjectSummary(decoded, 'summary')
  if (
    !exactKeys(root, [
      'ok',
      'format',
      'schemaVersion',
      'artifactDigest',
      'worker',
      'producer',
      'compatibility',
      'mainModule',
      'bundle',
      'modules',
      'deployment',
      'assets',
    ])
  ) {
    invalidSummary('top-level keys are not the exact verifier summary set')
  }
  if (root.ok !== true) invalidSummary('ok is not true')
  if (root.format !== ARTIFACT_FORMAT) invalidSummary('format is not openflare-artifact')
  if (root.schemaVersion !== ARTIFACT_SCHEMA_VERSION) invalidSummary('unsupported schemaVersion')
  const artifactDigest = summaryHex64(root.artifactDigest, 'artifactDigest')

  const worker = requireObjectSummary(root.worker, 'worker')
  if (!exactKeys(worker, ['name', 'tag'])) invalidSummary('worker keys are invalid')
  if (typeof worker.name !== 'string' || worker.name.length === 0) {
    invalidSummary('worker.name must be a non-empty string')
  }
  if (worker.tag !== null && typeof worker.tag !== 'string') {
    invalidSummary('worker.tag must be null or a string')
  }

  const producer = requireObjectSummary(root.producer, 'producer')
  if (!exactKeys(producer, ['tool', 'version', 'crateVersion', 'revision'])) {
    invalidSummary('producer keys are invalid')
  }
  for (const key of ['tool', 'version', 'crateVersion', 'revision']) {
    if (typeof producer[key] !== 'string') invalidSummary(`producer.${key} must be a string`)
  }

  const compatibility = requireObjectSummary(root.compatibility, 'compatibility')
  if (!exactKeys(compatibility, ['date', 'flags'])) {
    invalidSummary('compatibility keys are invalid')
  }
  if (typeof compatibility.date !== 'string') invalidSummary('compatibility.date must be a string')
  if (!isStringArray(compatibility.flags)) {
    invalidSummary('compatibility.flags must be a string array')
  }

  if (typeof root.mainModule !== 'string' || root.mainModule.length === 0) {
    invalidSummary('mainModule must be a non-empty string')
  }

  const bundle = requireObjectSummary(root.bundle, 'bundle')
  if (!exactKeys(bundle, ['digest', 'sha256', 'size'])) invalidSummary('bundle keys are invalid')

  const modules = requireObjectSummary(root.modules, 'modules')
  if (!exactKeys(modules, ['moduleCount', 'moduleBytes'])) {
    invalidSummary('modules keys are invalid')
  }

  const deployment = requireObjectSummary(root.deployment, 'deployment')
  if (
    !exactKeys(deployment, [
      'varCount',
      'secretBindingCount',
      'resourceBindingCount',
      'cronCount',
      'queueConsumerCount',
      'tailConsumerCount',
      'streamingTailConsumerCount',
      'hasVersionMetadata',
      'assetsRouting',
      'assetsRunWorkerFirstRuleCount',
    ])
  ) {
    invalidSummary('deployment keys are invalid')
  }
  for (const key of [
    'varCount',
    'secretBindingCount',
    'resourceBindingCount',
    'cronCount',
    'queueConsumerCount',
    'tailConsumerCount',
    'streamingTailConsumerCount',
    'assetsRunWorkerFirstRuleCount',
  ]) {
    summaryUint(deployment[key], `deployment.${key}`)
  }
  if (typeof deployment.hasVersionMetadata !== 'boolean') {
    invalidSummary('deployment.hasVersionMetadata must be a boolean')
  }
  if (deployment.assetsRouting !== null && typeof deployment.assetsRouting !== 'string') {
    invalidSummary('deployment.assetsRouting must be null or a string')
  }

  /** @type {ArtifactVerifySummary['assets']} */
  let assets = null
  if (root.assets !== null) {
    const rawAssets = requireObjectSummary(root.assets, 'assets')
    if (
      !exactKeys(rawAssets, [
        'manifestSha256',
        'manifestSize',
        'fileCount',
        'objectCount',
        'objectBytes',
      ])
    ) {
      invalidSummary('assets keys are invalid')
    }
    assets = {
      manifestSha256: summaryHex64(rawAssets.manifestSha256, 'assets.manifestSha256'),
      manifestSize: summaryUint(rawAssets.manifestSize, 'assets.manifestSize'),
      fileCount: summaryUint(rawAssets.fileCount, 'assets.fileCount'),
      objectCount: summaryUint(rawAssets.objectCount, 'assets.objectCount'),
      objectBytes: summaryUint(rawAssets.objectBytes, 'assets.objectBytes'),
    }
  }

  return {
    artifactDigest,
    workerName: /** @type {string} */ (worker.name),
    workerTag: /** @type {string | null} */ (worker.tag),
    producer: {
      tool: /** @type {string} */ (producer.tool),
      version: /** @type {string} */ (producer.version),
      crateVersion: /** @type {string} */ (producer.crateVersion),
      revision: /** @type {string} */ (producer.revision),
    },
    compatibility: {
      date: /** @type {string} */ (compatibility.date),
      flags: /** @type {string[]} */ (compatibility.flags),
    },
    mainModule: root.mainModule,
    bundle: {
      digest: summaryHex64(bundle.digest, 'bundle.digest'),
      sha256: summaryHex64(bundle.sha256, 'bundle.sha256'),
      size: summaryUint(bundle.size, 'bundle.size'),
    },
    modules: {
      moduleCount: summaryUint(modules.moduleCount, 'modules.moduleCount'),
      moduleBytes: summaryUint(modules.moduleBytes, 'modules.moduleBytes'),
    },
    deployment: /** @type {Record<string, unknown>} */ (deployment),
    assets,
  }
}

/** @param {unknown} value @param {string} label */
function requireObjectSummary(value, label) {
  if (!isPlainObject(value)) invalidSummary(`${label} must be an object`)
  return value
}

/** @param {unknown} value @param {string} label */
function summaryHex64(value, label) {
  if (!isHex64(value)) invalidSummary(`${label} must be lowercase sha256 hex`)
  return /** @type {string} */ (value)
}

/**
 * @param {string} detail
 * @returns {never}
 */
function mismatch(detail) {
  throw new RunnerError(
    'ARTIFACT_VERIFY_OUTPUT_INVALID',
    `of artifact verify summary does not match the manifest: ${detail}`,
    { step: 'artifact' }
  )
}

/**
 * Cross-bind the verifier-attested summary and the parsed manifest exactly.
 * The summary is the trusted attestation; the manifest supplies deployment
 * metadata. Any disagreement means the artifact directory changed under the
 * verifier or the binary is not the contract — fail closed either way.
 *
 * @param {ArtifactVerifySummary} summary
 * @param {ParsedArtifactManifest} manifest
 */
export function assertVerifySummaryMatchesManifest(summary, manifest) {
  if (summary.artifactDigest !== manifest.artifactDigest) mismatch('artifactDigest')
  if (summary.workerName !== manifest.workerName) mismatch('worker.name')
  if (summary.workerTag !== manifest.workerTag) mismatch('worker.tag')
  if (summary.mainModule !== manifest.mainModule) mismatch('mainModule')
  if (
    summary.producer.tool !== manifest.producer.tool ||
    summary.producer.version !== manifest.producer.version ||
    summary.producer.crateVersion !== manifest.producer.crateVersion ||
    summary.producer.revision !== manifest.producer.revision
  ) {
    mismatch('producer')
  }
  if (
    summary.compatibility.date !== manifest.compatibility.date ||
    JSON.stringify(summary.compatibility.flags) !== JSON.stringify(manifest.compatibility.flags)
  ) {
    mismatch('compatibility')
  }
  if (
    summary.bundle.digest !== manifest.bundle.digest ||
    summary.bundle.sha256 !== manifest.bundle.sha256 ||
    summary.bundle.size !== manifest.bundle.size
  ) {
    mismatch('bundle')
  }
  const moduleBytes = manifest.modules.reduce((sum, module) => sum + module.size, 0)
  if (
    summary.modules.moduleCount !== manifest.modules.length ||
    summary.modules.moduleBytes !== moduleBytes
  ) {
    mismatch('modules')
  }

  const deployment = summary.deployment
  const counts = {
    varCount: Object.keys(manifest.deployment.vars).length,
    secretBindingCount: manifest.deployment.secretBindings.length,
    resourceBindingCount:
      countLogicalBindingEntries(manifest.deployment.bindings) +
      manifest.deployment.durableObjectBindings.length +
      (manifest.assets ? 1 : 0),
    cronCount: manifest.deployment.crons.length,
    queueConsumerCount: manifest.deployment.queueConsumers.length,
    tailConsumerCount: manifest.deployment.tailConsumers.length,
    streamingTailConsumerCount: manifest.deployment.streamingTailConsumers.length,
    assetsRunWorkerFirstRuleCount: manifest.deployment.assetsRunWorkerFirst.length,
  }
  for (const [key, expected] of Object.entries(counts)) {
    if (deployment[key] !== expected) mismatch(`deployment.${key}`)
  }
  if (deployment.hasVersionMetadata !== (manifest.deployment.versionMetadata !== null)) {
    mismatch('deployment.hasVersionMetadata')
  }
  if (deployment.assetsRouting !== manifest.deployment.assetsRouting) {
    mismatch('deployment.assetsRouting')
  }

  if (manifest.assets === null) {
    if (summary.assets !== null) mismatch('assets presence')
  } else {
    if (summary.assets === null) mismatch('assets presence')
    const objectBytes = manifest.assets.objects.reduce((sum, object) => sum + object.size, 0)
    if (
      summary.assets?.manifestSha256 !== manifest.assets.manifest.sha256 ||
      summary.assets.manifestSize !== manifest.assets.manifest.size ||
      summary.assets.fileCount !== manifest.assets.manifest.files ||
      summary.assets.objectCount !== manifest.assets.objects.length ||
      summary.assets.objectBytes !== objectBytes
    ) {
      mismatch('assets')
    }
  }
}

/**
 * Validate a manifest-declared payload path before any filesystem use. The
 * trusted verifier already enforced the exact tree; this is the runner's own
 * path-injection fence so a manifest can never redirect reads outside the
 * artifact directory.
 *
 * @param {string} path manifest-declared relative path
 * @returns {string} the same path, proven safe
 */
export function safeArtifactPayloadPath(path) {
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    path.length > 1024 ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    path.split('/').some((segment) => segment.length === 0 || segment === '.' || segment === '..')
  ) {
    throw new RunnerError('ARTIFACT_PAYLOAD_INVALID', 'artifact payload path is unsafe', {
      step: 'upload',
    })
  }
  return path
}
