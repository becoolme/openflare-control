// Static contract for the first-party build-registry listener shape (#2278).
// The shim must keep its legacy explicit port while also serving the HTTPS
// default port inside the builds network, without publishing that low port on
// the host.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const compose = parseYaml(readFileSync(join(root, 'docker-compose.all-in-one.yml'), 'utf8'))

test('build-registry shim serves bare-host 443 in-network with the least added capability', () => {
  const shim = compose.services?.['build-registry']
  assert.ok(shim, 'build-registry missing from compose source')
  assert.deepEqual(
    shim.cap_add,
    ['NET_BIND_SERVICE'],
    'the unprivileged shim needs exactly the low-port bind capability'
  )
  assert.equal(shim.environment?.BUILD_REGISTRY_LISTEN_PORT, '5000')
  assert.equal(
    shim.environment?.BUILD_REGISTRY_ADDITIONAL_LISTEN_PORTS,
    '443',
    'bare-host in-network clients must reach the shim on the HTTPS default port'
  )
  assert.deepEqual(
    shim.ports,
    ['${BUILD_REGISTRY_BIND:-127.0.0.1}:${BUILD_REGISTRY_PORT:-5000}:5000'],
    'production compose must not publish the in-network 443 listener on the host'
  )
})
