import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildEnvTemplate,
  composeEnvKeys,
  createReleaseFixture,
  fetchReleaseFixture,
  fetchReleaseImageDigests,
  materializeEnvTemplate,
  parseRequirements,
  readReleaseFixture,
  requirementsEnvKeys,
  generatedSecretKeys,
  upgradeEnvKeys,
  validateReleaseFixture,
} from '../upgrade/fixture.mjs'
import { HttpResponseTooLargeError } from '../../apps/updater/lib/httpResponse.mjs'

const digest = (name) =>
  `ghcr.io/becoolme/${name}@sha256:${name.length.toString(16).padStart(64, 'a')}`
const TRAIN = [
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
]
const DIGESTS = `${['# release digests', ...TRAIN.map(digest)].join('\n')}\n`
const COMPOSE = `services:
  plane:
    image: \${OPENFLARE_REGISTRY:-ghcr.io/becoolme}/openflare-plane:\${OPENFLARE_IMAGE_TAG:-v0.11.1}
    environment:
      A: \${OUTER:-x}
      B: \${NESTED:-${'${'}INNER:-y}}
      C: \${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}
`
const REQUIREMENTS = JSON.stringify(
  {
    schemaVersion: 1,
    requiredEnv: [
      { key: 'OPENFLARE_IMAGE_TAG' },
      { key: 'OPENFLARE_WORKER_BASE_DOMAIN', aliases: ['WORKERS_DOMAIN'] },
      { key: 'POSTGRES_PASSWORD', secret: true },
      { key: 'OPENFLARE_UPDATER_TOKEN', secret: true, profiles: ['update'] },
    ],
    generatedSecrets: [{ key: 'OF_GENERATED_TOKEN', length: 64 }],
    requiredFiles: [],
    reconcile: { script: 'scripts/all-in-one-reconcile.mjs', required: true },
  },
  null,
  2
)
const COMMIT = '0123456789abcdef0123456789abcdef01234567'
const VERSION = 'v0.11.1'

test('compose env extraction sees nested interpolation and requirements keys', () => {
  assert.deepEqual(composeEnvKeys(COMPOSE), [
    'INNER',
    'NESTED',
    'OPENFLARE_IMAGE_TAG',
    'OPENFLARE_REGISTRY',
    'OUTER',
    'POSTGRES_PASSWORD',
  ])
  const manifest = parseRequirements(REQUIREMENTS)
  assert.deepEqual(requirementsEnvKeys(manifest), [
    'OPENFLARE_IMAGE_TAG',
    'OPENFLARE_UPDATER_TOKEN',
    'OPENFLARE_WORKER_BASE_DOMAIN',
    'POSTGRES_PASSWORD',
    'WORKERS_DOMAIN',
  ])
  const all = upgradeEnvKeys(manifest, COMPOSE)
  for (const key of ['INNER', 'NESTED', 'OPENFLARE_IMAGE_TAG', 'OPENFLARE_WORKER_BASE_DOMAIN'])
    assert.ok(all.includes(key), `missing ${key}`)
  assert.deepEqual(generatedSecretKeys(manifest), ['OF_GENERATED_TOKEN'])
  assert.ok(all.includes('OF_GENERATED_TOKEN'), 'generated secret key is part of the env contract')
})

test('env template covers the release contract and materializes without leftovers', () => {
  const manifest = parseRequirements(REQUIREMENTS)
  const template = buildEnvTemplate({ version: VERSION, manifest, composeText: COMPOSE })
  for (const key of upgradeEnvKeys(manifest, COMPOSE)) {
    assert.match(template, new RegExp(`^${key}=`, 'm'), `template missing ${key}`)
  }
  assert.match(template, /^OPENFLARE_IMAGE_TAG=__VERSION__$/m)
  assert.match(template, /^POSTGRES_PASSWORD=__SECRET__$/m)
  assert.match(template, /^OF_GENERATED_TOKEN=__SECRET__$/m)
  assert.match(template, /^OPENFLARE_WORKER_BASE_DOMAIN=__WORKER_BASE_DOMAIN__$/m)
  assert.doesNotMatch(template, /__MISSING__/)

  const generated = new Map()
  const rendered = materializeEnvTemplate(template, {
    version: VERSION,
    installDir: '/tmp/install',
    configRoot: '/tmp/config',
    envFile: '/tmp/config/.env',
    traefikStaticConfig: '/tmp/config/config/traefik.yml',
    traefikDynamicDir: '/tmp/config/config/traefik-dynamic',
    baseDomain: 'upgrade.test',
    workerBaseDomain: 'workers.upgrade.test',
    consoleHost: 'console.upgrade.test',
    apiHost: 'api.upgrade.test',
    acmeEmail: 'upgrade@example.invalid',
    secretFor(key) {
      if (!generated.has(key)) generated.set(key, `${key.toLowerCase()}-secret-${generated.size}`)
      return generated.get(key)
    },
  })
  assert.match(rendered, /^OPENFLARE_IMAGE_TAG=v0\.11\.1$/m)
  assert.match(rendered, /^OPENFLARE_WORKER_BASE_DOMAIN=workers\.upgrade\.test$/m)
  assert.match(rendered, /^POSTGRES_PASSWORD=postgres_password-secret-\d+$/m)
  assert.match(rendered, /^OF_GENERATED_TOKEN=of_generated_token-secret-\d+$/m)
  assert.doesNotMatch(rendered, /__[A-Z0-9_]+__/)
})

test('the checked-in fixture template derives every generated secret from the manifest', () => {
  const root = join(import.meta.dirname, '..', '..')
  const manifest = parseRequirements(
    readFileSync(join(root, 'apps', 'updater', 'release-requirements.json'), 'utf8')
  )
  const composeText = readFileSync(join(root, 'docker-compose.all-in-one.yml'), 'utf8')
  const template = buildEnvTemplate({ version: VERSION, manifest, composeText })
  for (const entry of manifest.generatedSecrets) {
    assert.match(
      template,
      new RegExp(`^${entry.key}=__SECRET__$`, 'm'),
      `${entry.key} must be materialized as a per-run secret`
    )
  }
  assert.match(template, /^PLANE_BACKUP_TOKEN=__SECRET__$/m)
  assert.match(template, /^OF_TRAFFIC_ANALYTICS_TOKEN=__SECRET__$/m)
  assert.doesNotMatch(template, /__MISSING__/)
})

test('release fixture is deterministic and validates its own hashes', () => {
  const input = {
    version: VERSION,
    commit: COMMIT,
    composeText: COMPOSE,
    requirementsText: REQUIREMENTS,
    imageDigestsText: DIGESTS,
  }
  const first = createReleaseFixture(input)
  const second = createReleaseFixture(input)
  assert.deepEqual(first, second)
  assert.equal(first.imageDigests.images['openflare-plane'].length, 71)
  assert.equal(readReleaseFixture(JSON.stringify(first)).version, VERSION)
  assert.equal(validateReleaseFixture(first), first)

  const tampered = structuredClone(first)
  tampered.compose.text += '\n# injected'
  assert.throws(() => validateReleaseFixture(tampered), /does not match its sha256/)
})

test('release fixture accepts rc tags and rejects non-release tags', () => {
  const rc = createReleaseFixture({
    version: 'v0.11.1-rc.1',
    commit: COMMIT,
    composeText: COMPOSE,
    requirementsText: REQUIREMENTS,
    imageDigestsText: DIGESTS,
  })
  assert.equal(rc.version, 'v0.11.1-rc.1')
  assert.throws(
    () =>
      createReleaseFixture({
        version: 'latest',
        commit: COMMIT,
        composeText: COMPOSE,
        requirementsText: REQUIREMENTS,
        imageDigestsText: DIGESTS,
      }),
    /requires a vX\.Y\.Z or vX\.Y\.Z-rc\.N tag/
  )
  const missing = DIGESTS.split('\n')
    .filter((line) => !line.includes('openflare-plane'))
    .join('\n')
  assert.throws(
    () =>
      createReleaseFixture({
        version: VERSION,
        commit: COMMIT,
        composeText: COMPOSE,
        requirementsText: REQUIREMENTS,
        imageDigestsText: missing,
      }),
    /incomplete; missing openflare-plane/
  )
})

function fixtureInput() {
  return {
    version: VERSION,
    commit: COMMIT,
    composeText: COMPOSE,
    requirementsText: REQUIREMENTS,
    imageDigestsText: DIGESTS,
  }
}

function countedStream({ chunkBytes, chunks }) {
  const chunk = new Uint8Array(chunkBytes).fill(120)
  let pulls = 0
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1
      if (pulls > chunks) {
        controller.close()
        return
      }
      controller.enqueue(chunk)
    },
  })
  return { response: new Response(stream), pulls: () => pulls }
}

test('fixture downloads accept normal-size streamed release assets', async () => {
  const fixture = createReleaseFixture(fixtureInput())
  const downloadedFixture = await fetchReleaseFixture(VERSION, {
    fetchImpl: async () => new Response(JSON.stringify(fixture)),
    template: 'https://example.invalid/{tag}/upgrade-fixture.json',
  })
  assert.deepEqual(downloadedFixture, fixture)

  const downloadedDigests = await fetchReleaseImageDigests(VERSION, {
    fetchImpl: async () => new Response(DIGESTS),
    template: 'https://example.invalid/{tag}/image-digests.txt',
  })
  assert.equal(downloadedDigests, DIGESTS)
})

test('fixture download rejects an oversized streamed body without buffering it', async () => {
  const body = countedStream({ chunkBytes: 64 * 1024, chunks: 1000 })
  await assert.rejects(
    fetchReleaseFixture(VERSION, {
      fetchImpl: async () => body.response,
      template: 'https://example.invalid/{tag}/upgrade-fixture.json',
    }),
    HttpResponseTooLargeError
  )
  // The 1 MiB fixture cap is crossed after sixteen 64 KiB chunks. Allowing a
  // little reader lookahead still proves the remaining chunks are never read.
  assert.ok(body.pulls() <= 22, `pulled ${body.pulls()} chunks`)
})

test('image-digest download rejects an oversized streamed body without buffering it', async () => {
  const body = countedStream({ chunkBytes: 4096, chunks: 1000 })
  await assert.rejects(
    fetchReleaseImageDigests(VERSION, {
      fetchImpl: async () => body.response,
      template: 'https://example.invalid/{tag}/image-digests.txt',
    }),
    HttpResponseTooLargeError
  )
  // 64 KiB cap / 4 KiB chunks; the stream may pre-pull one chunk but the
  // remaining chunks are never read.
  assert.ok(body.pulls() <= 22, `pulled ${body.pulls()} chunks`)
})
