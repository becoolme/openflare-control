// Supply-chain regression coverage for third-party compose image pins. The
// updater deliberately does not pull unrelated infrastructure images, so the
// shipped compose model itself is the enforcement boundary: every default
// third-party reference must carry an immutable sha256 digest.
//
//   node --test scripts/test/image-pinning.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const composeExtensionTags = [
  { tag: '!reset', collection: 'seq', resolve: (value) => value },
  { tag: '!override', collection: 'map', resolve: (value) => value },
]

// Build-only images are not compose services but are still part of the
// supply-chain boundary: the build-runner publishes both clients and the
// rootless daemon from these exact references.
const buildRunnerPins = {
  DOCKER_IMAGE:
    'docker:27.5.1-cli@sha256:851f91d241214e7c6db86513b270d58776379aacc5eb9c4a87e5b47115e3065c',
  BUILDKIT_IMAGE:
    'moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be',
}

const pins = {
  'postgres:16': 'sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a',
  'alpine/socat:1.8.0.3': 'sha256:beb4a68d9e4fe6b0f21ea774a0fde6c31f580dde6368939ed70100c5385b015e',
  'coredns/coredns:1.12.2':
    'sha256:af8c8d35a5d184b386c4a6d1a012c8b218d40d1376474c7d071bb6c07201f47d',
  'redis:7-alpine': 'sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe',
  'pgsty/silo:RELEASE.2026-11-12T00-00-00Z':
    'sha256:c20d112390b9a9ce8c11b8af95ad35bcaa62f4759663c09c936cd8d2b511f329',
  'traefik:v3.7.20': 'sha256:8301d6f60957a422f98918aacf2b01482abde3e74ead3719aabdb7c64045fe28',
  'ghcr.io/letsencrypt/pebble:2.10.3':
    'sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef',
  'ghcr.io/letsencrypt/pebble-challtestsrv:2.10.3':
    'sha256:0152c8cb506e2ecba2900ed47d23932e27e3e6575a7d2c8ef93c7719ee3dea4c',
  'postgres:16-alpine': 'sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d',
  'registry:2': 'sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373',
  'nginx:alpine': 'sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae',
}

function imageBasename(reference) {
  const noDigest = reference.split('@')[0]
  const base = noDigest.slice(noDigest.lastIndexOf('/') + 1)
  const colon = base.indexOf(':')
  return colon === -1 ? base : base.slice(0, colon)
}

function outerInterpolationDefault(reference) {
  if (!reference.startsWith('${')) return null
  let depth = 0
  let separator = -1
  let close = -1
  for (let index = 0; index < reference.length; index += 1) {
    if (reference[index] === '$' && reference[index + 1] === '{') {
      depth += 1
      index += 1
      continue
    }
    if (reference[index] === '}') {
      depth -= 1
      if (depth === 0) {
        close = index
        break
      }
      continue
    }
    if (depth === 1 && reference[index] === ':' && reference[index + 1] === '-') {
      separator = index
    }
  }
  if (close !== reference.length - 1 || separator === -1) return null
  return reference.slice(separator + 2, close)
}

function defaultInterpolated(reference) {
  // Third-party indirection in the shipped files is a simple ${VAR:-default}
  // expression. Resolve nested defaults too: first-party image expressions use
  // nested registry/tag variables, and skipping them must be a positive
  // first-party classification rather than an unexamined interpolation hole.
  let current = reference
  for (let depth = 0; depth < 10; depth += 1) {
    const next = outerInterpolationDefault(current)
    if (next === null) return current
    current = next
  }
  return current
}

function isComposeFile(name) {
  return /^(?:docker-)?compose(?:[.-][^/]+)?\.ya?ml$/.test(name)
}

function collectComposeFiles(directory) {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    if (['.git', 'node_modules', 'coverage', 'dist'].includes(entry.name)) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      // A nested repository checkout (CI materializes the Runtime at
      // ./openflare for the contract matrix) ships its own compose files and
      // pins them in its own tests; they are not part of this repository.
      if (existsSync(join(path, '.git'))) continue
      files.push(...collectComposeFiles(path))
    } else if (entry.isFile() && isComposeFile(entry.name)) {
      files.push(path)
    }
  }
  return files
}

test('every compose third-party image default is digest-pinned', () => {
  const files = collectComposeFiles(root)
  assert.ok(
    files.some((file) => relative(root, file) === 'docker-compose.all-in-one.yml'),
    'compose file discovery must include the shipped all-in-one compose file'
  )
  assert.ok(
    files.some((file) => relative(root, file) === 'docker-compose.all-in-one.dev.yml'),
    'compose file discovery must include the dev overlay'
  )

  const seen = []
  for (const file of files) {
    const displayPath = relative(root, file)
    const doc = parseYaml(readFileSync(file, 'utf8'), { customTags: composeExtensionTags })
    for (const [service, definition] of Object.entries(doc?.services ?? {})) {
      const raw = definition?.image
      if (typeof raw !== 'string') continue
      const image = defaultInterpolated(raw)
      const base = imageBasename(image)
      if (base.startsWith('openflare-')) continue
      assert.ok(
        !image.includes('${'),
        `${displayPath}:${service} third-party image has an unproven interpolation: ${image}`
      )
      assert.match(
        image,
        /@sha256:[0-9a-f]{64}$/,
        `${displayPath}:${service} third-party image is mutable: ${image}`
      )
      seen.push(image)
    }
  }
  for (const [reference, digest] of Object.entries(pins)) {
    if (['registry:2', 'nginx:alpine', 'postgres:16-alpine'].includes(reference)) continue
    assert.ok(
      seen.some((image) => image === `${reference}@${digest}`),
      `shipped compose inventory lost the exact pin ${reference}@${digest}`
    )
  }
})

test('build-runner client and daemon images are digest-pinned and release-pinned', () => {
  const dockerfile = readFileSync(join(root, 'apps', 'build-runner', 'Dockerfile'), 'utf8')
  for (const [name, reference] of Object.entries(buildRunnerPins)) {
    const declared = dockerfile.match(new RegExp(`^ARG ${name}=(\\S+)$`, 'm'))?.[1]
    assert.equal(declared, reference, `build-runner Dockerfile ${name} pin drifted`)
    assert.match(declared, /@sha256:[0-9a-f]{64}$/, `${name} must carry a full sha256 digest`)
  }

  const workflow = parseYaml(
    readFileSync(join(root, '.github', 'workflows', 'release-images.yml'), 'utf8')
  )
  const inputs = workflow.on.workflow_dispatch.inputs
  assert.equal(inputs.docker_image.default, buildRunnerPins.DOCKER_IMAGE)
  assert.equal(inputs.buildkit_image.default, buildRunnerPins.BUILDKIT_IMAGE)

  const prepare = workflow.jobs.prepare.steps.map((step) => step.run ?? '').join('\n')
  assert.ok(
    prepare.includes(buildRunnerPins.DOCKER_IMAGE),
    'prepare must default the build-runner docker client pin'
  )
  assert.ok(
    prepare.includes(buildRunnerPins.BUILDKIT_IMAGE),
    'prepare must default the build-runner BuildKit daemon pin'
  )

  const images = workflow.jobs.images
  assert.ok(
    (images.strategy?.matrix?.include ?? []).some((leg) => leg.leg === 'build-runner'),
    'release matrix lost the build-runner leg'
  )
  assert.equal(images.env.OF_DOCKER_IMAGE, '${{ needs.prepare.outputs.docker_image }}')
  assert.equal(images.env.OF_BUILDKIT_IMAGE, '${{ needs.prepare.outputs.buildkit_image }}')
  const build = images.steps.map((step) => step.run ?? '').join('\n')
  assert.ok(
    build.includes('--build-arg "DOCKER_IMAGE=${OF_DOCKER_IMAGE}"'),
    'build-runner leg must build from the prepared docker client pin'
  )
  assert.ok(
    build.includes('--build-arg "BUILDKIT_IMAGE=${OF_BUILDKIT_IMAGE}"'),
    'build-runner leg must build from the prepared BuildKit daemon pin'
  )

  const digests = workflow.jobs.digests.steps.map((step) => step.run ?? '').join('\n')
  assert.ok(
    digests.includes('digest-parts/build-runner.txt'),
    'build-runner digest is not recorded'
  )
  assert.match(digests, /expected 13 recorded image digests/)
})

test('drill and e2e helper images are digest-pinned too', () => {
  const drill = readFileSync(join(root, 'scripts', 'updater-drill.sh'), 'utf8')
  const planeYaml = readFileSync(join(root, 'deploy', 'k8s', 'e2e', 'plane.yaml'), 'utf8')
  for (const [reference, digest] of Object.entries(pins)) {
    if (reference.startsWith('ghcr.io/letsencrypt/')) {
      assert.ok(
        readFileSync(join(root, 'docker-compose.all-in-one.tls-e2e.yml'), 'utf8').includes(
          `${reference}@${digest}`
        ),
        `TLS e2e pin changed without inventory update: ${reference}`
      )
    }
  }
  assert.ok(drill.includes(`postgres:16-alpine@${pins['postgres:16-alpine']}`))
  assert.ok(drill.includes(`registry:2@${pins['registry:2']}`))
  assert.ok(drill.includes(`nginx:alpine@${pins['nginx:alpine']}`))
  assert.ok(planeYaml.includes(`postgres:16@${pins['postgres:16']}`))
})
