import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JobStore } from '../lib/jobs.mjs'
import { performUpdate } from '../lib/update.mjs'

const baseServices = [
  'postgres',
  'redis',
  'init-bundle',
  'plane',
  'cell-init',
  'vrt-host',
  'cell-controller',
  'vrt-provider',
  'vrt-sql',
  'console',
]
const targetServices = [...baseServices, 'updater']
const existingServices = [
  'postgres',
  'redis',
  'plane',
  'vrt-host',
  'cell-controller',
  'vrt-provider',
  'vrt-sql',
  'console',
  'updater',
]

function healthyRows() {
  return JSON.stringify(
    ['plane', 'console', 'vrt-host', 'cell-controller', 'vrt-provider', 'vrt-sql'].map(
      (service) => ({
        Service: service,
        State: 'running',
        Health: 'healthy',
      })
    )
  )
}

test('performUpdate reconciles the release train before self-refreshing the updater', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'openflare-update-test-'))
  await mkdir(join(repo, '.git'), { recursive: true })
  await writeFile(join(repo, '.env'), 'OPENFLARE_IMAGE_TAG=v0.7.4\nSECRET=value\n', { mode: 0o600 })
  await writeFile(
    join(repo, 'docker-compose.all-in-one.yml'),
    'services:\n  plane:\n    image: example/openflare-plane:${OPENFLARE_IMAGE_TAG:-v0.7.4}\n'
  )
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const calls = []

  const execTextImpl = async (cmd, args, options = {}) => {
    calls.push({ cmd, args, env: options.env ?? {} })
    if (cmd === 'docker' && args[0] === 'inspect' && args.includes('{{json .Mounts}}')) {
      return {
        stdout: JSON.stringify([{ Type: 'bind', Source: repo, Destination: repo }]),
        stderr: '',
      }
    }
    if (cmd === 'docker' && args[0] === 'inspect' && args.includes('{{.Image}}')) {
      return { stdout: 'sha256:beefbeefbeef\n', stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'run') {
      return { stdout: 'helper-container-id\n', stderr: '' }
    }
    if (cmd === 'git') {
      if (args.includes('rev-parse') && args.includes('--is-inside-work-tree')) {
        return { stdout: 'true\n', stderr: '' }
      }
      if (args.includes('status')) return { stdout: '', stderr: '' }
      return { stdout: '', stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'compose') {
      const rest = args.slice(7)
      if (rest[0] === 'ps' && rest.includes('--services')) {
        return { stdout: `${existingServices.join('\n')}\n`, stderr: '' }
      }
      if (rest[0] === 'config' && rest.includes('--services')) {
        const services = options.env?.COMPOSE_PROFILES === '' ? baseServices : targetServices
        return { stdout: `${services.join('\n')}\n`, stderr: '' }
      }
      if (rest[0] === 'ps' && rest.includes('--format')) {
        return { stdout: `${healthyRows()}\n`, stderr: '' }
      }
      return { stdout: '', stderr: '' }
    }
    throw new Error(`unexpected exec: ${cmd} ${args.join(' ')}`)
  }
  const execToFileImpl = async (_cmd, _args, file) => {
    await writeFile(file, 'x'.repeat(256), { mode: 0o600 })
  }

  await performUpdate(job, store, {
    repoDir: repo,
    execTextImpl,
    execToFileImpl,
    hostname: 'updater-test',
  })

  const finished = await store.get(job.id)
  assert.equal(finished.status, 'SUCCEEDED')
  assert.equal(finished.step, 'done')
  assert.match(await readFile(join(repo, '.env'), 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.8\.0$/m)
  assert.match(await readFile(join(repo, '.env'), 'utf8'), /^SECRET=value$/m)

  const composeCalls = calls
    .filter((call) => call.cmd === 'docker' && call.args[0] === 'compose')
    .map((call) => call.args.slice(7))
  const coreUp = composeCalls.find((args) => args[0] === 'up' && args.includes('plane'))
  assert.ok(coreUp, 'expected core compose up call')
  assert.ok(coreUp.includes('console'))
  assert.ok(!coreUp.includes('updater'), 'core reconciliation must not recreate the updater')

  const corePull = composeCalls.find((args) => args[0] === 'pull' && args.includes('plane'))
  assert.ok(corePull)
  assert.ok(!corePull.includes('updater'))
  assert.ok(corePull.includes('console'))
  assert.ok(!corePull.includes('postgres'), 'third-party dependencies are not pulled blindly')

  const selfPull = composeCalls.filter((args) => args[0] === 'pull' && args.includes('updater'))
  assert.equal(selfPull.length, 1)
  assert.equal(
    composeCalls.filter(
      (args) => args[0] === 'up' && args.includes('updater') && !args.includes('plane')
    ).length,
    0,
    'the updater must never drive its own recreate — the client dies at stop'
  )

  // Self-refresh is delegated to a detached one-shot helper container that
  // lives outside the compose project, so killing the updater mid-recreate
  // cannot strand it between stop and create.
  const helper = calls.find((call) => call.cmd === 'docker' && call.args[0] === 'run')
  assert.ok(helper, 'expected a detached docker run helper')
  const hargs = helper.args
  assert.ok(hargs.includes('-d'))
  assert.ok(hargs.includes('--rm'))
  assert.ok(hargs.includes('sha256:beefbeefbeef'), 'helper uses the updater image already local')
  assert.ok(hargs.includes('updater'))
  assert.ok(hargs.includes('up'))
  const socketMount = hargs[hargs.indexOf('-v') + 1]
  assert.equal(socketMount, '/var/run/docker.sock:/var/run/docker.sock')
  const repoMount = hargs[hargs.lastIndexOf('-v') + 1]
  assert.equal(repoMount, `${repo}:${repo}`, 'helper sees the repo at the daemon-visible host path')
  assert.ok(
    composeCalls.indexOf(coreUp) < calls.indexOf(helper),
    'updater self-refresh happens after the core release train converges'
  )

  // Git runs as root inside the container against a host-owned checkout; every
  // invocation must carry the per-repo safe.directory override.
  const gitCalls = calls.filter((call) => call.cmd === 'git')
  assert.ok(gitCalls.length > 0)
  for (const call of gitCalls) {
    assert.deepEqual(call.args.slice(0, 2), ['-c', `safe.directory=${repo}`])
  }
})
