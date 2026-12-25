import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer as createNetServer } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { JobStore } from '../lib/jobs.mjs'
import { RELEASE_EVIDENCE_GATE } from '../lib/registry.mjs'
import { advisoryFeedSigningBytes } from 'openflare-advisory-feed'

const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url))
const TOKEN = 'test-token-with-at-least-32-characters'

async function freePort() {
  const server = createNetServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** Boot the real updater HTTP server as a child process against a temporary
 *  state directory. The update execution path is never reached in these
 *  tests (there is no real deployment), so no docker socket is needed. */
async function startServer(t, { stateDir, envFile, repoDir, extraEnv = {} } = {}) {
  const state = stateDir ?? (await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-')))
  const ownedRepo = repoDir ? null : await mkdtemp(join(tmpdir(), 'openflare-updater-server-repo-'))
  const repo = repoDir ?? ownedRepo
  const port = await freePort()
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      UPDATER_PORT: String(port),
      OPENFLARE_UPDATER_TOKEN: TOKEN,
      OPENFLARE_STATE_DIR: state,
      OPENFLARE_ADVISORY_FEED_ENABLED: '0',
      ...extraEnv,
      ...(envFile ? { OPENFLARE_ENV_FILE: envFile } : {}),
      OPENFLARE_REPO_DIR: repo,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  t.after(async () => {
    child.kill('SIGKILL')
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode) return resolve()
      child.once('exit', resolve)
      setTimeout(resolve, 2000)
    })
    await rm(state, { recursive: true, force: true }).catch(() => {})
    if (ownedRepo) await rm(ownedRepo, { recursive: true, force: true }).catch(() => {})
  })
  const base = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 10_000
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`updater server exited early with ${child.exitCode}: ${stderr}`)
    }
    try {
      const res = await fetch(`${base}/healthz`)
      if (res.ok) break
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) {
      throw new Error(`updater server did not become ready: ${stderr}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return { base, state, child, stderr: () => stderr }
}

async function waitForServerLog(stderr, pattern) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (pattern.test(stderr())) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`server log did not contain ${pattern}: ${stderr()}`)
}

async function api(base, method, path, { body, token = TOKEN } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, body: await res.json() }
}

async function seedInterruptedJob(stateDir, targetVersion = 'v9.9.9') {
  const store = new JobStore(stateDir)
  await store.init()
  const job = await store.create(targetVersion)
  job.status = 'INTERRUPTED'
  job.step = 'runtime'
  job.error = 'updater restarted while the job was active'
  job.finishedAt = new Date().toISOString()
  await store.save(job)
  return job
}

/** A real git checkout with the two release tags rollback admission compares.
 *  `schemaChanged` models a release whose plane schema moved. */
async function makeReleaseRepo(
  repoDir,
  { previous = 'v1.0.0', target = 'v1.1.0', schemaChanged = false } = {}
) {
  const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' })
  await mkdir(join(repoDir, 'apps', 'plane', 'src'), { recursive: true })
  git('init', '-q')
  git('config', 'user.email', 'rollback-test@example.invalid')
  git('config', 'user.name', 'Rollback Test')
  const compose = (tag) =>
    `services:\n  plane:\n    image: example/openflare-plane:\${OPENFLARE_IMAGE_TAG:-${tag}}\n`
  await writeFile(join(repoDir, 'docker-compose.all-in-one.yml'), compose(previous))
  await writeFile(
    join(repoDir, 'apps', 'plane', 'src', 'schema.sql'),
    'create table if not exists a();\n'
  )
  git('add', '-A')
  git('commit', '-qm', 'previous release')
  git('tag', previous)
  await writeFile(join(repoDir, 'docker-compose.all-in-one.yml'), compose(target))
  await writeFile(
    join(repoDir, 'apps', 'plane', 'src', 'schema.sql'),
    schemaChanged
      ? 'create table if not exists a();\ncreate table if not exists b();\n'
      : 'create table if not exists a();\n'
  )
  git('add', '-A')
  git('commit', '-qm', 'target release')
  git('tag', target)
}

async function seedSucceededUpdateJob(
  stateDir,
  { targetVersion = 'v1.1.0', previousVersion = 'v1.0.0' } = {}
) {
  const store = new JobStore(stateDir)
  await store.init()
  const job = await store.create(targetVersion)
  job.status = 'SUCCEEDED'
  job.step = 'done'
  job.finishedAt = new Date().toISOString()
  job.result = {
    previousVersion,
    backupFile: join(stateDir, 'backups', `${job.id}-postgres.sql`),
    backupEncrypted: false,
    updatedServices: ['plane'],
  }
  job.imageDigests = {
    previous: {
      version: previousVersion,
      entries: [
        {
          image: `example/openflare-plane:${previousVersion}`,
          repositoryDigest: `example/openflare-plane@sha256:${'a'.repeat(64)}`,
          repositoryDigests: [`example/openflare-plane@sha256:${'a'.repeat(64)}`],
          digest: `sha256:${'a'.repeat(64)}`,
        },
      ],
      file: join(stateDir, 'image-digests', `${job.id}-previous-image-digests.txt`),
    },
  }
  await store.save(job)
  return job
}

async function rollbackDeployment(t, { state, schemaChanged = false, seedJob = true } = {}) {
  const stateDir = state ?? (await mkdtemp(join(tmpdir(), 'openflare-updater-rollback-state-')))
  const repoDir = join(stateDir, 'repo')
  await makeReleaseRepo(repoDir, { schemaChanged })
  const envFile = join(stateDir, '.env')
  await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v1.1.0\n', { mode: 0o600 })
  let job = null
  if (seedJob) job = await seedSucceededUpdateJob(stateDir)
  const { base } = await startServer(t, { stateDir, envFile, repoDir })
  return { base, stateDir, repoDir, envFile, job }
}

test('registry failures answer fixed 502 messages and log the raw cause server-side', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const envFile = join(state, '.env')
  await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v1.0.0\n', { mode: 0o600 })
  const repoDir = join(state, 'repo')
  await mkdir(repoDir, { recursive: true })
  await writeFile(
    join(repoDir, 'docker-compose.all-in-one.yml'),
    'image: x:${OPENFLARE_IMAGE_TAG:-v1.0.0}\n'
  )
  const rejectingGhcr = fileURLToPath(new URL('./fixtures/reject-ghcr-fetch.mjs', import.meta.url))
  const { base, stderr } = await startServer(t, {
    stateDir: state,
    envFile,
    repoDir,
    extraEnv: { NODE_OPTIONS: `--import ${pathToFileURL(rejectingGhcr).href}` },
  })

  for (const response of [
    await api(base, 'POST', '/v1/check'),
    await api(base, 'POST', '/v1/update', {
      body: { targetVersion: 'v1.1.0', confirmTarget: 'v1.1.0' },
    }),
  ]) {
    assert.equal(response.status, 502)
    assert.equal(response.body.error.code, 'REGISTRY_UNAVAILABLE')
    assert.equal(
      response.body.error.message,
      'update check failed; details are in the updater logs'
    )
    assert.doesNotMatch(JSON.stringify(response.body), /10\.23\.4\.5|registry dial/)
  }
  await waitForServerLog(
    stderr,
    /registry dial 10\.23\.4\.5:443 refused[\s\S]*registry dial 10\.23\.4\.5:443 refused/
  )
  assert.match(stderr(), /\[openflare-updater\] update check failed:/)
  assert.match(stderr(), /\[openflare-updater\] pre-update release check failed:/)
})

test('POST /v1/update rejects a non-boolean keepImages flag before starting a job', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const envFile = join(state, '.env')
  await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v1.0.0\n', { mode: 0o600 })
  const { base } = await startServer(t, { stateDir: state, envFile })
  const res = await api(base, 'POST', '/v1/update', {
    body: { targetVersion: 'v1.1.0', confirmTarget: 'v1.1.0', keepImages: 'yes' },
  })
  assert.equal(res.status, 400)
  assert.equal(res.body.error.code, 'KEEP_IMAGES_INVALID')
})

test('unexpected updater 500s answer fixed text and log the raw cause server-side', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  // JobStore.list deliberately ignores corrupt job files at boot, but a direct
  // read of this valid job id then hits a genuine filesystem error: exactly
  // the unexpected-exception path the outer HTTP handler owns.
  await mkdir(join(state, 'jobs', 'badjob.json'), { recursive: true })
  const { base, stderr } = await startServer(t, { stateDir: state })

  const response = await api(base, 'GET', '/v1/jobs/badjob')
  assert.equal(response.status, 500)
  assert.deepEqual(response.body, { error: { code: 'INTERNAL', message: 'internal error' } })
  await waitForServerLog(stderr, /EISDIR|illegal operation on a directory/)
})

test('a timed-out GHCR release query releases the update start mutex', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const envFile = join(state, '.env')
  await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v1.0.0\n', { mode: 0o600 })
  const repoDir = join(state, 'repo')
  await mkdir(repoDir, { recursive: true })
  await writeFile(
    join(repoDir, 'docker-compose.all-in-one.yml'),
    'image: x:${OPENFLARE_IMAGE_TAG:-v1.0.0}\n'
  )
  const hangingGhcr = fileURLToPath(new URL('./fixtures/hang-ghcr-fetch.mjs', import.meta.url))
  const { base } = await startServer(t, {
    stateDir: state,
    envFile,
    repoDir,
    extraEnv: { NODE_OPTIONS: `--import ${pathToFileURL(hangingGhcr).href}` },
  })

  const update = await api(base, 'POST', '/v1/update', {
    body: { targetVersion: 'v1.1.0', confirmTarget: 'v1.1.0' },
  })
  assert.equal(update.status, 502)
  assert.equal(update.body.error.code, 'REGISTRY_TIMEOUT')

  // If the mutex survived the failed registry query, this unrelated mutating
  // endpoint would fail with JOB_ALREADY_RUNNING. Its success proves the
  // finally path ran even though the GHCR request never answered.
  const mutation = await api(base, 'POST', '/v1/update-channel', {
    body: { channel: 'rc', confirmChannel: 'rc' },
  })
  assert.equal(mutation.status, 200)
  assert.equal(mutation.body.data.updateChannel.channel, 'rc')
})

test('two simultaneous update starts admit exactly one job', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const envFile = join(state, '.env')
  await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v1.0.0\n', { mode: 0o600 })
  const repoDir = join(state, 'repo')
  await mkdir(repoDir, { recursive: true })
  await writeFile(
    join(repoDir, 'docker-compose.all-in-one.yml'),
    'image: x:${OPENFLARE_IMAGE_TAG:-v1.0.0}\n'
  )
  // Seed enough terminal job files that store.active() takes long enough
  // for both handlers to be inside their active() await at once — the exact
  // interleaving where a `starting` snapshot taken before the await admits
  // both. The seeded jobs are terminal, so nothing legitimately blocks.
  await mkdir(join(state, 'jobs'), { recursive: true })
  await Promise.all(
    Array.from({ length: 200 }, (_, i) =>
      writeFile(
        join(state, 'jobs', `seed${i}.json`),
        JSON.stringify({
          id: `seed${i}`,
          targetVersion: 'v0.9.0',
          status: 'FAILED',
          step: 'done',
          createdAt: new Date(Date.now() - i * 1000).toISOString(),
          log: [],
        })
      )
    )
  )
  const hangingGhcr = fileURLToPath(new URL('./fixtures/hang-ghcr-fetch.mjs', import.meta.url))
  const { base } = await startServer(t, {
    stateDir: state,
    envFile,
    repoDir,
    extraEnv: { NODE_OPTIONS: `--import ${pathToFileURL(hangingGhcr).href}` },
  })

  // The winner proceeds to the (hanging) registry query and holds the start
  // mutex there; the loser must be refused from the re-read mutex check.
  // Whichever request wins is scheduler-dependent, so race both and take
  // the first response, then abort the winner.
  const controllers = [new AbortController(), new AbortController()]
  const attempt = (signal) =>
    fetch(`${base}/v1/update`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ targetVersion: 'v1.1.0', confirmTarget: 'v1.1.0' }),
      signal,
    }).then(async (res) => ({ status: res.status, body: await res.json() }))
  const attempts = controllers.map((controller) =>
    attempt(controller.signal).then(
      (result) => result,
      (error) => ({ aborted: error?.name === 'AbortError' })
    )
  )
  let first
  let timer
  try {
    first = await Promise.race([
      ...attempts,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), 8_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
    controllers.forEach((controller) => controller.abort())
  }
  const winner = first === 'timeout' ? null : first
  assert.ok(winner, 'one of the simultaneous starts was refused promptly')
  assert.equal(winner.status, 409)
  assert.equal(winner.body.error.code, 'UPDATE_ALREADY_RUNNING')
})

test('an unresolved interrupted newest job blocks POST /v1/update with 409', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const job = await seedInterruptedJob(state)
  const { base } = await startServer(t, { stateDir: state })

  const res = await api(base, 'POST', '/v1/update', {
    body: { targetVersion: 'v9.9.9', confirmTarget: 'v9.9.9' },
  })
  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'INTERRUPTED_JOB_UNRESOLVED')
  assert.ok(res.body.error.message.includes(job.id), 'the message names the blocking job')
  assert.ok(
    res.body.error.message.includes('acknowledge-interrupted'),
    'the message names the resolution endpoint'
  )
  assert.ok(
    res.body.error.message.includes('half-applied'),
    'the message is honest about the deployment state'
  )
})

test('acknowledge-interrupted requires auth, a matching confirm body and an interrupted job', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const job = await seedInterruptedJob(state)
  const { base } = await startServer(t, { stateDir: state })

  const unauthenticated = await api(base, 'POST', `/v1/jobs/${job.id}/acknowledge-interrupted`, {
    body: { confirmJobId: job.id },
    token: null,
  })
  assert.equal(unauthenticated.status, 401)

  const missing = await api(base, 'POST', '/v1/jobs/nosuchjob/acknowledge-interrupted', {
    body: { confirmJobId: 'nosuchjob' },
  })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'JOB_NOT_FOUND')

  const wrongConfirm = await api(base, 'POST', `/v1/jobs/${job.id}/acknowledge-interrupted`, {
    body: { confirmJobId: 'something-else' },
  })
  assert.equal(wrongConfirm.status, 400)
  assert.equal(wrongConfirm.body.error.code, 'CONFIRMATION_REQUIRED')

  // Nothing was acknowledged by the failed attempts.
  const stillBlocked = await api(base, 'POST', '/v1/update', {
    body: { targetVersion: 'v9.9.9', confirmTarget: 'v9.9.9' },
  })
  assert.equal(stillBlocked.body.error.code, 'INTERRUPTED_JOB_UNRESOLVED')

  const acked = await api(base, 'POST', `/v1/jobs/${job.id}/acknowledge-interrupted`, {
    body: { confirmJobId: job.id },
  })
  assert.equal(acked.status, 200)
  assert.equal(acked.body.data.job.status, 'INTERRUPTED', 'history stays INTERRUPTED')
  assert.ok(acked.body.data.job.interruptionAcknowledgedAt, 'acknowledgment is recorded')
  assert.ok(
    acked.body.data.notice.includes('manually inspected'),
    'the response is honest about what the operator asserted'
  )

  // Idempotent: a retried acknowledgment succeeds with the same outcome.
  const ackedAgain = await api(base, 'POST', `/v1/jobs/${job.id}/acknowledge-interrupted`, {
    body: { confirmJobId: job.id },
  })
  assert.equal(ackedAgain.status, 200)

  // After acknowledgment the update endpoint is no longer blocked by the
  // interruption. It still fails — there is no real deployment here — but for
  // a different, honest reason.
  const unblocked = await api(base, 'POST', '/v1/update', {
    body: { targetVersion: 'v9.9.9', confirmTarget: 'v9.9.9' },
  })
  assert.notEqual(unblocked.body.error?.code, 'INTERRUPTED_JOB_UNRESOLVED')
  assert.equal(unblocked.body.error.code, 'UPDATE_UNSUPPORTED')

  // Acknowledging a job that is not interrupted is a conflict.
  const reloaded = await api(base, 'GET', `/v1/jobs/${job.id}`, {})
  assert.equal(reloaded.status, 200)
})

test('acknowledging a non-interrupted job is a 409 conflict', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v1.0.0')
  await store.transition(job, 'SUCCEEDED', 'done')
  const { base } = await startServer(t, { stateDir: state })

  const res = await api(base, 'POST', `/v1/jobs/${job.id}/acknowledge-interrupted`, {
    body: { confirmJobId: job.id },
  })
  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'JOB_NOT_INTERRUPTED')
})

test('the interruption acknowledgment survives an updater restart', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const job = await seedInterruptedJob(state)
  const first = await startServer(t, { stateDir: state })
  const acked = await api(first.base, 'POST', `/v1/jobs/${job.id}/acknowledge-interrupted`, {
    body: { confirmJobId: job.id },
  })
  assert.equal(acked.status, 200)
  first.child.kill('SIGKILL')
  await new Promise((resolve) => first.child.once('exit', resolve))

  // A fresh server process over the same state dir (the post-restart
  // updater) must not resurrect the block.
  const second = await startServer(t, { stateDir: state })
  const res = await api(second.base, 'POST', '/v1/update', {
    body: { targetVersion: 'v9.9.9', confirmTarget: 'v9.9.9' },
  })
  assert.notEqual(res.body.error?.code, 'INTERRUPTED_JOB_UNRESOLVED')
  const status = await api(second.base, 'GET', '/v1/status', {})
  assert.equal(status.body.data.job.status, 'INTERRUPTED')
  assert.ok(status.body.data.job.interruptionAcknowledgedAt)
})

async function seedRefreshJob(stateDir, { refresh, marker = null, targetVersion = 'v9.9.9' }) {
  const store = new JobStore(stateDir)
  await store.init()
  const job = await store.create(targetVersion)
  job.status = 'SUCCEEDED'
  job.step = 'done'
  job.finishedAt = new Date().toISOString()
  job.updaterRefresh = refresh
  await store.save(job)
  if (marker !== null) {
    await writeFile(refresh.markerFile, marker, { mode: 0o600 })
  }
  return job
}

test('status surfaces a missing self-refresh marker honestly after the grace window', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  await seedRefreshJob(state, {
    refresh: {
      state: 'pending',
      markerFile: join(state, 'x-self-refresh.json'),
      startedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    },
  })
  const { base } = await startServer(t, { stateDir: state })

  const status = await api(base, 'GET', '/v1/status', {})
  assert.equal(status.status, 200)
  assert.equal(status.body.data.updaterSelfRefresh.state, 'missing')
  assert.match(status.body.data.updaterSelfRefresh.summary, /unverified/)
  assert.match(status.body.data.updaterSelfRefresh.summary, /manually/)
})

test('status surfaces verified self-refresh and failure evidence from the marker', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const markerFile = join(state, 'x-self-refresh.json')
  await seedRefreshJob(state, {
    refresh: {
      state: 'pending',
      markerFile,
      startedAt: new Date().toISOString(),
    },
    marker: JSON.stringify({
      jobId: 'x',
      ok: true,
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    }),
  })
  const { base } = await startServer(t, { stateDir: state })

  const status = await api(base, 'GET', '/v1/status', {})
  assert.equal(status.body.data.updaterSelfRefresh.state, 'verified')

  const failedState = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const failedMarker = join(failedState, 'y-self-refresh.json')
  await seedRefreshJob(failedState, {
    refresh: { state: 'pending', markerFile: failedMarker, startedAt: new Date().toISOString() },
    marker: JSON.stringify({
      jobId: 'y',
      ok: false,
      exitCode: 1,
      output: 'compose up exploded',
      finishedAt: new Date().toISOString(),
    }),
  })
  const second = await startServer(t, { stateDir: failedState })
  const failedStatus = await api(second.base, 'GET', '/v1/status', {})
  assert.equal(failedStatus.body.data.updaterSelfRefresh.state, 'failed')
  assert.equal(failedStatus.body.data.updaterSelfRefresh.exitCode, 1)
  assert.match(failedStatus.body.data.updaterSelfRefresh.output, /exploded/)
})

test('status is null for self-refresh when no job ever recorded it', async (t) => {
  const { base } = await startServer(t, {})
  const status = await api(base, 'GET', '/v1/status', {})
  assert.equal(status.status, 200)
  assert.equal(status.body.data.updaterSelfRefresh, null)
})

test('status surfaces signed advisories with the release that fixes them', async (t) => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicDer = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const keyId = 'status-test-key'
  const now = Date.now()
  const payload = {
    schemaVersion: 1,
    revision: 4,
    issuedAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
    advisories: [
      {
        id: 'OF-2026-0042',
        title: 'Upgrade required',
        summary: 'A remote issue affects this release.',
        severity: 'critical',
        announce: 'none',
        affects: '*',
        fixedIn: 'v0.11.2',
      },
    ],
  }
  const unsigned = { schemaVersion: 1, algorithm: 'ed25519', keyId, payload }
  const envelope = {
    ...unsigned,
    signature: sign(null, advisoryFeedSigningBytes(unsigned), privateKey).toString('base64url'),
  }
  const stateDir = await mkdtemp(join(tmpdir(), 'openflare-updater-advisory-state-'))
  await writeFile(
    join(stateDir, 'advisory-feed.json'),
    JSON.stringify({ revision: 4, envelope, fetchedAt: new Date(now).toISOString() }),
    { mode: 0o600 }
  )
  const { base } = await startServer(t, {
    stateDir,
    extraEnv: {
      OPENFLARE_ADVISORY_FEED_ENABLED: '1',
      OPENFLARE_ADVISORY_FEED_URL: 'https://advisories.invalid/feed.json',
      OPENFLARE_ADVISORY_PUBLIC_KEYS: JSON.stringify({ [keyId]: publicDer }),
    },
  })
  const status = await api(base, 'GET', '/v1/status', {})
  assert.equal(status.body.data.advisoryFeed.status, 'ok')
  assert.equal(status.body.data.advisories[0].id, 'OF-2026-0042')
  assert.equal(status.body.data.advisories[0].fixedIn, 'v0.11.2')
})

test('update channel defaults to stable and switches through a confirmed durable env write', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const envFile = join(state, '.env')
  await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v1.0.0\n', { mode: 0o600 })
  const { base } = await startServer(t, { stateDir: state, envFile })

  const initial = await api(base, 'GET', '/v1/status', {})
  assert.equal(initial.body.data.updateChannel.channel, 'stable')
  assert.equal(initial.body.data.updateChannel.source, 'default')

  const badConfirm = await api(base, 'POST', '/v1/update-channel', {
    body: { channel: 'rc', confirmChannel: 'stable' },
  })
  assert.equal(badConfirm.status, 400)
  assert.equal(badConfirm.body.error.code, 'CONFIRMATION_REQUIRED')

  const invalid = await api(base, 'POST', '/v1/update-channel', {
    body: { channel: 'beta', confirmChannel: 'beta' },
  })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'CHANNEL_INVALID')

  const switched = await api(base, 'POST', '/v1/update-channel', {
    body: { channel: 'rc', confirmChannel: 'rc' },
  })
  assert.equal(switched.status, 200)
  assert.equal(switched.body.data.updateChannel.channel, 'rc')
  assert.match(await readFile(envFile, 'utf8'), /^OPENFLARE_UPDATE_CHANNEL=rc$/m)

  const status = await api(base, 'GET', '/v1/status', {})
  assert.equal(status.body.data.updateChannel.channel, 'rc')
  assert.equal(status.body.data.updateChannel.source, 'env')
})

test('status reports the configured edge request-hold duration', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const envFile = join(state, '.env')
  await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v1.0.0\n', { mode: 0o600 })
  const { base } = await startServer(t, { stateDir: state, envFile })

  const initial = await api(base, 'GET', '/v1/status', {})
  assert.equal(initial.body.data.edgeUpstreamHoldMs, 60000)

  await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v1.0.0\nOPENFLARE_EDGE_UPSTREAM_HOLD_MS=30000\n', {
    mode: 0o600,
  })
  const configured = await api(base, 'GET', '/v1/status', {})
  assert.equal(configured.body.data.edgeUpstreamHoldMs, 30000)

  await writeFile(
    envFile,
    'OPENFLARE_IMAGE_TAG=v1.0.0\nOPENFLARE_EDGE_UPSTREAM_HOLD_MS=not-a-number\n',
    { mode: 0o600 }
  )
  const invalid = await api(base, 'GET', '/v1/status', {})
  assert.equal(invalid.body.data.edgeUpstreamHoldMs, 60000)
})

test('scale-zero status is reported and mutation input is strictly validated', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-updater-scale-zero-'))
  const envFile = join(dir, '.env')
  await writeFile(envFile, 'OPENFLARE_SCALE_TO_ZERO=1\nOPENFLARE_SCALE_TO_ZERO_IDLE_MS=300000\n', {
    mode: 0o600,
  })
  const { base } = await startServer(t, { envFile })

  const status = await api(base, 'GET', '/v1/status', {})
  assert.equal(status.status, 200)
  assert.deepEqual(status.body.data.scaleZero, {
    enabled: true,
    configured: '1',
    idleMs: 300000,
    source: 'env',
    available: true,
    error: null,
  })

  const invalid = await api(base, 'POST', '/v1/scale-zero', {
    body: { enabled: 'false', confirmEnabled: false },
  })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'ENABLED_INVALID')

  const mismatch = await api(base, 'POST', '/v1/scale-zero', {
    body: { enabled: false, confirmEnabled: true },
  })
  assert.equal(mismatch.status, 400)
  assert.equal(mismatch.body.error.code, 'CONFIRMATION_REQUIRED')
})

test('status exposes persisted release notes for the offered version range', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const envFile = join(state, '.env')
  await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v1.0.0\n', { mode: 0o600 })
  const repoDir = join(state, 'repo')
  await mkdir(repoDir, { recursive: true })
  await writeFile(
    join(repoDir, 'docker-compose.all-in-one.yml'),
    'image: x:${OPENFLARE_IMAGE_TAG:-v1.0.0}\n'
  )
  const releaseNotes = {
    state: 'ok',
    currentVersion: 'v1.0.0',
    targetVersion: 'v1.1.0',
    versions: [
      {
        version: 'v1.1.0',
        title: 'target release',
        entries: ['Target feature'],
      },
      {
        version: 'v1.0.1',
        title: 'intermediate release',
        entries: ['Intermediate fix'],
      },
    ],
    error: null,
  }
  await writeFile(
    join(state, 'last-check.json'),
    `${JSON.stringify(
      {
        currentVersion: 'v1.0.0',
        channel: 'stable',
        evidenceGate: RELEASE_EVIDENCE_GATE,
        latestVersion: 'v1.1.0',
        updateAvailable: true,
        incompleteVersion: null,
        checkedAt: new Date().toISOString(),
        releaseNotes,
      },
      null,
      2
    )}\n`,
    { mode: 0o600 }
  )
  const { base } = await startServer(t, { stateDir: state, envFile, repoDir })

  const status = await api(base, 'GET', '/v1/status', {})
  assert.equal(status.status, 200)
  assert.equal(status.body.data.updateAvailable, true)
  assert.deepEqual(status.body.data.releaseNotes, releaseNotes)
})

test('status ignores a legacy mutable-tag-only cached check', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-server-state-'))
  const envFile = join(state, '.env')
  await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v1.0.0\n', { mode: 0o600 })
  const repoDir = join(state, 'repo')
  await mkdir(repoDir, { recursive: true })
  await writeFile(
    join(repoDir, 'docker-compose.all-in-one.yml'),
    'image: x:${OPENFLARE_IMAGE_TAG:-v1.0.0}\n'
  )
  // This is the pre-fix last-check.json shape: no evidence gate marker. It may
  // exist on installations that checked while the release was only partially
  // published; after the updater repair it must not remain an offer.
  await writeFile(
    join(state, 'last-check.json'),
    `${JSON.stringify(
      {
        currentVersion: 'v1.0.0',
        channel: 'stable',
        latestVersion: 'v1.1.0',
        updateAvailable: true,
        incompleteVersion: null,
        checkedAt: new Date().toISOString(),
      },
      null,
      2
    )}\n`,
    { mode: 0o600 }
  )
  const { base } = await startServer(t, { stateDir: state, envFile, repoDir })

  const status = await api(base, 'GET', '/v1/status', {})
  assert.equal(status.status, 200)
  assert.equal(status.body.data.latestVersion, null)
  assert.equal(status.body.data.updateAvailable, false)
  assert.equal(status.body.data.releaseNotes, null)
  assert.equal(status.body.data.incompleteVersion, null)
})

test('operator rollback is admitted only for the recorded previous release', async (t) => {
  const { base, job } = await rollbackDeployment(t)

  const admitted = await api(base, 'POST', '/v1/rollback', {
    body: { targetVersion: 'v1.0.0', confirmTarget: 'v1.0.0' },
  })
  assert.equal(admitted.status, 202)
  assert.equal(admitted.body.data.job.kind, 'rollback')
  assert.equal(admitted.body.data.job.targetVersion, 'v1.0.0')
  assert.equal(admitted.body.data.job.fromVersion, 'v1.1.0')
  assert.equal(admitted.body.data.job.sourceUpdateJobId, job.id)
  assert.equal(admitted.body.data.job.status, 'QUEUED')
  assert.ok(job, 'a source update job was seeded')
})

test('operator rollback preview reports the recorded target without creating a job', async (t) => {
  const { base, job, stateDir } = await rollbackDeployment(t)

  const preview = await api(base, 'GET', '/v1/rollback')
  assert.equal(preview.status, 200)
  assert.equal(preview.body.data.targetVersion, 'v1.0.0')
  assert.equal(preview.body.data.fromVersion, 'v1.1.0')
  assert.equal(preview.body.data.sourceJobId, job.id)
  assert.equal(preview.body.data.backupFile, job.result.backupFile)

  const store = new JobStore(stateDir)
  assert.equal(await store.active(), null, 'the preview did not create a job')
})

test('operator rollback preview repeats the admission refusals', async (t) => {
  const { base } = await rollbackDeployment(t, { seedJob: false })

  const res = await api(base, 'GET', '/v1/rollback')
  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'ROLLBACK_UNAVAILABLE')
})

test('operator rollback preview repeats the schema refusal', async (t) => {
  const { base, job } = await rollbackDeployment(t, { schemaChanged: true })

  const res = await api(base, 'GET', '/v1/rollback')
  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'ROLLBACK_REQUIRES_BACKUP')
  assert.ok(res.body.error.message.includes(job.result.backupFile))
})

test('operator rollback refuses an arbitrary downgrade and a wrong confirmation', async (t) => {
  const { base } = await rollbackDeployment(t)

  const arbitrary = await api(base, 'POST', '/v1/rollback', {
    body: { targetVersion: 'v0.9.0', confirmTarget: 'v0.9.0' },
  })
  assert.equal(arbitrary.status, 409)
  assert.equal(arbitrary.body.error.code, 'ROLLBACK_TARGET_INVALID')
  assert.match(arbitrary.body.error.message, /only admitted rollback target is v1\.0\.0/)

  const wrongConfirm = await api(base, 'POST', '/v1/rollback', {
    body: { targetVersion: 'v1.0.0', confirmTarget: 'v0.9.0' },
  })
  assert.equal(wrongConfirm.status, 400)
  assert.equal(wrongConfirm.body.error.code, 'CONFIRMATION_REQUIRED')
})

test('operator rollback is unavailable without a succeeded update job', async (t) => {
  const { base } = await rollbackDeployment(t, { seedJob: false })

  const res = await api(base, 'POST', '/v1/rollback', {
    body: { targetVersion: 'v1.0.0', confirmTarget: 'v1.0.0' },
  })
  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'ROLLBACK_UNAVAILABLE')
})

test('operator rollback is refused while another job is active', async (t) => {
  const { base, stateDir } = await rollbackDeployment(t)
  const store = new JobStore(stateDir)
  const active = await store.create('v1.2.0')
  active.kind = 'scale-zero'
  await store.transition(active, 'RUNNING', 'restart')

  const res = await api(base, 'POST', '/v1/rollback', {
    body: { targetVersion: 'v1.0.0', confirmTarget: 'v1.0.0' },
  })
  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'JOB_ALREADY_RUNNING')
  assert.ok(res.body.error.message.includes(active.id))
})

test('operator rollback is refused when the plane schema moved after the previous release', async (t) => {
  const { base, job } = await rollbackDeployment(t, { schemaChanged: true })

  const res = await api(base, 'POST', '/v1/rollback', {
    body: { targetVersion: 'v1.0.0', confirmTarget: 'v1.0.0' },
  })
  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'ROLLBACK_REQUIRES_BACKUP')
  assert.match(res.body.error.message, /database migrations/)
  assert.match(res.body.error.message, /never restored automatically/)
  assert.ok(
    res.body.error.message.includes(job.result.backupFile),
    'the refusal points at the source update job backup'
  )
})

test('extension API validates input, lists installed extensions and gates mutations', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-extension-state-'))
  const configRoot = join(state, 'config')
  const envFile = join(configRoot, '.env')
  const repoDir = join(state, 'repo')
  await mkdir(repoDir, { recursive: true })
  await mkdir(join(configRoot, 'extensions', 'sample'), { recursive: true })
  await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v1.0.0\n', { mode: 0o600 })
  await writeFile(
    join(configRoot, 'extensions', 'sample', 'state.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'sample',
      image: `registry.example.test/sample@sha256:${'a'.repeat(64)}`,
      scopes: ['kv:read'],
      env: { SECRET_CONFIG: 'do-not-list' },
      credentialId: 'cred-sample',
      installedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
  )
  const { base } = await startServer(t, {
    stateDir: state,
    envFile,
    repoDir,
    extraEnv: { OPENFLARE_CONFIG_ROOT: configRoot },
  })

  const unauth = await api(base, 'GET', '/v1/extensions', { token: null })
  assert.equal(unauth.status, 401)

  const listed = await api(base, 'GET', '/v1/extensions')
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body.data.extensions, [
    {
      id: 'sample',
      image: `registry.example.test/sample@sha256:${'a'.repeat(64)}`,
      version: null,
      scopes: ['kv:read'],
      service: 'ext-sample',
      installedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      cleanupPending: null,
    },
  ])
  assert.equal(listed.body.data.job, null)
  assert.equal(JSON.stringify(listed.body).includes('do-not-list'), false)
  assert.equal(JSON.stringify(listed.body).includes('cred-sample'), false)

  const invalid = await api(base, 'POST', '/v1/extensions/install', {
    body: {
      id: 'sample',
      image: 'registry.example.test/sample:latest',
      scopes: ['kv:read'],
    },
  })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'EXTENSION_INVALID')

  const duplicate = await api(base, 'POST', '/v1/extensions/install', {
    body: {
      id: 'sample',
      image: `registry.example.test/sample@sha256:${'a'.repeat(64)}`,
      scopes: ['kv:read'],
    },
  })
  assert.equal(duplicate.status, 409)
  assert.equal(duplicate.body.error.code, 'EXTENSION_ALREADY_INSTALLED')

  const missingUpgrade = await api(base, 'POST', '/v1/extensions/upgrade', {
    body: { id: 'absent', image: `registry.example.test/sample@sha256:${'a'.repeat(64)}` },
  })
  assert.equal(missingUpgrade.status, 404)
  assert.equal(missingUpgrade.body.error.code, 'EXTENSION_NOT_FOUND')

  const missingRemove = await api(base, 'POST', '/v1/extensions/remove', {
    body: { id: 'absent' },
  })
  assert.equal(missingRemove.status, 404)
  assert.equal(missingRemove.body.error.code, 'EXTENSION_NOT_FOUND')

  const badRemove = await api(base, 'POST', '/v1/extensions/remove', {
    body: { id: 'sample', privileged: true },
  })
  assert.equal(badRemove.status, 400)
  assert.equal(badRemove.body.error.code, 'EXTENSION_INVALID')
})

test('extension start shares the interrupted-job gate and active-job mutex', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-extension-gate-'))
  const configRoot = join(state, 'config')
  const envFile = join(configRoot, '.env')
  await mkdir(configRoot, { recursive: true })
  await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v1.0.0\n', { mode: 0o600 })
  await seedInterruptedJob(state)
  const { base } = await startServer(t, {
    stateDir: state,
    envFile,
    extraEnv: { OPENFLARE_CONFIG_ROOT: configRoot },
  })
  const blocked = await api(base, 'POST', '/v1/extensions/install', {
    body: {
      id: 'sample',
      image: `registry.example.test/sample@sha256:${'a'.repeat(64)}`,
      scopes: ['kv:read'],
    },
  })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.error.code, 'INTERRUPTED_JOB_UNRESOLVED')

  const state2 = await mkdtemp(join(tmpdir(), 'openflare-updater-extension-active-'))
  const configRoot2 = join(state2, 'config')
  const envFile2 = join(configRoot2, '.env')
  await mkdir(configRoot2, { recursive: true })
  await writeFile(envFile2, 'OPENFLARE_IMAGE_TAG=v1.0.0\n', { mode: 0o600 })
  const store = new JobStore(state2)
  await store.init()
  const { base: base2 } = await startServer(t, {
    stateDir: state2,
    envFile: envFile2,
    extraEnv: { OPENFLARE_CONFIG_ROOT: configRoot2 },
  })
  // Start the competing job after the server boots; a pre-existing
  // non-terminal job would be marked INTERRUPTED during JobStore.init.
  const active = await store.create('v1.2.0')
  active.kind = 'scale-zero'
  await store.transition(active, 'RUNNING', 'restart')
  const busy = await api(base2, 'POST', '/v1/extensions/install', {
    body: {
      id: 'sample',
      image: `registry.example.test/sample@sha256:${'a'.repeat(64)}`,
      scopes: ['kv:read'],
    },
  })
  assert.equal(busy.status, 409)
  assert.equal(busy.body.error.code, 'JOB_ALREADY_RUNNING')
})

test('extension install accepts a validated job and records no registry secret in the job', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'openflare-updater-extension-job-'))
  const configRoot = join(state, 'config')
  const envFile = join(configRoot, '.env')
  const repoDir = join(state, 'repo')
  const binDir = join(state, 'bin')
  await mkdir(configRoot, { recursive: true })
  await mkdir(repoDir, { recursive: true })
  await mkdir(binDir, { recursive: true })
  await writeFile(
    join(binDir, 'docker'),
    '#!/bin/sh\necho "fake docker unavailable" >&2\nexit 1\n',
    { mode: 0o755 }
  )
  await writeFile(envFile, 'OPENFLARE_IMAGE_TAG=v1.0.0\n', { mode: 0o600 })
  const { base } = await startServer(t, {
    stateDir: state,
    envFile,
    repoDir,
    extraEnv: {
      OPENFLARE_CONFIG_ROOT: configRoot,
      PATH: `${binDir}:${process.env.PATH}`,
    },
  })
  const res = await api(base, 'POST', '/v1/extensions/install', {
    body: {
      id: 'sample',
      image: `registry.example.test/sample@sha256:${'a'.repeat(64)}`,
      scopes: ['kv:read'],
      env: { DEMO: 'value' },
      registryAuth: {
        username: 'robot',
        password: 'server-test-registry-secret',
        server: 'registry.example.test',
      },
    },
  })
  assert.equal(res.status, 202)
  assert.equal(res.body.data.job.kind, 'extension.install')
  assert.equal(res.body.data.job.targetVersion, 'ext-sample')
  assert.deepEqual(res.body.data.job.extension, {
    action: 'install',
    id: 'sample',
    image: `registry.example.test/sample@sha256:${'a'.repeat(64)}`,
    scopes: ['kv:read'],
    envKeys: ['DEMO'],
  })
  assert.equal(JSON.stringify(res.body).includes('server-test-registry-secret'), false)
  assert.equal(JSON.stringify(res.body).includes('ofe_'), false)

  const jobsDir = join(state, 'jobs')
  const files = await (await import('node:fs/promises')).readdir(jobsDir)
  for (const file of files.filter((name) => name.endsWith('.json'))) {
    const raw = await readFile(join(jobsDir, file), 'utf8')
    assert.equal(raw.includes('server-test-registry-secret'), false)
  }
})
