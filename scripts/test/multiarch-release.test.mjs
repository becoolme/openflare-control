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
  parsePlatformDigestComments,
  parseSinglePlatformArtifact,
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

test('manifest creation assembles both platform digests and records the index digest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-create-manifest-'))
  const parts = join(dir, 'parts')
  const out = join(dir, 'out')
  mkdirSync(parts, { recursive: true })
  const repository = 'ghcr.io/becoolme/openflare-plane'
  for (const platform of RELEASE_PLATFORMS) {
    const arch = platform === 'linux/amd64' ? 'amd64' : 'arm64'
    writeFileSync(
      join(parts, `plane-${arch}.txt`),
      formatSinglePlatformArtifact(platform, [
        {
          repository,
          manifest: `sha256:${hex(`${platform}-manifest`)}`,
          config: `sha256:${hex(`${platform}-config`)}`,
        },
      ])
    )
  }
  const calls = []
  const index = `sha256:${hex('index')}`
  createLegManifests({
    leg: 'plane',
    tag: 'v1.2.3',
    partsDir: parts,
    outDir: out,
    execFile: (command, args) => {
      calls.push({ command, args })
      if (args.includes('--format')) return index
      return ''
    },
  })
  const create = calls.find((call) => call.args.includes('create'))
  assert.ok(create, 'imagetools create was not invoked')
  assert.deepEqual(create.args.slice(0, 6), [
    'buildx',
    'imagetools',
    'create',
    '-t',
    `${repository}:v1.2.3`,
    `${repository}@sha256:${hex('linux/amd64-manifest')}`,
  ])
  assert.equal(create.args.at(-1), `${repository}@sha256:${hex('linux/arm64-manifest')}`)
  const text = readFileSync(join(out, 'plane.txt'), 'utf8')
  assert.match(text, new RegExp(`^IMAGE ${repository}@${index}$`, 'm'))
  assert.match(text, /^# platform-digest: linux\/amd64 openflare-plane manifest=/m)
  assert.match(text, /^# platform-digest: linux\/arm64 openflare-plane manifest=/m)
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
