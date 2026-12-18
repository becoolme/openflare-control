// Static contract for the manual Containers/Standalone/builds enablement
// documentation. These are the facts whose omission previously surfaced as
// one failing container at a time.
//
//   node --test scripts/test/containers-enablement-docs.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (path) => readFileSync(join(root, path), 'utf8')

const containersOverlay = read('docker-compose.all-in-one.containers.yml')
const standaloneOverlay = read('docker-compose.all-in-one.standalone-containers.yml')
const guide = read('docs-site/src/content/docs/guides/containers.md')
const manualCompose = read('docs-site/src/content/docs/docker/manual-compose.md')
const quickstart = read('docs-site/src/content/docs/getting-started/quickstart.md')
const installerArgs = read('scripts/install/lib/args.sh')

const interceptor = installerArgs.match(
  /^INSTALLER_DEFAULT_CONTAINER_INTERCEPTOR_IMAGE='([^']+)'$/m
)?.[1]
assert.ok(interceptor, 'installer default interceptor coordinate missing')

function assertIncludesAll(text, needles, label) {
  for (const needle of needles) {
    assert.ok(text.includes(needle), `${label} missing ${needle}`)
  }
}

test('overlay headers carry the exact interceptor and the full enablement wiring', () => {
  for (const [label, text] of [
    ['containers overlay', containersOverlay],
    ['standalone overlay', standaloneOverlay],
  ]) {
    assertIncludesAll(
      text,
      [
        interceptor,
        'OPENFLARE_ENABLE_CONTAINERS=1',
        'OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1',
        'hard-code them into cell-init',
        'COMPOSE_PROFILES=containers,builds',
        'PLANE_IMAGE_BUILDS=1',
        'OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE=',
        'PLANE_BUILD_RUNNER_TOKEN_FILE=/run/secrets/build_runner_token',
        'OPENFLARE_BUILD_REGISTRY_CREDENTIAL_SECRET_SOURCE=',
        'PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE=/run/secrets/build_registry_credential_secret',
        'OPENFLARE_BUILD_REGISTRY_TLS_CERT_SOURCE=',
        'OPENFLARE_BUILD_REGISTRY_TLS_KEY_SOURCE=',
        'OPENFLARE_BUILD_RUNNER_WORKSPACE_SOURCE=',
        'OPENFLARE_BUILD_RUNNER_CACHE_SOURCE=',
        'macOS',
        'Docker Compose v2.24.4',
        'rootful Docker daemon',
        '--allow-suid',
      ],
      label
    )
  }
  assertIncludesAll(
    standaloneOverlay,
    ['OPENFLARE_TRUST_MODE=single-owner', 'OF_STANDALONE_RUNTIME=runsc'],
    'standalone overlay'
  )
})

test('containers guide documents the complete manual Linux path', () => {
  assertIncludesAll(
    guide,
    [
      '## Manual Compose: containers, Apps, and image builds',
      'macOS/Docker Desktop loopback',
      'Docker Compose v2.24.4',
      'rootful Docker daemon',
      'sudo runsc install -- --network=host --allow-suid',
      '-CAcreateserial',
      'verified compose bundle',
      'stat -c %g /var/run/docker.sock',
      'COMPOSE_PROFILES=containers,builds',
      'OPENFLARE_ENABLE_CONTAINERS=1',
      'OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1',
      'hard-code them into',
      interceptor,
      'OPENFLARE_TRUST_MODE=single-owner',
      'OF_STANDALONE_RUNTIME=runsc',
      'OF_STANDALONE_ENFORCE_DISK_QUOTA=1',
      'OF_CONTAINER_ALLOW_RUNC_DEV=1',
      'OF_STANDALONE_PUBLIC_TCP_ADDRESS',
      'do not reuse any existing plane token',
      '`PLANE_BACKUP_TOKEN`',
      'rejects commas',
      'PLANE_IMAGE_BUILDS=1',
      'PLANE_BUILD_REGISTRY_HOST=registry.openflare.test:5000',
      'PLANE_BUILD_REGISTRY_HOSTNAME=registry.openflare.test',
      'PLANE_BUILD_RUNNER_TOKEN_FILE=/run/secrets/build_runner_token',
      'PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE=/run/secrets/build_registry_credential_secret',
      'OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE=',
      'OPENFLARE_BUILD_REGISTRY_CREDENTIAL_SECRET_SOURCE=',
      'OPENFLARE_BUILD_REGISTRY_TLS_CERT_SOURCE=',
      'OPENFLARE_BUILD_REGISTRY_TLS_KEY_SOURCE=',
      'NODE_EXTRA_CA_CERTS',
      'BUILD_RUNNER_REGISTRY_CA_FILE',
      '/etc/docker/certs.d/registry.openflare.test:5000',
      '--profile containers --profile builds',
      'ps --all',
    ],
    'containers guide'
  )

  for (const needle of [
    '-f docker-compose.all-in-one.yml',
    '-f docker-compose.all-in-one.containers.yml',
    '-f docker-compose.all-in-one.standalone-containers.yml',
  ]) {
    assert.ok(guide.includes(needle), `containers guide missing ${needle}`)
  }
  const base = guide.indexOf('-f docker-compose.all-in-one.yml')
  const containers = guide.indexOf('-f docker-compose.all-in-one.containers.yml')
  const standalone = guide.indexOf('-f docker-compose.all-in-one.standalone-containers.yml')
  assert.ok(
    base >= 0 && containers > base && standalone > containers,
    'overlay order is not documented'
  )
})

test('the documented private-CA override is valid YAML and uses the same absolute path', () => {
  const start = guide.indexOf('```yaml', guide.indexOf('docker-compose.build-ca.local.yml'))
  const end = guide.indexOf('```', start + 7)
  assert.ok(start >= 0 && end > start, 'private-CA override example missing')
  const override = parseYaml(guide.slice(start + 7, end))
  const mount = '${BUILD_RUNNER_REGISTRY_CA_FILE}:${BUILD_RUNNER_REGISTRY_CA_FILE}:ro'
  assert.equal(
    override.services.plane.environment.NODE_EXTRA_CA_CERTS,
    '${BUILD_RUNNER_REGISTRY_CA_FILE}'
  )
  assert.deepEqual(override.services.plane.volumes, [mount])
  assert.deepEqual(override.services['build-runner'].volumes, [mount])
  assert.equal(override.services['build-runner'].environment, undefined)
})

test('manual-compose and quickstart state the platform constraint and point at the contract', () => {
  for (const [label, text] of [
    ['manual-compose guide', manualCompose],
    ['quickstart', quickstart],
  ]) {
    assertIncludesAll(
      text,
      [
        'macOS/Docker Desktop',
        'Linux',
        '/guides/containers/#manual-compose-containers-apps-and-image-builds',
      ],
      label
    )
  }
  assertIncludesAll(
    manualCompose,
    [
      'PLANE_IMAGE_BUILDS=1',
      'Docker Compose v2.24.4',
      'file-backed token, credential-secret and TLS wiring',
    ],
    'manual-compose guide'
  )
})
