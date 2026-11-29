import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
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

function healthyRows({ failed = [] } = {}) {
  return JSON.stringify(
    ['plane', 'console', 'vrt-host', 'cell-controller', 'vrt-provider', 'vrt-sql'].map(
      (service) => ({
        Service: service,
        State: failed.includes(service) ? 'exited' : 'running',
        Health: failed.includes(service) ? '' : 'healthy',
      })
    )
  )
}

function requirementsText({ extraEnv = [], requiredFiles = [], reconcileRequired = true } = {}) {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      requiredEnv: [
        { key: 'OPENFLARE_IMAGE_TAG' },
        { key: 'OPENFLARE_CONFIG_ROOT' },
        { key: 'OPENFLARE_ENV_FILE' },
        { key: 'POSTGRES_PASSWORD', secret: true },
        { key: 'REDIS_PASSWORD', secret: true },
        { key: 'PLANE_ADMIN_TOKEN', secret: true },
        { key: 'PLANE_SIGNING_SECRET', secret: true },
        { key: 'PLANE_SECRETS_KEY', secret: true },
        { key: 'CONSOLE_AUTH_PASSWORD', secret: true },
        { key: 'OPENFLARE_UPDATER_TOKEN', secret: true, profiles: ['update'] },
        ...extraEnv,
      ],
      requiredFiles,
      reconcile: {
        script: 'scripts/all-in-one-reconcile.mjs',
        required: reconcileRequired,
      },
    },
    null,
    2
  )}\n`
}

function deploymentEnv(configRoot, envFile) {
  return [
    '# authoritative external deployment configuration',
    'OPENFLARE_IMAGE_TAG=v0.7.4',
    `OPENFLARE_CONFIG_ROOT=${configRoot}`,
    `OPENFLARE_ENV_FILE=${envFile}`,
    'POSTGRES_PASSWORD=postgres-secret',
    'REDIS_PASSWORD=redis-secret',
    'PLANE_ADMIN_TOKEN=plane-admin-secret',
    'PLANE_SIGNING_SECRET=plane-signing-secret',
    'PLANE_SECRETS_KEY=plane-secrets-key',
    'CONSOLE_AUTH_PASSWORD=console-password',
    'OPENFLARE_UPDATER_TOKEN=updater-token',
    'COMPOSE_PROFILES=update,customfuture',
    'UNRELATED_OPERATOR_KEY=preserve-me',
    '',
  ].join('\n')
}

async function makeDeployment({ requirements = requirementsText(), reconcileScript = true } = {}) {
  const repo = await mkdtemp(join(tmpdir(), 'openflare-update-repo-'))
  const configRoot = await mkdtemp(join(tmpdir(), 'openflare-update-config-'))
  const envFile = join(configRoot, '.env')
  await mkdir(join(repo, '.git'), { recursive: true })
  await mkdir(join(repo, 'apps', 'updater'), { recursive: true })
  await writeFile(join(repo, 'apps', 'updater', 'release-requirements.json'), requirements)
  if (reconcileScript) {
    await mkdir(join(repo, 'scripts'), { recursive: true })
    await writeFile(
      join(repo, 'scripts', 'all-in-one-reconcile.mjs'),
      '// fixture; performUpdate mocks its execution\n'
    )
  }
  await writeFile(envFile, deploymentEnv(configRoot, envFile), { mode: 0o600 })
  await writeFile(
    join(repo, 'docker-compose.all-in-one.yml'),
    'services:\n  plane:\n    image: example/openflare-plane:${OPENFLARE_IMAGE_TAG:-v0.7.4}\n'
  )
  return { repo, configRoot, envFile, requirements }
}

function makeExecMock(repo, { psRows = healthyRows(), requirements, extraMounts = [] } = {}) {
  const calls = []
  const execTextImpl = async (cmd, args, options = {}) => {
    calls.push({ cmd, args, env: options.env ?? {} })
    if (cmd === 'node') {
      return { stdout: 'reconcile fixture ok\n', stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'inspect' && args.includes('{{json .Mounts}}')) {
      return {
        stdout: JSON.stringify([{ Type: 'bind', Source: repo, Destination: repo }, ...extraMounts]),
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
      if (args.includes('cat-file')) return { stdout: '', stderr: '' }
      if (args.includes('show')) return { stdout: requirements ?? '', stderr: '' }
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
        return { stdout: `${typeof psRows === 'function' ? psRows() : psRows}\n`, stderr: '' }
      }
      return { stdout: '', stderr: '' }
    }
    throw new Error(`unexpected exec: ${cmd} ${args.join(' ')}`)
  }
  const execToFileImpl = async (cmd, args, file, options = {}) => {
    calls.push({ cmd, args, env: options.env ?? {}, outputFile: file })
    await writeFile(file, 'x'.repeat(256), { mode: 0o600 })
  }
  return { calls, execTextImpl, execToFileImpl }
}

async function runUpdate(deployment, target = 'v0.8.0', mockOptions = {}) {
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create(target)
  const mock = makeExecMock(deployment.repo, {
    requirements: deployment.requirements,
    ...mockOptions,
  })

  await performUpdate(job, store, {
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl: mock.execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })
  return { job: await store.get(job.id), mock, state }
}

test('performUpdate uses the external env file, validates requirements, reconciles, then self-refreshes', async () => {
  const deployment = await makeDeployment()
  const { repo, configRoot, envFile } = deployment
  const { job: finished, mock } = await runUpdate(deployment)
  const { calls } = mock

  assert.equal(finished.status, 'SUCCEEDED')
  assert.equal(finished.step, 'done')
  const finalEnv = await readFile(envFile, 'utf8')
  assert.match(finalEnv, /^OPENFLARE_IMAGE_TAG=v0\.8\.0$/m)
  assert.match(finalEnv, /^PLANE_ADMIN_TOKEN=plane-admin-secret$/m)
  assert.match(finalEnv, /^UNRELATED_OPERATOR_KEY=preserve-me$/m)
  assert.equal((await stat(envFile)).mode & 0o777, 0o600)
  await assert.rejects(access(join(repo, '.env')), /ENOENT/)

  const rawComposeCalls = calls.filter(
    (call) => call.cmd === 'docker' && call.args[0] === 'compose'
  )
  assert.ok(rawComposeCalls.length > 0)
  for (const call of rawComposeCalls) {
    const envFlag = call.args.indexOf('--env-file')
    assert.notEqual(envFlag, -1)
    assert.equal(
      call.args[envFlag + 1],
      envFile,
      'every compose invocation uses the exact env file'
    )
    assert.equal(call.env.OPENFLARE_ENV_FILE, envFile)
    assert.equal(call.env.OPENFLARE_CONFIG_ROOT, configRoot)
    assert.equal(
      call.env.OPENFLARE_IMAGE_TAG,
      undefined,
      'process env must never override the pinned file value'
    )
    assert.equal(
      call.env.POSTGRES_PASSWORD,
      undefined,
      'secret interpolation remains in the env file, not updater process env'
    )
  }

  const composeCalls = rawComposeCalls.map((call) => call.args.slice(7))
  const configCalls = rawComposeCalls.filter((call) => call.args.slice(7)[0] === 'config')
  assert.equal(configCalls[0].env.COMPOSE_PROFILES, '')
  assert.equal(configCalls[1].env.COMPOSE_PROFILES, 'update,customfuture')
  const ups = composeCalls.filter((args) => args[0] === 'up')
  // Staged rollout: control plane alone first, runtime chain second, console
  // last — never one big-bang recreate, and never the updater.
  const controlUp = ups.find((args) => args.includes('plane') && !args.includes('vrt-host'))
  const runtimeUp = ups.find((args) => args.includes('vrt-host'))
  const consoleUp = ups.find((args) => args.includes('console') && !args.includes('vrt-host'))
  assert.ok(controlUp, 'expected a control-plane-only up stage')
  assert.ok(runtimeUp, 'expected a runtime up stage')
  assert.ok(consoleUp, 'expected a console up stage')
  assert.deepEqual(
    controlUp.filter((a) => !a.startsWith('-')),
    ['up', 'plane']
  )
  assert.ok(runtimeUp.includes('cell-controller'))
  assert.ok(!runtimeUp.includes('console'), 'console is not part of the runtime stage')
  for (const up of ups) {
    assert.ok(!up.includes('updater'), 'no stage may recreate the updater')
  }
  assert.ok(
    composeCalls.indexOf(controlUp) < composeCalls.indexOf(runtimeUp) &&
      composeCalls.indexOf(runtimeUp) < composeCalls.indexOf(consoleUp),
    'stage order must be control -> runtime -> console'
  )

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

  const showIndex = calls.findIndex((call) => call.cmd === 'git' && call.args.includes('show'))
  const checkoutIndex = calls.findIndex(
    (call) => call.cmd === 'git' && call.args.includes('checkout')
  )
  const backupIndex = calls.findIndex((call) => call.args.includes?.('pg_dump'))
  assert.ok(showIndex !== -1, 'target manifest is read through git show')
  assert.ok(showIndex < checkoutIndex, 'requirements are checked before checkout')
  assert.ok(showIndex < backupIndex, 'requirements are checked before the mutating backup stage')

  const reconcileCalls = calls.filter((call) => call.cmd === 'node')
  assert.equal(reconcileCalls.length, 1)
  const reconcileArgs = reconcileCalls[0].args
  assert.equal(reconcileArgs[reconcileArgs.indexOf('--env-file') + 1], envFile)
  assert.equal(reconcileArgs[reconcileArgs.indexOf('--config-root') + 1], configRoot)
  assert.equal(reconcileArgs[reconcileArgs.indexOf('--target-version') + 1], 'v0.8.0')
  assert.equal(reconcileCalls[0].env.OPENFLARE_IMAGE_TAG, undefined)
  assert.equal(reconcileCalls[0].env.OPENFLARE_TARGET_VERSION, 'v0.8.0')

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
  const volumes = hargs.flatMap((arg, index) => (arg === '-v' ? [hargs[index + 1]] : []))
  assert.ok(volumes.includes('/var/run/docker.sock:/var/run/docker.sock'))
  assert.ok(volumes.includes(`${repo}:${repo}`), 'helper sees the repo at the daemon path')
  assert.ok(
    volumes.includes(`${configRoot}:${configRoot}:ro`),
    'helper sees the atomic env parent/config root at the same path'
  )
  assert.ok(hargs.includes(`OPENFLARE_ENV_FILE=${envFile}`))
  assert.ok(hargs.includes(`OPENFLARE_CONFIG_ROOT=${configRoot}`))
  const helperEnvFile = hargs[hargs.indexOf('--env-file') + 1]
  assert.equal(helperEnvFile, envFile)
  assert.ok(
    composeCalls.indexOf(consoleUp) < calls.indexOf(helper),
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

test('a runtime health failure rolls back env, checkout, reconcile state and services', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    psRows: healthyRows({ failed: ['vrt-host'] }),
  })
  const { calls } = mock

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'runtime')
  assert.match(finished.error, /vrt-host/)
  assert.match(finished.error, /rollback to v0\.7\.4/)

  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
  const checkouts = calls
    .filter((call) => call.cmd === 'git' && call.args.includes('checkout'))
    .map((call) => call.args.at(-1))
  assert.deepEqual(checkouts, ['refs/tags/v0.8.0', 'refs/tags/v0.7.4'])

  const reconcileVersions = calls
    .filter((call) => call.cmd === 'node')
    .map((call) => call.args[call.args.indexOf('--target-version') + 1])
  assert.deepEqual(
    reconcileVersions,
    ['v0.8.0', 'v0.7.4'],
    'rollback re-runs the checked-out release reconcile hook before compose up'
  )

  const upsAfterFailure = calls
    .filter((call) => call.cmd === 'docker' && call.args[0] === 'compose')
    .map((call) => call.args.slice(7))
    .filter((args) => args[0] === 'up')
  assert.ok(upsAfterFailure.length >= 3, 'expected rollback up after the failed stages')
  for (const up of upsAfterFailure) assert.ok(!up.includes('updater'))
})

test('a failure before checkout performs no rollback writes', async () => {
  const deployment = await makeDeployment()
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const mock = makeExecMock(deployment.repo, { requirements: deployment.requirements })
  const execTextImpl = mock.execTextImpl
  const execToFileImpl = async () => {
    throw new Error('pg_dump failed')
  }

  await performUpdate(job, store, {
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl,
    execToFileImpl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
  })

  const finished = await store.get(job.id)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'backup')
  assert.match(finished.error, /no rollback needed/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
    0,
    'nothing was checked out, so rollback must not touch the deployment'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
})

test('missing target-required env and config fail closed before backup or checkout', async () => {
  const requirements = requirementsText({
    extraEnv: [{ key: 'NEW_REQUIRED_ENV' }],
    requiredFiles: [{ path: 'generated/new-config.yml', profiles: ['customfuture'] }],
  })
  const deployment = await makeDeployment({ requirements })
  const { job: finished, mock } = await runUpdate(deployment)

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /required-configuration preflight failed/)
  assert.match(finished.error, /NEW_REQUIRED_ENV/)
  assert.match(finished.error, /generated\/new-config\.yml/)
  assert.match(finished.error, /customfuture/)
  assert.match(finished.error, /no rollback needed/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
    0
  )
  assert.equal(
    mock.calls.filter((call) => call.args.includes?.('pg_dump')).length,
    0,
    'the backup/mutation path must not start when requirements are missing'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
})

test('a file bind-mounted authoritative env file is rejected before mutation', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    extraMounts: [{ Type: 'bind', Source: deployment.envFile, Destination: deployment.envFile }],
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /itself bind-mounted/)
  assert.match(finished.error, /parent config directory/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'compose').length,
    0,
    'compose is never invoked when atomic env replacement would be invisible'
  )
})

test('a checkout-local .env is rejected as the authoritative file', async () => {
  const deployment = await makeDeployment()
  const legacyEnv = join(deployment.repo, '.env')
  await writeFile(legacyEnv, await readFile(deployment.envFile, 'utf8'), { mode: 0o600 })
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  const mock = makeExecMock(deployment.repo, { requirements: deployment.requirements })

  await performUpdate(job, store, {
    repoDir: deployment.repo,
    envFile: legacyEnv,
    configRoot: deployment.configRoot,
    execTextImpl: mock.execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    hostname: 'updater-test',
  })

  const finished = await store.get(job.id)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /inside the release checkout/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'compose').length,
    0,
    'compose is never invoked with a checkout-local env file'
  )
})
