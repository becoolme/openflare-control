// Regression coverage for the multi-platform release pipeline:
//   - platform build evidence and per-platform digest comments
//   - final image-digests.txt assembly (still parseable by legacy clients)
//   - manifest-list platform verification
//   - workflow guardrails that prevent a single-platform tag overwrite
//
//   node --test scripts/test/multiarch-release.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  RELEASE_LEGS,
  RELEASE_PLATFORMS,
  assembleManifestRecords,
  createLegManifests,
  formatImageStringRecord,
  formatPlatformDigestComment,
  formatSinglePlatformArtifact,
  isMissingManifestError,
  main as multiarchMain,
  parsePlatformDigestComments,
  parseSinglePlatformArtifact,
  resolvePlatformManifest,
  verifyManifestPlatforms,
} from '../lib/multiarch-release.mjs'
import {
  parseReleaseImageDigestRecord as parseUpdaterDigestRecord,
  parseReleasePlatformDigests as parseUpdaterPlatformDigests,
} from '../../apps/updater/lib/releaseImageDigests.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const hex = (seed) => createHash('sha256').update(String(seed)).digest('hex')

const images = [
  'openflare-host',
  'openflare-provider',
  'openflare-sql',
  'openflare-cell-controller',
  'openflare-container-agent',
  'openflare-plane',
  'openflare-console',
  'openflare-updater',
  'openflare-git-builder',
  'openflare-git-runner',
  'openflare-cell-router',
  'openflare-backup-runner',
  'openflare-build-runner',
]

function partsFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-manifest-parts-'))
  mkdirSync(dir, { recursive: true })
  let index = 0
  for (const leg of RELEASE_LEGS) {
    const legImages =
      leg === 'cells' ? images.slice(0, 5) : [images[5 + RELEASE_LEGS.indexOf(leg) - 1]]
    const platformComments = []
    const indexLines = []
    for (const image of legImages) {
      const platformRecords = {}
      for (const platform of RELEASE_PLATFORMS) {
        platformRecords[platform] = {
          manifest: `sha256:${hex(`${platform}${image}manifest`)}`,
          config: `sha256:${hex(`${platform}${image}config`)}`,
        }
        platformComments.push(
          formatPlatformDigestComment(
            platform,
            image,
            platformRecords[platform].manifest,
            platformRecords[platform].config
          )
        )
      }
      index += 1
      indexLines.push(`IMAGE ghcr.io/becoolme/${image}@sha256:${hex(`index${image}${index}`)}`)
    }
    writeFileSync(
      join(dir, `${leg}.txt`),
      `${platformComments.join('\n')}\n${indexLines.join('\n')}\n`
    )
  }
  return dir
}

test('platform build evidence round-trips and is strict about its platform header', () => {
  const text = formatSinglePlatformArtifact('linux/amd64', [
    {
      repository: 'ghcr.io/becoolme/openflare-plane',
      manifest: `sha256:${hex('manifest')}`,
      config: `sha256:${hex('config')}`,
    },
  ])
  assert.match(text, /^# platform: linux\/amd64$/m)
  assert.deepEqual(parseSinglePlatformArtifact(text, 'linux/amd64'), [
    {
      platform: 'linux/amd64',
      repository: 'ghcr.io/becoolme/openflare-plane',
      image: 'openflare-plane',
      manifest: `sha256:${hex('manifest')}`,
      config: `sha256:${hex('config')}`,
    },
  ])
  assert.throws(() => parseSinglePlatformArtifact(text, 'linux/arm64'), /not labelled linux\/arm64/)
  assert.throws(
    () => parseSinglePlatformArtifact('# platform: linux/amd64\nIMAGE nope\n', 'linux/amd64'),
    /malformed platform build evidence line/
  )
})

test('the assembled record keeps the legacy digest format and adds platform comments', () => {
  const parts = partsFixture()
  const {
    images: assembled,
    registry,
    tag,
  } = assembleManifestRecords(parts, {
    registry: 'ghcr.io/becoolme',
    tag: 'v1.2.3',
  })
  const text = formatImageStringRecord({
    tag,
    registry,
    commit: 'a'.repeat(40),
    images: assembled,
    platforms: RELEASE_PLATFORMS,
  })
  const digestLines = text.split('\n').filter((line) => line && !line.startsWith('#'))
  assert.equal(digestLines.length, 13, 'legacy digest-line inventory must stay exactly thirteen')
  for (const line of digestLines) {
    assert.match(line, /^ghcr\.io\/becoolme\/openflare-[a-z0-9-]+@sha256:[0-9a-f]{64}$/)
  }
  assert.match(text, /^# platforms: linux\/amd64,linux\/arm64$/m)
  assert.match(text, /^# commit: a{40}$/m)
  const parsed = parsePlatformDigestComments(text)
  assert.deepEqual(parsed.platforms, [...RELEASE_PLATFORMS])
  assert.equal(parsed.entries.size, 13)
  for (const name of images) {
    assert.ok(parsed.entries.get(name)?.get('linux/amd64'), `missing amd64 record for ${name}`)
    assert.ok(parsed.entries.get(name)?.get('linux/arm64'), `missing arm64 record for ${name}`)
  }
})

test('the updater parses the assembled record for both index and platform digests', () => {
  const parts = partsFixture()
  const {
    images: assembled,
    registry,
    tag,
  } = assembleManifestRecords(parts, {
    registry: 'ghcr.io/becoolme',
    tag: 'v1.2.3',
  })
  const text = formatImageStringRecord({
    tag,
    registry,
    commit: 'b'.repeat(40),
    images: assembled,
    platforms: RELEASE_PLATFORMS,
  })
  const indexEntries = parseUpdaterDigestRecord(text)
  const platform = parseUpdaterPlatformDigests(text)
  assert.equal(indexEntries.size, 13)
  assert.deepEqual(platform.platforms, [...RELEASE_PLATFORMS])
  for (const name of images) {
    assert.equal(indexEntries.get(name), assembled.find((image) => image.name === name).index)
    assert.ok(platform.entries.get(name)?.get('linux/arm64'))
  }
})

const OCI_INDEX = 'application/vnd.oci.image.index.v1+json'
const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json'
const planeRepository = 'ghcr.io/becoolme/openflare-plane'

function platformDescriptor(platform, digest) {
  const [os, architecture] = platform.split('/')
  return { mediaType: OCI_MANIFEST, digest, size: 1, platform: { os, architecture } }
}

function attestationDescriptor(seed, subject) {
  return {
    mediaType: OCI_MANIFEST,
    digest: `sha256:${hex(`attestation-${seed}`)}`,
    size: 1,
    platform: { os: 'unknown', architecture: 'unknown' },
    annotations: {
      'vnd.docker.reference.digest': subject,
      'vnd.docker.reference.type': 'attestation-manifest',
    },
  }
}

// A fake registry for `docker buildx imagetools`. Each platform build was
// pushed by digest as a BuildKit single-platform index (image manifest plus
// attestation manifest), exactly what `--provenance/--sbom` produce.
function fakeRegistry({ tagged = null, seed = 'run' } = {}) {
  const blobs = new Map()
  const tags = new Map()
  const calls = []
  const pushed = {}
  const images = {}
  for (const platform of RELEASE_PLATFORMS) {
    const image = `sha256:${hex(`${seed}-${platform}-image`)}`
    const config = `sha256:${hex(`${seed}-${platform}-config`)}`
    const buildIndex = `sha256:${hex(`${seed}-${platform}-build-index`)}`
    blobs.set(image, { mediaType: OCI_MANIFEST, config: { digest: config } })
    blobs.set(buildIndex, {
      mediaType: OCI_INDEX,
      manifests: [
        platformDescriptor(platform, image),
        attestationDescriptor(`${seed}-${platform}`, image),
      ],
    })
    pushed[platform] = { reference: buildIndex, config }
    images[platform] = image
  }
  const indexFor = (sources) => {
    const manifests = sources.flatMap((digest) => blobs.get(digest).manifests ?? [])
    const digest = `sha256:${hex(JSON.stringify(manifests))}`
    blobs.set(digest, { mediaType: OCI_INDEX, manifests })
    return digest
  }
  if (tagged) tags.set(`${planeRepository}:v1.2.3`, indexFor(tagged(pushed)))
  // Publish an index made of arbitrary image manifests under the tag.
  const publish = (manifests) => {
    const digest = `sha256:${hex(JSON.stringify(manifests))}`
    blobs.set(digest, { mediaType: OCI_INDEX, manifests })
    tags.set(`${planeRepository}:v1.2.3`, digest)
  }
  const resolve = (reference) => {
    if (tags.has(reference)) return tags.get(reference)
    const at = reference.lastIndexOf('@')
    return at >= 0 && blobs.has(reference.slice(at + 1)) ? reference.slice(at + 1) : null
  }
  const notFound = (reference) => {
    const error = new Error(`Command failed: docker buildx imagetools inspect ${reference} --raw`)
    error.stderr = `ERROR: ${reference}: not found\n`
    return error
  }
  const execFile = (command, args) => {
    calls.push({ command, args })
    assert.equal(command, 'docker')
    const [, , action] = args
    if (action === 'create') {
      const target = args[4]
      tags.set(
        target,
        indexFor(args.slice(5).map((reference) => reference.slice(reference.lastIndexOf('@') + 1)))
      )
      return ''
    }
    const reference = args[3]
    const digest = resolve(reference)
    if (!digest) throw notFound(reference)
    if (args.includes('--raw')) return JSON.stringify(blobs.get(digest))
    if (args.includes('--format')) return `${digest}\n`
    throw new Error(`unexpected docker call: ${args.join(' ')}`)
  }
  return { execFile, calls, pushed, images, tags, publish }
}

function writePlatformParts(parts, pushed) {
  mkdirSync(parts, { recursive: true })
  for (const platform of RELEASE_PLATFORMS) {
    const arch = platform === 'linux/amd64' ? 'amd64' : 'arm64'
    writeFileSync(
      join(parts, `plane-${arch}.txt`),
      formatSinglePlatformArtifact(platform, [
        {
          repository: planeRepository,
          manifest: pushed[platform].reference,
          config: pushed[platform].config,
        },
      ])
    )
  }
}

function runLegManifests(registry) {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-create-manifest-'))
  const parts = join(dir, 'parts')
  const out = join(dir, 'out')
  writePlatformParts(parts, registry.pushed)
  const logs = []
  createLegManifests({
    leg: 'plane',
    tag: 'v1.2.3',
    partsDir: parts,
    outDir: out,
    execFile: registry.execFile,
    log: (message) => logs.push(message),
  })
  return { text: readFileSync(join(out, 'plane.txt'), 'utf8'), logs }
}

test('manifest creation combines both platforms when the release tag is absent', () => {
  const registry = fakeRegistry()
  const { text } = runLegManifests(registry)
  const create = registry.calls.find((call) => call.args.includes('create'))
  assert.ok(create, 'imagetools create was not invoked')
  assert.deepEqual(create.args, [
    'buildx',
    'imagetools',
    'create',
    '-t',
    `${planeRepository}:v1.2.3`,
    `${planeRepository}@${registry.pushed['linux/amd64'].reference}`,
    `${planeRepository}@${registry.pushed['linux/arm64'].reference}`,
  ])
  const index = registry.tags.get(`${planeRepository}:v1.2.3`)
  assert.match(text, new RegExp(`^IMAGE ${planeRepository}@${index}$`, 'm'))
  // The recorded platform manifest is the image manifest inside the published
  // list (what Docker selects), not the attestation-carrying build index.
  for (const platform of RELEASE_PLATFORMS) {
    assert.ok(
      text.includes(
        formatPlatformDigestComment(
          platform,
          'openflare-plane',
          registry.images[platform],
          registry.pushed[platform].config
        )
      ),
      `missing ${platform} platform record`
    )
  }
})

test('manifest creation is a no-op when the release tag already holds the same platforms', () => {
  const registry = fakeRegistry({
    tagged: (pushed) => RELEASE_PLATFORMS.map((platform) => pushed[platform].reference),
  })
  const before = registry.tags.get(`${planeRepository}:v1.2.3`)
  const { text, logs } = runLegManifests(registry)
  assert.equal(
    registry.calls.some((call) => call.args.includes('create')),
    false,
    'an identical re-run must not rewrite the published tag'
  )
  assert.equal(registry.tags.get(`${planeRepository}:v1.2.3`), before)
  assert.match(text, new RegExp(`^IMAGE ${planeRepository}@${before}$`, 'm'))
  assert.match(logs.join('\n'), /leaving the published tag unchanged/)
})

test('manifest creation refuses to retag a release whose platforms differ', () => {
  // An earlier run published the tag; this re-run rebuilt every platform and
  // got different, non-reproducible digests.
  const earlier = fakeRegistry({ seed: 'first-run' })
  const registry = fakeRegistry({ seed: 'second-run' })
  registry.publish(
    RELEASE_PLATFORMS.map((platform) => platformDescriptor(platform, earlier.images[platform]))
  )
  const before = registry.tags.get(`${planeRepository}:v1.2.3`)
  assert.throws(
    () => runLegManifests(registry),
    /refusing to retag ghcr\.io\/becoolme\/openflare-plane:v1\.2\.3: .*never moved/
  )
  assert.equal(
    registry.calls.some((call) => call.args.includes('create')),
    false,
    'a differing re-run must never re-point the release tag'
  )
  assert.equal(registry.tags.get(`${planeRepository}:v1.2.3`), before)

  // Only one platform differing is still a different release.
  const partial = fakeRegistry({ seed: 'partial-run' })
  partial.publish([
    platformDescriptor('linux/amd64', partial.images['linux/amd64']),
    platformDescriptor('linux/arm64', earlier.images['linux/arm64']),
  ])
  assert.throws(() => runLegManifests(partial), /refusing to retag/)

  // A published tag that is a single image manifest (or lacks a platform) is
  // also a mismatch, never something to overwrite.
  const single = fakeRegistry({
    tagged: (pushed) => [pushed['linux/amd64'].reference],
  })
  assert.throws(() => runLegManifests(single), /refusing to retag/)
  assert.equal(
    single.calls.some((call) => call.args.includes('create')),
    false
  )
})

test('manifest creation fails closed on registry errors and evidence mismatches', () => {
  // An inspect failure other than "not found" is not proof of absence.
  const denied = fakeRegistry()
  const deniedExec = (command, args) => {
    if (args[3] === `${planeRepository}:v1.2.3`) {
      const error = new Error('Command failed')
      error.stderr = 'ERROR: unexpected status from HEAD request: 403 Forbidden\n'
      throw error
    }
    return denied.execFile(command, args)
  }
  assert.throws(
    () => runLegManifests({ ...denied, execFile: deniedExec }),
    /unable to inspect .*403 Forbidden/
  )
  assert.equal(
    denied.calls.some((call) => call.args.includes('create')),
    false
  )

  // The pushed build's config digest must match the signed build evidence.
  const mismatched = fakeRegistry()
  mismatched.pushed['linux/arm64'] = {
    ...mismatched.pushed['linux/arm64'],
    config: `sha256:${hex('tampered-config')}`,
  }
  assert.throws(() => runLegManifests(mismatched), /but the build evidence records/)
})

test('platform manifest resolution accepts plain manifests and rejects mixed indexes', () => {
  const image = `sha256:${hex('plain-image')}`
  const config = `sha256:${hex('plain-config')}`
  const plain = () => JSON.stringify({ mediaType: OCI_MANIFEST, config: { digest: config } })
  assert.deepEqual(
    resolvePlatformManifest(`${planeRepository}@${image}`, 'linux/arm64', { execFile: plain }),
    { manifest: image, config }
  )
  const mixed = () =>
    JSON.stringify({
      mediaType: OCI_INDEX,
      manifests: [
        platformDescriptor('linux/amd64', `sha256:${hex('a')}`),
        platformDescriptor('linux/arm64', `sha256:${hex('b')}`),
      ],
    })
  assert.throws(
    () =>
      resolvePlatformManifest(`${planeRepository}@${image}`, 'linux/arm64', { execFile: mixed }),
    /must hold exactly one linux\/arm64 image manifest/
  )
  assert.equal(isMissingManifestError({ message: 'x', stderr: 'ERROR: repo:tag: not found' }), true)
  assert.equal(isMissingManifestError({ message: 'MANIFEST_UNKNOWN: manifest unknown' }), true)
  assert.equal(isMissingManifestError({ message: 'x', stderr: '401 Unauthorized' }), false)
})

test('assembly fails closed when a platform or image is missing', () => {
  const parts = partsFixture()
  const plane = join(parts, 'plane.txt')
  writeFileSync(
    plane,
    readFileSync(plane, 'utf8')
      .split('\n')
      .filter((line) => !line.startsWith('# platform-digest: linux/arm64'))
      .join('\n')
  )
  assert.throws(
    () => assembleManifestRecords(parts, { registry: 'ghcr.io/becoolme', tag: 'v1.2.3' }),
    /missing linux\/arm64/
  )
})

test('manifest verification requires both supported platforms', () => {
  const inspect = (manifest) =>
    verifyManifestPlatforms('ghcr.io/becoolme/openflare-plane:v1', {
      execFile: () =>
        JSON.stringify({
          manifests: manifest.map((platform) => ({
            platform: { os: platform.split('/')[0], architecture: platform.split('/')[1] },
          })),
        }),
    })
  assert.deepEqual(inspect(['linux/amd64', 'linux/arm64']), ['linux/amd64', 'linux/arm64'])
  assert.throws(() => inspect(['linux/amd64']), /does not expose linux\/arm64/)
})

test('the release workflow builds native platforms and never tags a single-platform build', () => {
  const doc = parseYaml(
    readFileSync(join(root, '.github', 'workflows', 'release-images.yml'), 'utf8')
  )
  const entries = doc.jobs.images.strategy.matrix.include
  for (const platform of RELEASE_PLATFORMS) {
    const arch = platform === 'linux/amd64' ? 'amd64' : 'arm64'
    assert.ok(
      entries.some((entry) => entry.platform === platform && entry.arch === arch),
      `missing native build legs for ${platform}`
    )
  }
  assert.ok(
    entries.some(
      (entry) => entry.platform === 'linux/arm64' && entry.runner === 'ubuntu-24.04-arm'
    ),
    'arm64 builds must run on the native arm runner'
  )
  const imageSteps = doc.jobs.images.steps.map((step) => step.run ?? '').join('\n')
  assert.match(imageSteps, /push-by-digest=true/)
  assert.doesNotMatch(
    imageSteps,
    /\s-t\s+"?\$\{OF_REGISTRY\}/,
    'platform build must not write a tag'
  )
  assert.match(imageSteps, /cosign sign --yes/)
  assert.equal(doc.jobs.images.permissions['id-token'], 'write')

  const manifestSteps = doc.jobs.manifests.steps.map((step) => step.run ?? '').join('\n')
  assert.match(manifestSteps, /multiarch-release\.mjs manifest/)
  assert.match(manifestSteps, /imagetools|multiarch-release\.mjs manifest/)
  assert.match(manifestSteps, /cosign sign --yes/)
  assert.equal(doc.jobs.manifests.permissions['id-token'], 'write')

  const prepare = doc.jobs.prepare.steps.map((step) => step.run ?? '').join('\n')
  assert.match(prepare, /unsupported platform set/)
  assert.match(prepare, /requires exactly linux\/amd64,linux\/arm64/)

  assert.ok(doc.jobs['verify-multiplatform'], 'post-build multi-platform verification job missing')
  assert.ok(
    doc.jobs['verify-multiplatform'].strategy.matrix.include.some(
      (entry) => entry.runner === 'ubuntu-24.04-arm'
    ),
    'multi-platform verification must include a native arm64 pull/start'
  )
  assert.ok(
    doc.jobs['release-assets'].needs.includes('verify-multiplatform'),
    'release assets must wait for the multi-platform verification'
  )
  for (const [name, job] of Object.entries(doc.jobs)) {
    for (const step of job.steps ?? []) {
      // `${matrix.x}` inside a run script is a bash bad substitution, not an
      // Actions expression; matrix values must reach bash through env.
      assert.doesNotMatch(
        step.run ?? '',
        /(?<!\$\{)\$\{matrix\./,
        `${name} uses \${matrix.*} in bash`
      )
    }
  }
  assert.equal(
    doc.concurrency?.['cancel-in-progress'],
    false,
    'release runs for the same tag must queue, never overlap'
  )

  const digests = doc.jobs.digests.steps.map((step) => step.run ?? '').join('\n')
  assert.match(digests, /multiarch-release\.mjs record/)
  assert.match(digests, /expected 13 recorded image digests/)
})

test('the release matrix exposes an independent multi-platform check', () => {
  const doc = parseYaml(
    readFileSync(join(root, '.github', 'workflows', 'release-matrix.yml'), 'utf8')
  )
  const job = doc.jobs['release-multiarch-images']
  assert.ok(job, 'release-matrix multi-arch job missing')
  assert.ok(
    job.strategy.matrix.include.some((entry) => entry.runner === 'ubuntu-24.04-arm'),
    'release-matrix check must run on native arm64'
  )
  const steps = job.steps.map((step) => step.run ?? '').join('\n')
  assert.match(steps, /multiarch-release\.mjs verify/)
  assert.match(steps, /docker pull/)
  assert.match(steps, /docker run/)
})

test('the cell image builder supports digest-only platform builds', () => {
  const script = readFileSync(join(root, 'scripts', 'of-build-images.sh'), 'utf8')
  assert.match(script, /--push-by-digest/)
  assert.match(script, /push-by-digest=true/)
  assert.match(script, /containerimage\.config\.digest/)
  assert.match(script, /CONFIG \$\{config_digest\}/)
})

test('documentation publishes the supported platforms and verification command', () => {
  const doc = readFileSync(join(root, 'docs', 'image-pinning.md'), 'utf8')
  assert.match(doc, /linux\/amd64/)
  assert.match(doc, /linux\/arm64/)
  assert.match(doc, /docker buildx imagetools inspect/)
  assert.match(doc, /platform-digest:/)
})

test('config subcommand reads the platform config digest of an attested build back from the registry', () => {
  // buildx omits containerimage.config.digest from its metadata file when
  // provenance/SBOM attestations are attached; the image legs call this.
  const registry = fakeRegistry()
  const written = []
  const write = process.stdout.write
  process.stdout.write = (chunk) => (written.push(String(chunk)), true)
  try {
    multiarchMain(
      [
        'config',
        '--reference',
        `${planeRepository}@${registry.pushed['linux/arm64'].reference}`,
        '--platform',
        'linux/arm64',
      ],
      { execFile: registry.execFile }
    )
  } finally {
    process.stdout.write = write
  }
  assert.equal(written.join(''), `${registry.pushed['linux/arm64'].config}\n`)
})

test('release image legs do not hard-require containerimage.config.digest from buildx metadata', () => {
  const workflow = readFileSync(join(root, '.github/workflows/release-images.yml'), 'utf8')
  const bake = readFileSync(join(root, 'scripts/of-build-images.sh'), 'utf8')
  assert.match(workflow, /multiarch-release\.mjs config --reference/)
  assert.match(bake, /multiarch-release\.mjs" config --reference/)
  assert.doesNotMatch(bake, /carries no valid containerimage\.config\.digest/)
})
