// Supply-chain regression coverage for third-party compose image pins. The
// updater deliberately does not pull unrelated infrastructure images, so the
// shipped compose model itself is the enforcement boundary: every default
// third-party reference must carry an immutable sha256 digest.
//
//   node --test scripts/test/image-pinning.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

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
  const colon = base.lastIndexOf(':')
  return colon === -1 ? base : base.slice(0, colon)
}

function defaultInterpolated(reference) {
  // Third-party indirection in the shipped files is a single simple
  // ${VAR:-default} expression. First-party nested registry/tag expressions
  // are not needed by this test and are deliberately not interpreted here.
  return reference.replace(/^\$\{[A-Z0-9_]+:-([^}]*)}$/, '$1')
}

test('shipped compose third-party image defaults are digest-pinned', () => {
  const files = [
    'docker-compose.all-in-one.yml',
    'docker-compose.all-in-one.containers.yml',
    'docker-compose.all-in-one.tls-e2e.yml',
    'docker-compose.all-in-one.multi-node.yml',
    'docker-compose.all-in-one.multi-node.dev.yml',
    'docker-compose.yml',
    'deploy/docker/node/docker-compose.yml',
  ]
  const seen = []
  for (const file of files) {
    const doc = parseYaml(readFileSync(join(root, file), 'utf8'))
    for (const [service, definition] of Object.entries(doc.services ?? {})) {
      const raw = definition?.image
      if (typeof raw !== 'string') continue
      const image = defaultInterpolated(raw)
      if (image.includes('${')) continue
      const base = imageBasename(image)
      if (base.startsWith('openflare-')) continue
      assert.match(
        image,
        /@sha256:[0-9a-f]{64}$/,
        `${file}:${service} third-party image is mutable: ${image}`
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
