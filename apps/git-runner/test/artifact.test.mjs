import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertVerifySummaryMatchesManifest,
  countLogicalBindingEntries,
  parseArtifactManifest,
  parseArtifactVerifySummary,
  safeArtifactPayloadPath,
} from '../lib/artifact.mjs'

/** @param {string} letter */
const hex = (letter) => letter.repeat(64)

/**
 * Canonical schema-v1 manifest object. Every object is exact-key built in the
 * same shape `of build` emits, so any drift in the reader or the format shows
 * up here first.
 *
 * @param {Record<string, unknown>} [overrides] top-level key replacements
 * @returns {Record<string, any>} exact schema-shaped mutable fixture
 */
export function validManifest(overrides = {}) {
  return {
    format: 'openflare-artifact',
    schemaVersion: 1,
    producer: { tool: 'of', version: '0.2.0', crateVersion: '0.2.0', revision: 'abc123' },
    worker: { name: 'demo-worker', tag: null },
    compatibility: { date: '2026-01-01', flags: ['nodejs_compat'] },
    mainModule: 'index.js',
    bundle: {
      format: 'of-version-bundle',
      schemaVersion: 1,
      digest: hex('b'),
      path: `bundle/${hex('b')}`,
      sha256: hex('c'),
      size: 1234,
    },
    modules: [
      { name: 'index.js', type: 'esModule', size: 100, sha256: hex('d') },
      { name: 'data.bin', type: 'data', size: 24, sha256: hex('e') },
    ],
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
      queueConsumers: [{ queue: 'jobs' }],
      tailConsumers: [],
      streamingTailConsumers: [],
      versionMetadata: null,
      observability: null,
      quotas: null,
      assetsRouting: null,
      assetsRunWorkerFirst: [],
      resolution: {
        bindings: 'plane-resources-unresolved',
        queueConsumers: 'plane-resources-unresolved',
        tailConsumers: 'worker-names-unresolved',
        secretBindings: 'existing-values-required',
      },
    },
    assets: null,
    integrity: {
      algorithm: 'openflare-artifact-sha256-v1',
      artifact: hex('f'),
      specification: {
        canonicalization: 'x',
        canonicalJson: 'y',
        preimage: 'z',
        treeRules: 'w',
      },
    },
    ...overrides,
  }
}

/**
 * Verifier summary matching {@link validManifest} exactly.
 *
 * @param {Record<string, unknown>} [overrides]
 * @returns {Record<string, any>} exact verifier-output-shaped mutable fixture
 */
export function validVerifySummary(overrides = {}) {
  return {
    ok: true,
    format: 'openflare-artifact',
    schemaVersion: 1,
    artifactDigest: hex('f'),
    worker: { name: 'demo-worker', tag: null },
    producer: { tool: 'of', version: '0.2.0', crateVersion: '0.2.0', revision: 'abc123' },
    compatibility: { date: '2026-01-01', flags: ['nodejs_compat'] },
    mainModule: 'index.js',
    bundle: { digest: hex('b'), sha256: hex('c'), size: 1234 },
    modules: { moduleCount: 2, moduleBytes: 124 },
    deployment: {
      varCount: 2,
      secretBindingCount: 2,
      resourceBindingCount: 1,
      cronCount: 1,
      queueConsumerCount: 1,
      tailConsumerCount: 0,
      streamingTailConsumerCount: 0,
      hasVersionMetadata: false,
      assetsRouting: null,
      assetsRunWorkerFirstRuleCount: 0,
    },
    assets: null,
    ...overrides,
  }
}

/** Assets block canonically embedded in a manifest. */
export function validAssetsBlock() {
  return {
    binding: 'ASSETS',
    manifest: {
      path: `assets/manifests/${hex('1')}`,
      sha256: hex('1'),
      size: 500,
      files: 2,
      htmlHandling: 'auto-trailing-slash',
      notFoundHandling: 'single-page-application',
    },
    objects: [
      { path: `assets/objects/${hex('2')}`, sha256: hex('2'), size: 10 },
      { path: `assets/objects/${hex('3')}`, sha256: hex('3'), size: 20 },
    ],
  }
}

/**
 * @param {unknown} input
 * @param {string} messagePattern
 */
function assertManifestInvalid(input, messagePattern) {
  assert.throws(
    () => parseArtifactManifest(input),
    (error) => {
      assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_MANIFEST_INVALID')
      assert.match(/** @type {Error} */ (error).message, new RegExp(messagePattern))
      return true
    }
  )
}

test('valid schema-v1 manifest parses with exact trusted metadata fields', () => {
  const parsed = parseArtifactManifest(validManifest())
  assert.equal(parsed.artifactDigest, hex('f'))
  assert.equal(parsed.workerName, 'demo-worker')
  assert.equal(parsed.workerTag, null)
  assert.equal(parsed.mainModule, 'index.js')
  assert.equal(parsed.bundle.digest, hex('b'))
  assert.equal(parsed.bundle.sha256, hex('c'))
  assert.equal(parsed.bundle.size, 1234)
  assert.equal(parsed.modules.length, 2)
  assert.deepEqual(parsed.deployment.secretBindings, ['API_KEY', 'TOKEN'])
  assert.equal(parsed.producer.tool, 'of')
  assert.equal(parsed.compatibility.date, '2026-01-01')
  assert.deepEqual(parsed.compatibility.flags, ['nodejs_compat'])
  assert.equal(parsed.assets, null)
})

test('manifest with assets parses the exact assets block', () => {
  const parsed = parseArtifactManifest(validManifest({ assets: validAssetsBlock() }))
  assert.equal(parsed.assets?.binding, 'ASSETS')
  assert.equal(parsed.assets?.manifest.sha256, hex('1'))
  assert.equal(parsed.assets?.manifest.files, 2)
  assert.equal(parsed.assets?.objects.length, 2)
  assert.equal(parsed.assets?.objects[0]?.sha256, hex('2'))
})

test('manifest rejects non-schema format, version, and wrong algorithm', () => {
  assertManifestInvalid(validManifest({ format: 'other' }), 'format')
  assertManifestInvalid(validManifest({ schemaVersion: 2 }), 'schemaVersion')
  const badAlgorithm = validManifest()
  badAlgorithm.integrity = {
    .../** @type {Record<string, unknown>} */ (badAlgorithm.integrity),
    algorithm: 'sha256',
  }
  assertManifestInvalid(badAlgorithm, 'algorithm')
})

test('manifest rejects missing and extra top-level keys', () => {
  const missing = validManifest()
  delete (/** @type {Record<string, unknown>} */ (missing).modules)
  assertManifestInvalid(missing, 'exact schema v1 set')
  assertManifestInvalid(validManifest({ extra: true }), 'exact schema v1 set')
})

test('manifest rejects extra keys in nested exact-key objects', () => {
  const nested = validManifest()
  nested.worker = { name: 'demo-worker', tag: null, extra: 1 }
  assertManifestInvalid(nested, 'worker keys')
  const nestedDeployment = validManifest()
  const deployment = /** @type {Record<string, unknown>} */ (nestedDeployment.deployment)
  deployment.extra = 1
  assertManifestInvalid(nestedDeployment, 'deployment keys')
})

test('manifest enforces canonical path/digest binding for bundle and assets', () => {
  const badBundle = validManifest()
  badBundle.bundle = {
    .../** @type {Record<string, unknown>} */ (badBundle.bundle),
    path: 'bundle/other',
  }
  assertManifestInvalid(badBundle, 'bundle.path')

  const assets = validAssetsBlock()
  assets.objects[0] = { ...assets.objects[0], path: 'assets/objects/evil' }
  assertManifestInvalid(validManifest({ assets }), 'does not match its digest')

  const badManifestPath = validAssetsBlock()
  badManifestPath.manifest = { ...badManifestPath.manifest, path: 'x' }
  assertManifestInvalid(validManifest({ assets: badManifestPath }), 'assets.manifest.path')
})

test('manifest rejects non-canonical ordering of secret bindings and asset objects', () => {
  const manifest = validManifest()
  const deployment = /** @type {Record<string, unknown>} */ (manifest.deployment)
  deployment.secretBindings = ['TOKEN', 'API_KEY']
  assertManifestInvalid(manifest, 'secretBindings is not canonically ordered')

  const unorderedAssets = validAssetsBlock()
  unorderedAssets.objects = [unorderedAssets.objects[1], unorderedAssets.objects[0]]
  assertManifestInvalid(
    validManifest({ assets: unorderedAssets }),
    'assets.objects is not canonically ordered'
  )
})

test('manifest rejects logical resolution marker drift', () => {
  const manifest = validManifest()
  const deployment = /** @type {Record<string, unknown>} */ (manifest.deployment)
  deployment.resolution = {
    .../** @type {Record<string, unknown>} */ (deployment.resolution),
    bindings: 'resolved',
  }
  assertManifestInvalid(manifest, 'resolution markers')
})

test('manifest enforces entrypoint equals mainModule and strict scalar shapes', () => {
  const mismatch = validManifest()
  const deployment = /** @type {Record<string, unknown>} */ (mismatch.deployment)
  deployment.entrypoint = 'other.js'
  assertManifestInvalid(mismatch, 'entrypoint')

  const badSize = validManifest()
  badSize.bundle = { .../** @type {Record<string, unknown>} */ (badSize.bundle), size: -1 }
  assertManifestInvalid(badSize, 'size')
  const badHex = validManifest()
  badHex.bundle = {
    .../** @type {Record<string, unknown>} */ (badHex.bundle),
    sha256: 'A'.repeat(64),
  }
  assertManifestInvalid(badHex, 'sha256')
  const badModuleType = validManifest()
  badModuleType.modules = [{ name: 'x', type: 'python', size: 1, sha256: hex('d') }]
  assertManifestInvalid(badModuleType, 'type')
})

test('verifier summary parses the exact successful output contract', () => {
  const summary = parseArtifactVerifySummary(JSON.stringify(validVerifySummary()))
  assert.equal(summary.artifactDigest, hex('f'))
  assert.equal(summary.workerName, 'demo-worker')
  assert.equal(summary.bundle.digest, hex('b'))
  assert.equal(summary.modules.moduleCount, 2)
  assert.equal(summary.deployment.varCount, 2)
  assert.equal(summary.assets, null)
})

test('verifier summary rejects malformed output exactly', () => {
  assert.throws(() => parseArtifactVerifySummary('not json'), /not a single JSON document/)
  assert.throws(
    () => parseArtifactVerifySummary(JSON.stringify(validVerifySummary({ ok: false }))),
    /ok is not true/
  )
  assert.throws(
    () => parseArtifactVerifySummary(JSON.stringify(validVerifySummary({ extra: 1 }))),
    /exact verifier summary set/
  )
  const missing = validVerifySummary()
  delete (/** @type {Record<string, unknown>} */ (missing).artifactDigest)
  assert.throws(() => parseArtifactVerifySummary(JSON.stringify(missing)), /exact verifier summary/)
  const badCount = validVerifySummary()
  badCount.deployment = {
    .../** @type {Record<string, unknown>} */ (badCount.deployment),
    varCount: -1,
  }
  assert.throws(() => parseArtifactVerifySummary(JSON.stringify(badCount)), /varCount/)
})

test('summary and manifest cross-binding accepts the exact match', () => {
  const summary = parseArtifactVerifySummary(JSON.stringify(validVerifySummary()))
  const manifest = parseArtifactManifest(validManifest())
  assertVerifySummaryMatchesManifest(summary, manifest)
})

test('cross-binding rejects any attested field drift', () => {
  const manifest = parseArtifactManifest(validManifest())
  const cases = [
    { artifactDigest: hex('0') },
    { worker: { name: 'other', tag: null } },
    { mainModule: 'other.js' },
    { bundle: { digest: hex('b'), sha256: hex('c'), size: 9999 } },
    { modules: { moduleCount: 3, moduleBytes: 124 } },
    { modules: { moduleCount: 2, moduleBytes: 1 } },
  ]
  for (const patch of cases) {
    const summary = parseArtifactVerifySummary(
      JSON.stringify(validVerifySummary(/** @type {never} */ (patch)))
    )
    assert.throws(() => assertVerifySummaryMatchesManifest(summary, manifest), /does not match/)
  }
  const countDrift = validVerifySummary()
  countDrift.deployment = {
    .../** @type {Record<string, unknown>} */ (countDrift.deployment),
    secretBindingCount: 1,
  }
  const summary = parseArtifactVerifySummary(JSON.stringify(countDrift))
  assert.throws(
    () => assertVerifySummaryMatchesManifest(summary, manifest),
    /deployment.secretBindingCount/
  )
})

test('cross-binding enforces assets presence and totals exactly', () => {
  const manifestWithAssets = parseArtifactManifest(validManifest({ assets: validAssetsBlock() }))
  // Counts are correct for the assets-carrying manifest but the assets
  // projection itself is missing: the presence mismatch must surface.
  const missingAssets = validVerifySummary()
  missingAssets.deployment = {
    .../** @type {Record<string, unknown>} */ (missingAssets.deployment),
    resourceBindingCount: 2,
  }
  const noAssetsSummary = parseArtifactVerifySummary(JSON.stringify(missingAssets))
  assert.throws(
    () => assertVerifySummaryMatchesManifest(noAssetsSummary, manifestWithAssets),
    /assets presence/
  )

  const assetSummary = validVerifySummary({
    assets: {
      manifestSha256: hex('1'),
      manifestSize: 500,
      fileCount: 2,
      objectCount: 2,
      objectBytes: 30,
    },
  })
  assetSummary.deployment = {
    .../** @type {Record<string, unknown>} */ (assetSummary.deployment),
    resourceBindingCount: 2,
  }
  const summary = parseArtifactVerifySummary(JSON.stringify(assetSummary))
  assertVerifySummaryMatchesManifest(summary, manifestWithAssets)

  const drifted = validVerifySummary({
    assets: {
      manifestSha256: hex('1'),
      manifestSize: 500,
      fileCount: 2,
      objectCount: 2,
      objectBytes: 31,
    },
  })
  drifted.deployment = {
    .../** @type {Record<string, unknown>} */ (drifted.deployment),
    resourceBindingCount: 2,
  }
  const driftedSummary = parseArtifactVerifySummary(JSON.stringify(drifted))
  assert.throws(
    () => assertVerifySummaryMatchesManifest(driftedSummary, manifestWithAssets),
    /assets/
  )
})

test('manifest parses optional deployment fields with exact validation', () => {
  const manifest = validManifest()
  const deployment = /** @type {Record<string, any>} */ (manifest.deployment)
  deployment.hostnames = {
    hostnames: ['app.example.com'],
    routeHostnames: ['api.example.com'],
    customDomains: ['www.example.com'],
  }
  deployment.durableObjectBindings = [
    { name: 'COUNTER', className: 'Counter' },
    { name: 'PROVIDED', className: 'ProvidedDO', scriptName: 'do-provider' },
  ]
  deployment.durableObjectMigrations = [
    { tag: 'v1', newSqliteClasses: ['Counter'] },
    { tag: 'v2', newClasses: ['KvCounter'] },
  ]
  deployment.workflows = [
    {
      name: 'order-flow',
      binding: 'ORDER_FLOW',
      className: 'OrderFlow',
      scriptName: 'worker-b',
      limitsSteps: 10,
    },
  ]
  deployment.flagshipApps = [
    { appId: 'checkout', config: JSON.stringify({ appId: 'checkout', flags: {} }) },
  ]
  const parsed = parseArtifactManifest(manifest)
  assert.deepEqual(parsed.deployment.hostnames, deployment.hostnames)
  assert.deepEqual(parsed.deployment.durableObjectBindings, deployment.durableObjectBindings)
  assert.deepEqual(parsed.deployment.durableObjectMigrations, deployment.durableObjectMigrations)
  assert.deepEqual(parsed.deployment.workflows, deployment.workflows)
  assert.deepEqual(parsed.deployment.flagshipApps, deployment.flagshipApps)

  // Omitted optional fields normalize to empty defaults.
  const base = parseArtifactManifest(validManifest())
  assert.deepEqual(base.deployment.hostnames, {
    hostnames: [],
    routeHostnames: [],
    customDomains: [],
  })
  assert.deepEqual(base.deployment.durableObjectBindings, [])
  assert.deepEqual(base.deployment.durableObjectMigrations, [])
  assert.deepEqual(base.deployment.workflows, [])
  assert.deepEqual(base.deployment.flagshipApps, [])

  const summary = validVerifySummary()
  summary.deployment.resourceBindingCount = 3
  assertVerifySummaryMatchesManifest(parseArtifactVerifySummary(JSON.stringify(summary)), parsed)
  const drifted = validVerifySummary()
  assert.throws(
    () =>
      assertVerifySummaryMatchesManifest(
        parseArtifactVerifySummary(JSON.stringify(drifted)),
        parsed
      ),
    /resourceBindingCount/
  )
  // The summary cross-check also rejects drift on optional fields.
  summary.deployment.resourceBindingCount = 2
  assert.throws(
    () =>
      assertVerifySummaryMatchesManifest(
        parseArtifactVerifySummary(JSON.stringify(summary)),
        parsed
      ),
    /resourceBindingCount/
  )
})

test('manifest rejects malformed optional deployment fields and names them', () => {
  const mutate = (/** @type {(deployment: Record<string, any>) => void} */ fn) => {
    const manifest = validManifest()
    fn(/** @type {Record<string, any>} */ (manifest.deployment))
    return manifest
  }
  assertManifestInvalid(
    mutate((d) => {
      d.hostnames = { hostnames: ['Bad.Example.com'], routeHostnames: [], customDomains: [] }
    }),
    'hostnames'
  )
  assertManifestInvalid(
    mutate((d) => {
      d.hostnames = { hostnames: ['app.example.com'], routeHostnames: 'nope', customDomains: [] }
    }),
    'hostnames.routeHostnames'
  )
  assertManifestInvalid(
    mutate((d) => {
      d.durableObjectBindings = [{ name: 'COUNTER', className: 'Counter', extra: 1 }]
    }),
    'durableObjectBindings\\[0\\].*extra'
  )
  assertManifestInvalid(
    mutate((d) => {
      d.durableObjectBindings = [
        { name: 'COUNTER', className: 'Counter' },
        { name: 'COUNTER', className: 'Other' },
      ]
    }),
    'declared more than once'
  )
  assertManifestInvalid(
    mutate((d) => {
      d.durableObjectBindings = [{ name: 'COUNTER', className: 'Counter', scriptName: 'Bad_Name' }]
    }),
    'durableObjectBindings\\[0\\].scriptName'
  )
  assertManifestInvalid(
    mutate((d) => {
      d.durableObjectMigrations = [{ renamedClasses: [{ from: 'A', to: 'B' }] }]
    }),
    'durableObjectMigrations\\[0\\]\\.renamedClasses'
  )
  assertManifestInvalid(
    mutate((d) => {
      d.durableObjectMigrations = [{ newClasses: ['Counter'] }, { newSqliteClasses: ['Counter'] }]
    }),
    'declared more than once'
  )
  assertManifestInvalid(
    mutate((d) => {
      d.workflows = [{ name: 'bad name', binding: 'WF', className: 'OrderFlow' }]
    }),
    'workflows\\[0\\].name'
  )
  assertManifestInvalid(
    mutate((d) => {
      d.workflows = [{ name: 'wf', binding: 'WF', className: 'OrderFlow', limitsSteps: 0 }]
    }),
    'workflows\\[0\\].limitsSteps'
  )
  assertManifestInvalid(
    mutate((d) => {
      d.workflows = [{ name: 'wf', binding: 'WF', className: 'OrderFlow', extra: true }]
    }),
    "workflows\\[0\\].*'extra'"
  )
  assertManifestInvalid(
    mutate((d) => {
      d.flagshipApps = [{ appId: 'checkout', config: 'not json' }]
    }),
    'flagshipApps\\[0\\].config'
  )
  assertManifestInvalid(
    mutate((d) => {
      d.flagshipApps = [
        { appId: 'b', config: JSON.stringify({ appId: 'b', flags: {} }) },
        { appId: 'a', config: JSON.stringify({ appId: 'a', flags: {} }) },
      ]
    }),
    'flagshipApps.*canonically ordered'
  )
})

test('manifest names an unsupported deployment field instead of a generic key error', () => {
  const manifest = validManifest()
  const deployment = /** @type {Record<string, unknown>} */ (manifest.deployment)
  deployment.assetsBasePath = '/assets'
  assertManifestInvalid(validManifest({ deployment }), "unsupported field 'assetsBasePath'")
})

test('logical binding entry counting mirrors the verifier exactly', () => {
  assert.equal(
    countLogicalBindingEntries({
      kv: { A: {}, B: {} },
      r2: { C: {} },
      d1: {},
      queue: {},
      sendEmail: {},
      ratelimit: { R: {} },
      service: { S1: {}, S2: {}, S3: {} },
      analyticsEngine: {},
      workerLoaders: [{}],
      unsafeEvals: [],
      images: [{}],
      browser: [],
    }),
    2 + 1 + 1 + 3 + 1 + 1
  )
  // secretsStore/versionMetadata are not resource bindings.
  assert.equal(countLogicalBindingEntries({ secretsStore: { X: {} } }), 0)
  assert.equal(countLogicalBindingEntries({ flagship: { FLAGS: 'app' } }), 1)
  // Absent families count zero; malformed shapes count zero (the verifier owns semantics).
  assert.equal(countLogicalBindingEntries({}), 0)
})

test('payload paths are fenced against traversal and injection', () => {
  assert.equal(safeArtifactPayloadPath('bundle/abc'), 'bundle/abc')
  for (const bad of [
    '../x',
    'a/../b',
    '/abs',
    'a//b',
    'a\\b',
    'a/./b',
    '',
    `nul\0byte`,
    './x',
    'x/',
  ]) {
    assert.throws(() => safeArtifactPayloadPath(bad), /unsafe/)
  }
})
