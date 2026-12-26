import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JobStore } from '../lib/jobs.mjs'
import {
  ExtensionInputError,
  normalizeExtensionInstallInput,
  normalizeExtensionUpgradeInput,
  renderExtensionOverride,
  validateDigestPinnedImage,
  registryServerForImage,
} from '../lib/extensionOverride.mjs'
import { RegistryAuthStore } from '../lib/extensionRegistryAuth.mjs'
import {
  createPlaneExtensionAdmin,
  ExtensionPlaneError,
  waitForExtensionRegistration,
} from '../lib/extensionPlane.mjs'
import { selectPullServices, selectUpdateServices } from '../lib/dockerCompose.mjs'
import {
  listInstalledExtensions,
  performExtensionInstall,
  performExtensionRemove,
  performExtensionUpgrade,
} from '../lib/extensions.mjs'

const DIGEST_A = `sha256:${'a'.repeat(64)}`
const DIGEST_B = `sha256:${'b'.repeat(64)}`
const IMAGE_A = `registry.example.test/example/extension@${DIGEST_A}`
const IMAGE_B = `registry.example.test/example/extension@${DIGEST_B}`

async function makeDeployment() {
  const root = await mkdtemp(join(tmpdir(), 'openflare-extension-test-'))
  const configRoot = join(root, 'config')
  const stateDir = join(root, 'state')
  const repoDir = join(root, 'repo')
  await mkdir(configRoot, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await mkdir(repoDir, { recursive: true })
  const envFile = join(configRoot, '.env')
  await writeFile(
    envFile,
    'OPENFLARE_IMAGE_TAG=v1.2.3\nOPENFLARE_CONFIG_ROOT=' +
      configRoot +
      '\nOPENFLARE_ENV_FILE=' +
      envFile +
      '\nCOMPOSE_PROFILES=update\n',
    { mode: 0o600 }
  )
  return { root, configRoot, stateDir, repoDir, envFile }
}

function fakeExec({ repoDir, failUp = false, failRegistration = false } = {}) {
  const calls = []
  let upCount = 0
  const execTextImpl = async (command, args, options = {}) => {
    calls.push({ command, args, env: options.env })
    if (command === 'docker' && args[0] === 'inspect') {
      return {
        stdout: JSON.stringify([{ Type: 'bind', Source: repoDir, Destination: repoDir }]),
        stderr: '',
      }
    }
    if (command === 'docker' && args[0] === 'pull') {
      if (options.env?.DOCKER_CONFIG) {
        const config = JSON.parse(
          await readFile(join(options.env.DOCKER_CONFIG, 'config.json'), 'utf8')
        )
        calls.push({ dockerConfig: config, dockerConfigDir: options.env.DOCKER_CONFIG })
      }
      return { stdout: '', stderr: '' }
    }
    if (command === 'docker' && args[0] === 'compose' && args.includes('up')) {
      upCount += 1
      if (failUp && upCount === 1) throw new Error('compose up --wait failed')
      return { stdout: '', stderr: '' }
    }
    if (command === 'docker' && args[0] === 'compose' && args.includes('ps')) {
      return {
        stdout: JSON.stringify([
          { Service: 'ext-sample', ID: 'container-sample', Name: 'project-ext-sample-1' },
          { Service: 'unrelated', ID: 'container-unrelated', Name: 'project-unrelated-1' },
        ]),
        stderr: '',
      }
    }
    if (command === 'docker' && args[0] === 'compose' && args.includes('stop')) {
      return { stdout: '', stderr: '' }
    }
    if (command === 'docker' && args[0] === 'compose' && args.includes('rm')) {
      return { stdout: '', stderr: '' }
    }
    if (command === 'docker' && (args[0] === 'rm' || args[0] === 'stop')) {
      return { stdout: '', stderr: '' }
    }
    if (command === 'docker' && args[0] === 'exec') {
      if (failRegistration) throw new Error('plane exec failed')
      return { stdout: JSON.stringify({ status: 200, text: '{}' }), stderr: '' }
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`)
  }
  return { calls, execTextImpl }
}

function fakePlaneAdmin({
  extensions = [],
  listError = null,
  revokeError = null,
  deregisterError = null,
  createError = null,
} = {}) {
  const state = { created: [], revoked: [], sweeps: [], deregistered: [], listCalls: 0 }
  // Every read is one plane tick later, so a container that is "running"
  // keeps moving lastSeenAt and lastHeartbeatAt forward like a heartbeating
  // extension would.
  const snapshot = () => {
    state.listCalls += 1
    if (listError) throw listError
    const seen = new Date(Date.UTC(2026, 0, 1) + state.listCalls * 1000).toISOString()
    return extensions.map((entry) => ({ lastSeenAt: seen, lastHeartbeatAt: seen, ...entry }))
  }
  return {
    state,
    admin: {
      async createCredential({ id, scopes }) {
        if (createError) throw createError
        const credential = { token: `ofe_${id}_credential_secret`, credentialId: `cred-${id}` }
        state.created.push({ id, scopes, credential })
        return credential
      },
      async revokeCredential({ credentialId, id }) {
        if (revokeError) throw revokeError
        state.revoked.push({ credentialId, id })
        return true
      },
      async revokeUpdaterCredentials({ id }) {
        if (revokeError) throw revokeError
        state.sweeps.push({ id })
        return 0
      },
      async deregister({ id }) {
        if (deregisterError) throw deregisterError
        state.deregistered.push({ id })
        return { deregistered: true, credentialsRevoked: 1 }
      },
      async listExtensions() {
        return snapshot()
      },
      async getExtension({ id }) {
        return snapshot().find((entry) => entry.id === id) ?? null
      },
    },
  }
}

async function makeJob(stateDir, id) {
  const store = new JobStore(stateDir)
  await store.init()
  const job = await store.create(`ext-${id}`)
  job.kind = 'extension.install'
  await store.save(job)
  return { store, job }
}

function optionsFor(deployment, input, extras = {}) {
  return {
    repoDir: deployment.repoDir,
    composeFile: 'docker-compose.all-in-one.yml',
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    stateDir: deployment.stateDir,
    hostname: 'updater-test',
    input,
    ...extras,
  }
}

test('digest-pinned image validation rejects tags and malformed digests', () => {
  assert.equal(validateDigestPinnedImage(IMAGE_A), IMAGE_A)
  assert.equal(
    validateDigestPinnedImage(`localhost:5000/ext@${DIGEST_A}`),
    `localhost:5000/ext@${DIGEST_A}`
  )
  for (const bad of [
    'registry.example.test/example/extension:latest',
    `registry.example.test/example/extension:latest@${DIGEST_A}`,
    `registry.example.test/example/extension@sha256:${'A'.repeat(64)}`,
    `registry.example.test/example/extension@sha256:abc`,
    `-rm@${DIGEST_A}`,
    `registry.example.test/../ext@${DIGEST_A}`,
    `a@${DIGEST_A}@${DIGEST_A}`,
  ]) {
    assert.throws(() => validateDigestPinnedImage(bad), ExtensionInputError, bad)
  }
})

test('install input is strict and rejects privileged or unsafe fields', () => {
  const normalized = normalizeExtensionInstallInput({
    id: 'sample-ext',
    image: IMAGE_A,
    scopes: ['kv:read', 'workers:write', 'kv:read'],
    env: { FOO: 'bar', COUNT: 2 },
  })
  assert.deepEqual(normalized, {
    id: 'sample-ext',
    image: IMAGE_A,
    scopes: ['kv:read', 'workers:write'],
    env: { FOO: 'bar', COUNT: '2' },
  })
  assert.throws(
    () =>
      normalizeExtensionInstallInput({
        id: 'sample-ext',
        image: IMAGE_A,
        scopes: ['kv:read'],
        privileged: true,
      }),
    /unknown field/
  )
  assert.throws(
    () =>
      normalizeExtensionInstallInput({
        id: 'Sample',
        image: IMAGE_A,
        scopes: ['kv:read'],
      }),
    /lowercase slug/
  )
  assert.throws(
    () =>
      normalizeExtensionInstallInput({
        id: '../../updater',
        image: IMAGE_A,
        scopes: ['kv:read'],
      }),
    /lowercase slug/
  )
  assert.throws(
    () =>
      normalizeExtensionInstallInput({
        id: 'sample',
        image: IMAGE_A,
        scopes: ['kv:read'],
        env: { OPENFLARE_EXTENSION_ID: 'spoof' },
      }),
    /reserved/
  )
  assert.throws(
    () =>
      normalizeExtensionInstallInput({
        id: 'sample',
        image: IMAGE_A,
        scopes: ['not a scope'],
      }),
    /scopes/
  )
  assert.throws(
    () => normalizeExtensionUpgradeInput({ id: 'sample', image: IMAGE_B, env: { A: '1' } }),
    /unknown field/
  )
})

test('generated override enforces the security envelope and digest-only image', () => {
  const yaml = renderExtensionOverride({
    id: 'sample-ext',
    image: IMAGE_A,
    env: { HELLO: 'line\\nvalue "quoted"', ZED: 'last' },
    credentialFile: '/var/lib/openflare/extensions/sample-ext/secret/credential',
  })
  assert.match(yaml, /^services:\n {2}ext-sample-ext:/m)
  assert.match(yaml, new RegExp(`image: "${IMAGE_A.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`))
  assert.match(yaml, /restart: unless-stopped/)
  assert.match(yaml, /read_only: true/)
  assert.match(yaml, /cap_drop:\n {6}- ALL/)
  assert.match(yaml, /no-new-privileges:true/)
  assert.match(yaml, /mem_limit: "256m"/)
  assert.match(yaml, /cpus: "1"/)
  assert.match(yaml, /pids_limit: 128/)
  assert.match(yaml, /networks:\n {6}- extensions/)
  assert.match(yaml, /networks:\n {2}extensions:\n {4}internal: true/)
  assert.match(
    yaml,
    /secrets:\n {6}- source: ext_sample_ext_credential\n {8}target: extension_credential/
  )
  assert.match(yaml, /^ {2}ext_sample_ext_credential:\n {4}file: "\/var\/lib/m)
  assert.match(yaml, /OPENFLARE_EXTENSION_ID: "sample-ext"/)
  assert.match(yaml, /OPENFLARE_EXTENSION_CREDENTIAL_FILE: "\/run\/secrets\/extension_credential"/)
  assert.match(yaml, /HELLO: "line\\\\nvalue \\"quoted\\""/)
  assert.match(yaml, /ZED: "last"/)
  assert.ok(yaml.indexOf('HELLO') < yaml.indexOf('ZED'), 'env keys are deterministic')
  const interpolated = renderExtensionOverride({
    id: 'sample-ext',
    image: IMAGE_A,
    env: { LEAK: '${PLANE_ADMIN_TOKEN}', PRICE: 'a$b' },
    credentialFile: '/var/lib/openflare/extensions/sample-ext/secret/credential',
  })
  assert.match(
    interpolated,
    /LEAK: "\$\$\{PLANE_ADMIN_TOKEN\}"/,
    'compose must not interpolate env values'
  )
  assert.match(interpolated, /PRICE: "a\$\$b"/)
  assert.doesNotMatch(yaml, /privileged/)
  assert.doesNotMatch(yaml, /docker\.sock/)
  assert.doesNotMatch(yaml, /\/var\/run\/docker/)
  assert.doesNotMatch(yaml, /^\s*volumes:/m)
  assert.doesNotMatch(yaml, /^\s*ports:/m)
  assert.doesNotMatch(yaml, /healthcheck:/)
  assert.throws(
    () =>
      renderExtensionOverride({
        id: 'sample',
        image: 'registry.example.test/ext:latest',
        env: {},
        credentialFile: '/tmp/credential',
      }),
    /digest/
  )
})

test('registry auth key follows Docker CLI registry resolution', () => {
  const hub = 'https://index.docker.io/v1/'
  assert.equal(
    registryServerForImage(
      'acme/ext@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    ),
    hub
  )
  assert.equal(
    registryServerForImage(
      'redis.v2@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    ),
    hub
  )
  assert.equal(
    registryServerForImage(
      'docker.io/acme/ext@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    ),
    hub
  )
  assert.equal(
    registryServerForImage(
      'index.docker.io/acme/ext@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    ),
    hub
  )
  assert.equal(
    registryServerForImage(
      'registry-1.docker.io/acme/ext@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    ),
    hub
  )
  assert.equal(
    registryServerForImage(
      'ghcr.io/acme/ext@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    ),
    'ghcr.io'
  )
  assert.equal(
    registryServerForImage(
      'localhost:5000/ext@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    ),
    'localhost:5000'
  )
})

test('registry auth store encrypts credentials at rest and binds them to the extension id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-extension-auth-'))
  try {
    const store = new RegistryAuthStore(dir)
    await store.set('alpha', {
      username: 'robot',
      password: 'super-secret-token',
      server: 'registry.example.test',
    })
    const file = join(dir, 'extensions', 'registry-auth', 'alpha.json')
    const raw = await readFile(file, 'utf8')
    assert.doesNotMatch(raw, /super-secret-token/)
    assert.doesNotMatch(raw, /robot/)
    assert.deepEqual(await store.get('alpha'), {
      username: 'robot',
      password: 'super-secret-token',
      server: 'registry.example.test',
    })
    assert.equal(await store.get('missing'), null)
    // Copying an encrypted record under another extension id must fail the
    // additional-authenticated-data check rather than decrypting it.
    await writeFile(join(dir, 'extensions', 'registry-auth', 'beta.json'), raw)
    await assert.rejects(store.get('beta'), /unreadable or was tampered/)
    await store.delete('alpha')
    assert.equal(await store.get('alpha'), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('install pulls, creates credential, writes guarded override, waits for healthy registration', async () => {
  const deployment = await makeDeployment()
  try {
    const { store, job } = await makeJob(deployment.stateDir, 'sample')
    const fake = fakeExec({ repoDir: deployment.repoDir })
    const plane = fakePlaneAdmin({
      extensions: [
        {
          id: 'sample',
          status: 'healthy',
          version: '0.1.0',
          registeredAt: new Date().toISOString(),
        },
      ],
    })
    await performExtensionInstall(job, store, {
      ...optionsFor(
        deployment,
        {
          id: 'sample',
          image: IMAGE_A,
          scopes: ['kv:read', 'workers:write'],
          env: { GREETING: 'hello' },
          registryAuth: {
            username: 'robot',
            password: 'registry-password-secret',
            server: 'registry.example.test',
          },
        },
        {
          execTextImpl: fake.execTextImpl,
          planeAdmin: plane.admin,
          registrationTimeoutMs: 100,
          pollIntervalMs: 1,
        }
      ),
    })
    const finished = await store.get(job.id)
    assert.equal(finished.status, 'SUCCEEDED')
    assert.equal(finished.extension?.id, undefined) // server owns job metadata; no secret in job state
    assert.equal(plane.state.created.length, 1)
    assert.deepEqual(plane.state.created[0], {
      id: 'sample',
      scopes: ['kv:read', 'workers:write'],
      credential: plane.state.created[0].credential,
    })

    const dir = join(deployment.configRoot, 'extensions', 'sample')
    const override = await readFile(join(dir, 'extension.yml'), 'utf8')
    assert.ok(override.includes(IMAGE_A))
    assert.doesNotMatch(override, /privileged|docker\.sock|volumes:/)
    assert.ok(override.includes('GREETING: "hello"'))
    assert.equal(
      await readFile(join(dir, 'secret', 'credential'), 'utf8'),
      'ofe_sample_credential_secret'
    )
    assert.equal((await stat(join(dir, 'secret'))).mode & 0o777, 0o700)
    assert.equal((await stat(join(dir, 'secret', 'credential'))).mode & 0o777, 0o444)
    const metadata = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
    assert.equal(metadata.id, 'sample')
    assert.equal(metadata.image, IMAGE_A)
    assert.equal(metadata.version, '0.1.0')
    assert.equal(metadata.env.GREETING, 'hello')
    assert.equal(metadata.credentialId, 'cred-sample')
    assert.equal(finished.result.version, '0.1.0')

    const listed = await listInstalledExtensions({ configRoot: deployment.configRoot })
    assert.deepEqual(listed, [
      {
        id: 'sample',
        image: IMAGE_A,
        version: '0.1.0',
        scopes: ['kv:read', 'workers:write'],
        service: 'ext-sample',
        installedAt: metadata.installedAt,
        updatedAt: metadata.updatedAt,
        cleanupPending: null,
      },
    ])
    assert.equal(JSON.stringify(listed).includes('credential_secret'), false)
    assert.equal(JSON.stringify(listed).includes('registry-password-secret'), false)

    const pull = fake.calls.find((call) => call.args?.[0] === 'pull')
    assert.ok(pull)
    assert.ok(pull.args.includes(IMAGE_A))
    assert.equal(JSON.stringify(pull.args).includes('registry-password-secret'), false)
    const configCall = fake.calls.find((call) => call.dockerConfig)
    assert.ok(configCall)
    assert.equal(
      configCall.dockerConfig.auths['registry.example.test'].auth,
      Buffer.from('robot:registry-password-secret').toString('base64')
    )
    assert.equal(
      existsSync(configCall.dockerConfigDir),
      false,
      'temporary Docker config is removed'
    )

    const up = fake.calls.find((call) => call.args?.includes('up'))
    assert.ok(up)
    assert.ok(up.args.includes('--no-deps'))
    assert.ok(up.args.includes('--wait'))
    assert.ok(up.args.includes('ext-sample'))

    const authFile = join(deployment.stateDir, 'extensions', 'registry-auth', 'sample.json')
    const authRaw = await readFile(authFile, 'utf8')
    assert.doesNotMatch(authRaw, /registry-password-secret/)
    assert.doesNotMatch(
      JSON.stringify(finished.log),
      /registry-password-secret|ofe_sample_credential_secret/
    )
  } finally {
    await rm(deployment.root, { recursive: true, force: true })
  }
})

test('failed install rolls back the service, override, credential and stored registry auth', async () => {
  const deployment = await makeDeployment()
  try {
    const { store, job } = await makeJob(deployment.stateDir, 'broken')
    const fake = fakeExec({ repoDir: deployment.repoDir, failUp: true })
    const plane = fakePlaneAdmin()
    await performExtensionInstall(job, store, {
      ...optionsFor(
        deployment,
        {
          id: 'broken',
          image: IMAGE_A,
          scopes: ['kv:read'],
          env: {},
          registryAuth: {
            username: 'robot',
            password: 'rollback-password-secret',
            server: 'registry.example.test',
          },
        },
        {
          execTextImpl: fake.execTextImpl,
          planeAdmin: plane.admin,
          registrationTimeoutMs: 50,
          pollIntervalMs: 1,
        }
      ),
    })
    const finished = await store.get(job.id)
    assert.equal(finished.status, 'FAILED')
    assert.match(finished.error, /compose up --wait failed/)
    assert.equal(JSON.stringify(finished).includes('rollback-password-secret'), false)
    assert.equal(JSON.stringify(finished).includes('ofe_broken_credential_secret'), false)

    assert.deepEqual(plane.state.revoked, [{ credentialId: 'cred-broken', id: 'broken' }])
    assert.deepEqual(plane.state.sweeps, [{ id: 'broken' }], 'updater-minted keys are swept')
    assert.ok(
      fake.calls.some((call) => call.args?.includes('compose') && call.args?.includes('rm')),
      'the failed service is stopped and removed'
    )
    const dir = join(deployment.configRoot, 'extensions', 'broken')
    assert.equal(existsSync(join(dir, 'extension.yml')), false)
    assert.equal(existsSync(join(dir, 'secret')), false)
    assert.equal(existsSync(join(dir, 'state.json')), false)
    assert.equal(
      existsSync(join(deployment.stateDir, 'extensions', 'registry-auth', 'broken.json')),
      false
    )
    assert.deepEqual(await listInstalledExtensions({ configRoot: deployment.configRoot }), [])
  } finally {
    await rm(deployment.root, { recursive: true, force: true })
  }
})

test('install whose credential create fails sweeps keys the plane may have committed', async () => {
  const deployment = await makeDeployment()
  try {
    const { store, job } = await makeJob(deployment.stateDir, 'lost')
    const plane = fakePlaneAdmin({ createError: new Error('plane request timed out') })
    await performExtensionInstall(job, store, {
      ...optionsFor(
        deployment,
        { id: 'lost', image: IMAGE_A, scopes: ['kv:read'], env: {} },
        {
          execTextImpl: fakeExec({ repoDir: deployment.repoDir }).execTextImpl,
          planeAdmin: plane.admin,
          registrationTimeoutMs: 50,
          pollIntervalMs: 1,
        }
      ),
    })
    const finished = await store.get(job.id)
    assert.equal(finished.status, 'FAILED')
    assert.match(finished.error, /timed out/)
    assert.doesNotMatch(finished.error, /rollback incomplete/)
    assert.deepEqual(plane.state.revoked, [])
    assert.deepEqual(plane.state.sweeps, [{ id: 'lost' }])
    assert.equal(existsSync(join(deployment.configRoot, 'extensions', 'lost', 'state.json')), false)
  } finally {
    await rm(deployment.root, { recursive: true, force: true })
  }
})

test('install fails and rolls back when the extension never registers healthy', async () => {
  const deployment = await makeDeployment()
  try {
    const { store, job } = await makeJob(deployment.stateDir, 'silent')
    const fake = fakeExec({ repoDir: deployment.repoDir })
    const plane = fakePlaneAdmin({ extensions: [{ id: 'silent', status: 'offline' }] })
    await performExtensionInstall(job, store, {
      ...optionsFor(
        deployment,
        { id: 'silent', image: IMAGE_A, scopes: ['kv:read'], env: {} },
        {
          execTextImpl: fake.execTextImpl,
          planeAdmin: plane.admin,
          registrationTimeoutMs: 15,
          pollIntervalMs: 1,
        }
      ),
    })
    const finished = await store.get(job.id)
    assert.equal(finished.status, 'FAILED')
    assert.match(finished.error, /did not register healthy/)
    assert.ok(finished.error.includes('offline'))
    assert.deepEqual(plane.state.revoked, [{ credentialId: 'cred-silent', id: 'silent' }])
    assert.equal(
      existsSync(join(deployment.configRoot, 'extensions', 'silent', 'extension.yml')),
      false
    )
    assert.equal(existsSync(join(deployment.configRoot, 'extensions', 'silent', 'secret')), false)
  } finally {
    await rm(deployment.root, { recursive: true, force: true })
  }
})

test('upgrade replaces the digest, keeps config and env, and restores the old override on failure', async () => {
  const deployment = await makeDeployment()
  try {
    const install = await makeJob(deployment.stateDir, 'sample')
    const installFake = fakeExec({ repoDir: deployment.repoDir })
    const installPlane = fakePlaneAdmin({
      extensions: [{ id: 'sample', status: 'healthy' }],
    })
    await performExtensionInstall(install.job, install.store, {
      ...optionsFor(
        deployment,
        {
          id: 'sample',
          image: IMAGE_A,
          scopes: ['kv:read'],
          env: { KEEP: 'me' },
        },
        {
          execTextImpl: installFake.execTextImpl,
          planeAdmin: installPlane.admin,
          registrationTimeoutMs: 100,
          pollIntervalMs: 1,
        }
      ),
    })
    assert.equal((await install.store.get(install.job.id)).status, 'SUCCEEDED')

    // Successful upgrade keeps the credential id and environment.
    const upgrade = await makeJob(deployment.stateDir, 'sample')
    upgrade.job.kind = 'extension.upgrade'
    await upgrade.store.save(upgrade.job)
    const upgradeFake = fakeExec({ repoDir: deployment.repoDir })
    const upgradePlane = fakePlaneAdmin({
      extensions: [{ id: 'sample', status: 'healthy', version: '0.2.0' }],
    })
    await performExtensionUpgrade(upgrade.job, upgrade.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', image: IMAGE_B },
        {
          execTextImpl: upgradeFake.execTextImpl,
          planeAdmin: upgradePlane.admin,
          registrationTimeoutMs: 100,
          pollIntervalMs: 1,
        }
      ),
    })
    assert.equal((await upgrade.store.get(upgrade.job.id)).status, 'SUCCEEDED')
    const overridePath = join(deployment.configRoot, 'extensions', 'sample', 'extension.yml')
    assert.ok((await readFile(overridePath, 'utf8')).includes(IMAGE_B))
    const metadata = JSON.parse(
      await readFile(join(deployment.configRoot, 'extensions', 'sample', 'state.json'), 'utf8')
    )
    assert.equal(metadata.image, IMAGE_B)
    assert.equal(metadata.credentialId, 'cred-sample')
    assert.equal(metadata.env.KEEP, 'me')
    assert.equal(metadata.version, '0.2.0')
    assert.equal((await upgrade.store.get(upgrade.job.id)).result.version, '0.2.0')

    // Failed upgrade puts the previous override back and re-creates it.
    const failed = await makeJob(deployment.stateDir, 'sample')
    failed.job.kind = 'extension.upgrade'
    await failed.store.save(failed.job)
    const failingFake = fakeExec({ repoDir: deployment.repoDir, failUp: true })
    const failingPlane = fakePlaneAdmin({
      extensions: [{ id: 'sample', status: 'healthy' }],
    })
    await performExtensionUpgrade(failed.job, failed.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', image: IMAGE_A },
        {
          execTextImpl: failingFake.execTextImpl,
          planeAdmin: failingPlane.admin,
          registrationTimeoutMs: 100,
          pollIntervalMs: 1,
        }
      ),
    })
    const failedJob = await failed.store.get(failed.job.id)
    assert.equal(failedJob.status, 'FAILED')
    const restored = await readFile(overridePath, 'utf8')
    assert.ok(restored.includes(IMAGE_B), 'previous image override is restored')
    assert.equal(JSON.stringify(failedJob).includes('ofe_sample_credential_secret'), false)
    assert.equal(JSON.stringify(failedJob.log).includes('ofe_sample_credential_secret'), false)
    assert.equal(
      failingPlane.state.revoked.length,
      0,
      'upgrade failure never revokes the credential'
    )
  } finally {
    await rm(deployment.root, { recursive: true, force: true })
  }
})

test('upgrade rolls back when re-registration is healthy but has no fresh heartbeat', async () => {
  const deployment = await makeDeployment()
  try {
    const install = await makeJob(deployment.stateDir, 'sample')
    const installFake = fakeExec({ repoDir: deployment.repoDir })
    const installPlane = fakePlaneAdmin({
      extensions: [{ id: 'sample', status: 'healthy', version: '0.1.0' }],
    })
    await performExtensionInstall(install.job, install.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', image: IMAGE_A, scopes: ['kv:read'], env: {} },
        {
          execTextImpl: installFake.execTextImpl,
          planeAdmin: installPlane.admin,
          registrationTimeoutMs: 100,
          pollIntervalMs: 1,
        }
      ),
    })
    assert.equal((await install.store.get(install.job.id)).status, 'SUCCEEDED')
    const overridePath = join(deployment.configRoot, 'extensions', 'sample', 'extension.yml')
    const previousOverride = await readFile(overridePath, 'utf8')

    const upgrade = await makeJob(deployment.stateDir, 'sample')
    upgrade.job.kind = 'extension.upgrade'
    await upgrade.store.save(upgrade.job)
    const stalePlane = fakePlaneAdmin({
      extensions: [
        {
          id: 'sample',
          status: 'healthy',
          version: '2.0.0',
          lastHeartbeatAt: '2025-12-31T00:00:00.000Z',
        },
      ],
    })
    await performExtensionUpgrade(upgrade.job, upgrade.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', image: IMAGE_B },
        {
          execTextImpl: fakeExec({ repoDir: deployment.repoDir }).execTextImpl,
          planeAdmin: stalePlane.admin,
          registrationTimeoutMs: 15,
          pollIntervalMs: 1,
        }
      ),
    })
    const failedJob = await upgrade.store.get(upgrade.job.id)
    assert.equal(failedJob.status, 'FAILED')
    assert.match(failedJob.error, /did not register healthy/)
    assert.match(failedJob.error, /without a fresh healthy heartbeat/)
    assert.equal(await readFile(overridePath, 'utf8'), previousOverride)
    assert.equal(stalePlane.state.revoked.length, 0)
  } finally {
    await rm(deployment.root, { recursive: true, force: true })
  }
})

test('remove stops the service, deregisters the extension, keeps config unless purged', async () => {
  const deployment = await makeDeployment()
  try {
    const install = await makeJob(deployment.stateDir, 'sample')
    const installFake = fakeExec({ repoDir: deployment.repoDir })
    const plane = fakePlaneAdmin({ extensions: [{ id: 'sample', status: 'healthy' }] })
    await performExtensionInstall(install.job, install.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', image: IMAGE_A, scopes: ['kv:read'], env: {} },
        {
          execTextImpl: installFake.execTextImpl,
          planeAdmin: plane.admin,
          registrationTimeoutMs: 100,
          pollIntervalMs: 1,
        }
      ),
    })
    const dir = join(deployment.configRoot, 'extensions', 'sample')
    await mkdir(join(dir, 'config'), { recursive: true })
    await writeFile(join(dir, 'config', 'kept.txt'), 'keep me')

    const remove = await makeJob(deployment.stateDir, 'sample')
    remove.job.kind = 'extension.remove'
    await remove.store.save(remove.job)
    const removeFake = fakeExec({ repoDir: deployment.repoDir })
    await performExtensionRemove(remove.job, remove.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', purge: false },
        { execTextImpl: removeFake.execTextImpl, planeAdmin: plane.admin }
      ),
    })
    assert.equal((await remove.store.get(remove.job.id)).status, 'SUCCEEDED')
    assert.deepEqual(plane.state.deregistered, [{ id: 'sample' }])
    assert.ok(removeFake.calls.some((call) => call.args?.includes('rm')))
    assert.equal(existsSync(join(dir, 'extension.yml')), false)
    assert.equal(existsSync(join(dir, 'secret')), false)
    assert.equal(existsSync(join(dir, 'state.json')), false)
    assert.equal(await readFile(join(dir, 'config', 'kept.txt'), 'utf8'), 'keep me')

    // A second remove is refused because the extension is no longer installed.
    const second = await makeJob(deployment.stateDir, 'sample')
    await performExtensionRemove(second.job, second.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', purge: true },
        {
          execTextImpl: fakeExec({ repoDir: deployment.repoDir }).execTextImpl,
          planeAdmin: plane.admin,
        }
      ),
    })
    assert.equal((await second.store.get(second.job.id)).status, 'FAILED')

    // Install again, then purge removes the kept config tree too.
    const reinstall = await makeJob(deployment.stateDir, 'sample')
    await performExtensionInstall(reinstall.job, reinstall.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', image: IMAGE_A, scopes: ['kv:read'], env: {} },
        {
          execTextImpl: fakeExec({ repoDir: deployment.repoDir }).execTextImpl,
          planeAdmin: fakePlaneAdmin({ extensions: [{ id: 'sample', status: 'healthy' }] }).admin,
          registrationTimeoutMs: 100,
          pollIntervalMs: 1,
        }
      ),
    })
    const purge = await makeJob(deployment.stateDir, 'sample')
    await performExtensionRemove(purge.job, purge.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', purge: true },
        {
          execTextImpl: fakeExec({ repoDir: deployment.repoDir }).execTextImpl,
          planeAdmin: plane.admin,
        }
      ),
    })
    assert.equal((await purge.store.get(purge.job.id)).status, 'SUCCEEDED')
    assert.equal(existsSync(dir), false)
  } finally {
    await rm(deployment.root, { recursive: true, force: true })
  }
})

test('core update selection ignores installed extension services and preserves them', () => {
  const baseServices = ['postgres', 'plane', 'console', 'updater']
  const targetServices = ['postgres', 'plane', 'console', 'updater']
  const existingServices = [...baseServices, 'ext-sample', 'ext-other']
  const selected = selectUpdateServices({ baseServices, targetServices, existingServices })
  assert.deepEqual(
    selected,
    baseServices.filter((service) => service !== 'updater')
  )
  assert.equal(selected.includes('ext-sample'), false)
  assert.deepEqual(selectPullServices([...selected, 'ext-sample']), ['plane', 'console'])
})

test('remove falls back to project-scoped container enumeration when the override is gone', async () => {
  const deployment = await makeDeployment()
  try {
    const install = await makeJob(deployment.stateDir, 'sample')
    const plane = fakePlaneAdmin({ extensions: [{ id: 'sample', status: 'healthy' }] })
    await performExtensionInstall(install.job, install.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', image: IMAGE_A, scopes: ['kv:read'], env: {} },
        {
          execTextImpl: fakeExec({ repoDir: deployment.repoDir }).execTextImpl,
          planeAdmin: plane.admin,
          registrationTimeoutMs: 100,
          pollIntervalMs: 1,
        }
      ),
    })
    await rm(join(deployment.configRoot, 'extensions', 'sample', 'extension.yml'))

    const remove = await makeJob(deployment.stateDir, 'sample')
    const removeFake = fakeExec({ repoDir: deployment.repoDir })
    await performExtensionRemove(remove.job, remove.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', purge: false },
        { execTextImpl: removeFake.execTextImpl, planeAdmin: plane.admin }
      ),
    })
    assert.equal((await remove.store.get(remove.job.id)).status, 'SUCCEEDED')
    const stopCall = removeFake.calls.find((call) => call.args?.[0] === 'stop')
    const rmCall = removeFake.calls.find((call) => call.args?.[0] === 'rm')
    assert.deepEqual(stopCall.args, ['stop', 'container-sample'])
    assert.deepEqual(rmCall.args, ['rm', 'container-sample'])
    assert.ok(removeFake.calls.some((call) => call.args?.includes('--orphans=true')))
  } finally {
    await rm(deployment.root, { recursive: true, force: true })
  }
})

test('failed install with revoke failure keeps cleanup metadata and redacts the token', async () => {
  const deployment = await makeDeployment()
  try {
    const { store, job } = await makeJob(deployment.stateDir, 'leaky')
    const fake = fakeExec({ repoDir: deployment.repoDir, failUp: true })
    const plane = fakePlaneAdmin({
      revokeError: new Error('revoke failed for ofe_leaky_credential_secret'),
    })
    await performExtensionInstall(job, store, {
      ...optionsFor(
        deployment,
        { id: 'leaky', image: IMAGE_A, scopes: ['kv:read'], env: {} },
        {
          execTextImpl: fake.execTextImpl,
          planeAdmin: plane.admin,
          registrationTimeoutMs: 50,
          pollIntervalMs: 1,
        }
      ),
    })
    const finished = await store.get(job.id)
    assert.equal(finished.status, 'FAILED')
    assert.match(finished.error, /credential revoke failed/)
    assert.match(finished.error, /rollback incomplete/)
    assert.equal(JSON.stringify(finished).includes('ofe_leaky_credential_secret'), false)
    const state = JSON.parse(
      await readFile(join(deployment.configRoot, 'extensions', 'leaky', 'state.json'), 'utf8')
    )
    assert.equal(state.cleanupPending, 'credential_revoke')
    assert.equal(state.credentialId, 'cred-leaky')
    // list still exposes the pending cleanup without leaking credential data
    const listed = await listInstalledExtensions({ configRoot: deployment.configRoot })
    assert.equal(listed[0].cleanupPending, 'credential_revoke')
    assert.equal(JSON.stringify(listed).includes('cred-leaky'), false)

    // Upgrade refuses until the pending cleanup is resolved through remove.
    const upgrade = await makeJob(deployment.stateDir, 'leaky')
    await performExtensionUpgrade(upgrade.job, upgrade.store, {
      ...optionsFor(
        deployment,
        { id: 'leaky', image: IMAGE_B },
        {
          execTextImpl: fakeExec({ repoDir: deployment.repoDir }).execTextImpl,
          planeAdmin: plane.admin,
          registrationTimeoutMs: 50,
          pollIntervalMs: 1,
        }
      ),
    })
    const upgradeJob = await upgrade.store.get(upgrade.job.id)
    assert.equal(upgradeJob.status, 'FAILED')
    assert.match(upgradeJob.error, /pending cleanup/)
  } finally {
    await rm(deployment.root, { recursive: true, force: true })
  }
})

test('failed deregister keeps metadata so remove can be retried', async () => {
  const deployment = await makeDeployment()
  try {
    const install = await makeJob(deployment.stateDir, 'sample')
    const plane = fakePlaneAdmin({ extensions: [{ id: 'sample', status: 'healthy' }] })
    await performExtensionInstall(install.job, install.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', image: IMAGE_A, scopes: ['kv:read'], env: {} },
        {
          execTextImpl: fakeExec({ repoDir: deployment.repoDir }).execTextImpl,
          planeAdmin: plane.admin,
          registrationTimeoutMs: 100,
          pollIntervalMs: 1,
        }
      ),
    })
    const failingPlane = fakePlaneAdmin({
      deregisterError: new Error('plane temporarily unavailable'),
    })
    const remove = await makeJob(deployment.stateDir, 'sample')
    await performExtensionRemove(remove.job, remove.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', purge: false },
        {
          execTextImpl: fakeExec({ repoDir: deployment.repoDir }).execTextImpl,
          planeAdmin: failingPlane.admin,
        }
      ),
    })
    assert.equal((await remove.store.get(remove.job.id)).status, 'FAILED')
    const stateFile = join(deployment.configRoot, 'extensions', 'sample', 'state.json')
    assert.equal(existsSync(stateFile), true, 'credential id stays retryable')
    const retry = await makeJob(deployment.stateDir, 'sample')
    await performExtensionRemove(retry.job, retry.store, {
      ...optionsFor(
        deployment,
        { id: 'sample', purge: false },
        {
          execTextImpl: fakeExec({ repoDir: deployment.repoDir }).execTextImpl,
          planeAdmin: plane.admin,
        }
      ),
    })
    assert.equal((await retry.store.get(retry.job.id)).status, 'SUCCEEDED')
    assert.equal(existsSync(stateFile), false)
  } finally {
    await rm(deployment.root, { recursive: true, force: true })
  }
})

test('plane extension admin calls the extension credential routes and parses results', async () => {
  const requests = []
  const pages = {
    '': {
      extensions: [{ id: 'first', status: 'healthy' }],
      hasMore: true,
      nextCursor: 'c1',
    },
    c1: { extensions: [{ id: 'sample', status: 'healthy', lastSeenAt: 't1' }], hasMore: false },
  }
  const admin = createPlaneExtensionAdmin({
    request: async (method, path, body) => {
      requests.push({ method, path, body })
      if (method === 'POST') {
        return {
          status: 201,
          body: { data: { credential: { id: 'cred-1', token: 'ofe_secret' } } },
        }
      }
      if (method === 'DELETE' && path.endsWith('/cred-gone')) {
        throw new ExtensionPlaneError('not found', {
          status: 404,
          code: 'OF_EXTENSION_CREDENTIAL_NOT_FOUND',
        })
      }
      if (method === 'DELETE' && path.endsWith('/cred-moved')) {
        throw new ExtensionPlaneError('not found', { status: 404, code: 'OF_NOT_FOUND' })
      }
      if (method === 'DELETE' && path === '/api/v1/system/extensions/missing') {
        throw new ExtensionPlaneError('not found', { status: 404, code: 'OF_EXTENSION_NOT_FOUND' })
      }
      if (method === 'DELETE' && path === '/api/v1/system/extensions/sample') {
        return { status: 200, body: { data: { deregistered: true, credentialsRevoked: 2 } } }
      }
      if (method === 'DELETE') return { status: 200, body: { data: { revoked: true } } }
      if (path === '/api/v1/system/extensions/sample/credentials') {
        return {
          status: 200,
          body: {
            data: {
              credentials: [
                { id: 'cred-a', label: 'updater:ext-sample', revoked: false },
                { id: 'cred-b', label: 'updater:ext-sample', revoked: true },
                { id: 'cred-c', label: 'operator key', revoked: false },
              ],
            },
          },
        }
      }
      const cursor = new URL(path, 'http://plane').searchParams.get('cursor') ?? ''
      return { status: 200, body: { data: pages[cursor] } }
    },
  })
  assert.deepEqual(await admin.createCredential({ id: 'sample', scopes: ['kv:read'] }), {
    token: 'ofe_secret',
    credentialId: 'cred-1',
  })
  assert.deepEqual(requests[0], {
    method: 'POST',
    path: '/api/v1/system/extensions/sample/credentials',
    body: { label: 'updater:ext-sample', scopes: ['kv:read'] },
  })

  assert.equal(await admin.revokeCredential({ credentialId: 'cred-1', id: 'sample' }), true)
  assert.equal(requests.at(-1).path, '/api/v1/system/extensions/sample/credentials/cred-1')
  assert.equal(await admin.revokeCredential({ credentialId: 'cred-gone', id: 'sample' }), false)
  await assert.rejects(
    admin.revokeCredential({ credentialId: 'cred-moved', id: 'sample' }),
    /not found/,
    'a 404 without the plane credential code is not treated as revoked'
  )

  requests.length = 0
  assert.equal(await admin.revokeUpdaterCredentials({ id: 'sample' }), 1)
  assert.deepEqual(
    requests.filter((r) => r.method === 'DELETE').map((r) => r.path),
    ['/api/v1/system/extensions/sample/credentials/cred-a'],
    'only live keys the updater minted are swept'
  )

  assert.deepEqual(await admin.deregister({ id: 'sample' }), {
    deregistered: true,
    credentialsRevoked: 2,
  })
  assert.deepEqual(await admin.deregister({ id: 'missing' }), {
    deregistered: false,
    credentialsRevoked: 0,
  })

  requests.length = 0
  assert.deepEqual(
    (await admin.listExtensions()).map((e) => e.id),
    ['first', 'sample'],
    'every page is read'
  )
  assert.deepEqual(
    requests.map((r) => r.path),
    ['/api/v1/system/extensions?limit=500', '/api/v1/system/extensions?limit=500&cursor=c1']
  )
  assert.equal((await admin.getExtension({ id: 'sample' })).lastSeenAt, 't1')
  assert.equal(await admin.getExtension({ id: 'nope' }), null)
})

test('registration wait ignores an old healthy row during upgrade and reports timeout status', async () => {
  let calls = 0
  const since = '2026-01-01T00:00:00.000Z'
  const admin = {
    async listExtensions() {
      calls += 1
      if (calls === 1) {
        return [
          {
            id: 'sample',
            status: 'healthy',
            lastSeenAt: '2025-12-31T23:59:00.000Z',
            lastHeartbeatAt: '2025-12-31T23:59:00.000Z',
          },
        ]
      }
      return [
        {
          id: 'sample',
          status: 'healthy',
          lastSeenAt: '2026-01-01T00:00:01.000Z',
          lastHeartbeatAt: '2026-01-01T00:00:01.000Z',
        },
      ]
    },
  }
  const entry = await waitForExtensionRegistration({
    planeAdmin: admin,
    id: 'sample',
    since,
    timeoutMs: 50,
    pollIntervalMs: 1,
    sleepImpl: async () => {},
    now: () => Date.now(),
  })
  assert.equal(entry.status, 'healthy')
  assert.equal(calls, 2)

  await assert.rejects(
    waitForExtensionRegistration({
      planeAdmin: {
        async listExtensions() {
          return [{ id: 'other', status: 'healthy' }]
        },
      },
      id: 'sample',
      timeoutMs: 5,
      pollIntervalMs: 1,
      sleepImpl: async () => {},
    }),
    /not registered/
  )
})

test('registration wait requires a fresh healthy heartbeat after the upgrade floor', async () => {
  const since = '2026-01-01T00:00:00.000Z'
  const snapshots = [
    // Re-registration alone advances lastSeenAt and keeps the old healthy
    // status, but its heartbeat timestamp is still from before the stop.
    [
      {
        id: 'sample',
        status: 'healthy',
        version: '2.0.0',
        lastSeenAt: '2026-01-01T00:00:00.025Z',
        lastHeartbeatAt: '2025-12-31T23:59:59.000Z',
      },
    ],
    // A healthy row with no heartbeat timestamp yet is not fresh evidence.
    [
      {
        id: 'sample',
        status: 'healthy',
        version: '2.0.0',
        lastSeenAt: '2026-01-01T00:00:00.030Z',
        lastHeartbeatAt: null,
      },
    ],
    // A fresh report is evidence, but degraded health must keep the wait open.
    [
      {
        id: 'sample',
        status: 'degraded',
        statusReason: 'warming up',
        version: '2.0.0',
        lastSeenAt: '2026-01-01T00:00:00.035Z',
        lastHeartbeatAt: '2026-01-01T00:00:00.035Z',
      },
    ],
    // The first fresh healthy heartbeat after the floor is accepted.
    [
      {
        id: 'sample',
        status: 'healthy',
        version: '2.0.0',
        lastSeenAt: '2026-01-01T00:00:00.040Z',
        lastHeartbeatAt: '2026-01-01T00:00:00.040Z',
      },
    ],
  ]
  let calls = 0
  const entry = await waitForExtensionRegistration({
    planeAdmin: {
      async listExtensions() {
        const snapshot = snapshots[Math.min(calls, snapshots.length - 1)]
        calls += 1
        return snapshot
      },
    },
    id: 'sample',
    since,
    timeoutMs: 1000,
    pollIntervalMs: 1,
    sleepImpl: async () => {},
    now: () => Date.now(),
  })
  assert.equal(entry.version, '2.0.0')
  assert.equal(entry.lastHeartbeatAt, '2026-01-01T00:00:00.040Z')
  assert.equal(calls, 4)

  await assert.rejects(
    waitForExtensionRegistration({
      planeAdmin: {
        async listExtensions() {
          return [
            {
              id: 'sample',
              status: 'healthy',
              lastSeenAt: '2026-01-01T00:00:00.050Z',
              lastHeartbeatAt: '2025-12-31T23:59:59.000Z',
            },
          ]
        },
      },
      id: 'sample',
      since,
      timeoutMs: 0,
      pollIntervalMs: 1,
      sleepImpl: async () => {},
    }),
    /did not register healthy within 0ms: last status healthy without a fresh healthy heartbeat/
  )
})

test('registration wait falls back to lastSeenAt on a plane without lastHeartbeatAt', async () => {
  const since = '2026-01-01T00:00:00.000Z'
  // An older plane omits the field entirely: a row seen after the floor is
  // accepted, one seen before it is not.
  const snapshots = [
    [{ id: 'sample', status: 'healthy', lastSeenAt: '2025-12-31T23:59:59.000Z' }],
    [{ id: 'sample', status: 'healthy', version: '2.0.0', lastSeenAt: '2026-01-01T00:00:00.010Z' }],
  ]
  let calls = 0
  const entry = await waitForExtensionRegistration({
    planeAdmin: {
      async listExtensions() {
        const snapshot = snapshots[Math.min(calls, snapshots.length - 1)]
        calls += 1
        return snapshot
      },
    },
    id: 'sample',
    since,
    timeoutMs: 1000,
    pollIntervalMs: 1,
    sleepImpl: async () => {},
    now: () => Date.now(),
  })
  assert.equal(entry.version, '2.0.0')
  assert.equal(calls, 2)
})
