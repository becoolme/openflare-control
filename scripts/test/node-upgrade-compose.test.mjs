// Real Docker Compose regression for the node upgrade network-namespace
// handoff. Stand-ins mirror deploy/docker/node/docker-compose.yml: of-provider
// and cell-controller join of-host's network namespace, listen on loopback
// 19543 and 9090, and of-host must reach both over loopback after every
// recreate. Skips when Docker Compose or the daemon is unavailable.
//
//   node --test scripts/test/node-upgrade-compose.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recreateNodeServices } from '../../apps/updater/lib/nodeUpgrade.mjs'
import { execText } from '../../apps/updater/lib/proc.mjs'

// Same digest-pinned Alpine used by the restore helpers, so this regression
// never depends on a mutable third-party tag.
const ALPINE_IMAGE =
  'alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f'

const hasCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0
const hasDaemon =
  hasCompose &&
  spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8' }).status === 0
const skipDocker = !hasDaemon && 'docker compose daemon unavailable'

function composeFixture() {
  const sleeper = `trap 'exit 0' TERM INT; while true; do sleep 1; done`
  const listener = (port, body) =>
    `while true; do printf 'HTTP/1.1 200 OK\\r\\nContent-Length: ${body.length}\\r\\nConnection: close\\r\\n\\r\\n${body}' | nc -l -p ${port} -s 127.0.0.1; done`
  // The shell loops are PID 1 and do not exit on SIGTERM while blocked in a
  // child, so keep Compose's stop grace period short for fast recreates.
  const stopGrace = '    stop_grace_period: 1s\n'
  return `services:
  of-host:
    image: '${ALPINE_IMAGE}'
    command: ['sh', '-c', ${JSON.stringify(sleeper)}]
    environment:
      OF_TEST_RELEASE: \${OF_TEST_RELEASE:-v1.6.0}
      OF_HOST_CONFIG: \${OF_HOST_CONFIG:-a}
    healthcheck:
      test: ['CMD-SHELL', 'test -d /proc/1']
      interval: 1s
      timeout: 1s
      retries: 30
      start_period: 1s
${stopGrace}  of-provider:
    image: '${ALPINE_IMAGE}'
    network_mode: 'service:of-host'
    command: ['sh', '-c', ${JSON.stringify(listener(19543, 'provider'))}]
    environment:
      OF_TEST_RELEASE: \${OF_TEST_RELEASE:-v1.6.0}
    depends_on:
      of-host:
        condition: service_healthy
    healthcheck:
      test: ['CMD-SHELL', "grep -Eq '^ *[0-9]+: 0100007F:4C57 [0-9A-F:]+ 0A ' /proc/net/tcp"]
      interval: 1s
      timeout: 1s
      retries: 30
      start_period: 1s
${stopGrace}  cell-controller:
    image: '${ALPINE_IMAGE}'
    network_mode: 'service:of-host'
    command: ['sh', '-c', ${JSON.stringify(listener(9090, 'controller'))}]
    environment:
      OF_TEST_RELEASE: \${OF_TEST_RELEASE:-v1.6.0}
    depends_on:
      of-host:
        condition: service_healthy
    healthcheck:
      test: ['CMD-SHELL', "grep -Eq '^ *[0-9]+: 0100007F:2382 [0-9A-F:]+ 0A ' /proc/net/tcp"]
      interval: 1s
      timeout: 1s
      retries: 30
      start_period: 1s
${stopGrace}  of-sql:
    image: '${ALPINE_IMAGE}'
    command: ['sh', '-c', ${JSON.stringify(sleeper)}]
    environment:
      OF_TEST_RELEASE: \${OF_TEST_RELEASE:-v1.6.0}
    healthcheck:
      test: ['CMD-SHELL', 'test -d /proc/1']
      interval: 1s
      timeout: 1s
      retries: 30
      start_period: 1s
${stopGrace}`
}

function composeArgs(project, root, ...args) {
  return [
    'compose',
    '-p',
    project,
    '--project-directory',
    root,
    '--env-file',
    join(root, '.env'),
    '-f',
    join(root, 'docker-compose.yml'),
    ...args,
  ]
}

function writeEnv(root, { release, hostConfig = 'a' }) {
  writeFileSync(join(root, '.env'), `OF_TEST_RELEASE=${release}\nOF_HOST_CONFIG=${hostConfig}\n`, {
    mode: 0o600,
  })
}

function ensureFixtureImage() {
  const inspect = spawnSync('docker', ['image', 'inspect', ALPINE_IMAGE], {
    encoding: 'utf8',
    timeout: 30_000,
  })
  if (inspect.status === 0) return { pulled: false }
  const pull = spawnSync('docker', ['pull', ALPINE_IMAGE], {
    encoding: 'utf8',
    timeout: 120_000,
  })
  assert.equal(
    pull.status,
    0,
    `could not pull fixture image:\n${pull.stderr || pull.error?.message || 'unknown error'}`
  )
  return { pulled: true }
}

async function serviceContainer(project, root, service) {
  const { stdout } = await execText('docker', composeArgs(project, root, 'ps', '-q', service), {
    timeoutMs: 30_000,
  })
  const id = stdout.trim()
  assert.ok(id, `no container for ${service}`)
  return id
}

async function networkNamespace(project, root, service) {
  const id = await serviceContainer(project, root, service)
  const { stdout } = await execText('docker', ['exec', id, 'readlink', '/proc/self/ns/net'], {
    timeoutMs: 30_000,
  })
  const namespace = stdout.trim()
  assert.match(namespace, /^net:\[[0-9]+\]$/)
  return namespace
}

async function assertHostBindings(project, root) {
  const host = await networkNamespace(project, root, 'of-host')
  const provider = await networkNamespace(project, root, 'of-provider')
  const controller = await networkNamespace(project, root, 'cell-controller')
  assert.equal(provider, host, 'of-provider must share the replacement of-host namespace')
  assert.equal(controller, host, 'cell-controller must share the replacement of-host namespace')

  const hostId = await serviceContainer(project, root, 'of-host')
  const providerResponse = await execText(
    'docker',
    ['exec', hostId, 'wget', '-qO-', 'http://127.0.0.1:19543/'],
    { timeoutMs: 30_000 }
  )
  assert.equal(providerResponse.stdout, 'provider')
  const controllerResponse = await execText(
    'docker',
    ['exec', hostId, 'wget', '-qO-', 'http://127.0.0.1:9090/'],
    { timeoutMs: 30_000 }
  )
  assert.equal(controllerResponse.stdout, 'controller')
  // Identify the replacement by container id. A network namespace inode is
  // not a stable identity: once the old namespace has no members left (the
  // updater stops the dependents before recreating of-host), the kernel may
  // hand the same inode number to the replacement namespace.
  return hostId
}

test(
  'node upgrade rebinds host-dependent services to the replacement host namespace',
  { skip: skipDocker },
  async () => {
    const image = ensureFixtureImage()
    const root = mkdtempSync(join(tmpdir(), 'openflare-node-upgrade-compose-'))
    const project = `of-node-ns-${process.pid}-${Date.now()}`
    try {
      writeEnv(root, { release: 'v1.6.0' })
      writeFileSync(join(root, 'docker-compose.yml'), composeFixture())
      await execText(
        'docker',
        composeArgs(
          project,
          root,
          'up',
          '-d',
          '--wait',
          'of-sql',
          'of-host',
          'of-provider',
          'cell-controller'
        ),
        { timeoutMs: 120_000 }
      )
      const initialHost = await assertHostBindings(project, root)

      // Upgrade: every service's config changes, forcing replacement.
      writeEnv(root, { release: 'v2.0.0' })
      await recreateNodeServices({
        project,
        nodeRoot: root,
        env: process.env,
        execTextImpl: execText,
        step: 'recreate',
        target: 'v2.0.0',
      })
      const upgradedHost = await assertHostBindings(project, root)
      assert.notEqual(upgradedHost, initialHost, 'of-host was not replaced by the upgrade')

      // Host-only configuration change: only of-host is recreated by Compose,
      // so the dependent services must still be rebound explicitly.
      writeEnv(root, { release: 'v2.0.0', hostConfig: 'b' })
      await recreateNodeServices({
        project,
        nodeRoot: root,
        env: process.env,
        execTextImpl: execText,
        step: 'recreate',
        target: 'v2.0.0',
      })
      const hostConfigChangedHost = await assertHostBindings(project, root)
      assert.notEqual(
        hostConfigChangedHost,
        upgradedHost,
        'of-host was not replaced by the host-only config change'
      )

      // Rollback: restore the previous release and namespaces.
      writeEnv(root, { release: 'v1.6.0' })
      await recreateNodeServices({
        project,
        nodeRoot: root,
        env: process.env,
        execTextImpl: execText,
        step: 'rollback',
        target: 'v1.6.0',
      })
      const rolledBackHost = await assertHostBindings(project, root)
      assert.notEqual(rolledBackHost, hostConfigChangedHost, 'of-host was not replaced by rollback')
    } finally {
      spawnSync('docker', composeArgs(project, root, 'down', '-v', '--remove-orphans'), {
        encoding: 'utf8',
        timeout: 60_000,
      })
      rmSync(root, { recursive: true, force: true })
      if (image.pulled) {
        spawnSync('docker', ['image', 'rm', ALPINE_IMAGE], { encoding: 'utf8' })
      }
    }
  }
)
