#!/usr/bin/env node
// Extension lifecycle e2e: install the reference extension from a local
// registry through the real updater, verify plane registration and the
// identity key document, upgrade to a second digest, then remove it and prove
// credentials and files are cleaned up. Requires Docker.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'

const REPO = process.cwd()
const ROOT = join(REPO, '.e2e-extensions')
const CONFIG_ROOT = join(ROOT, 'config')
const ENV_FILE = join(CONFIG_ROOT, '.env')
const COMPOSE_FILE = '.github/docker-compose.extensions.yml'
const ADMIN = 'ext-e2e-admin-token-0123456789abcdef'
const UPDATER_TOKEN = 'ext-e2e-updater-token-0123456789abcdef'
const REGISTRY_PORT = 5055
const PLANE = 'http://127.0.0.1:18787'
const UPDATER = 'http://127.0.0.1:18790'
const IMAGE_1_TAG = 'openflare-extension-hello:e2e-0.1.0'
const IMAGE_2_TAG = 'openflare-extension-hello:e2e-0.2.0'

const composeEnv = {
  ...process.env,
  OPENFLARE_CONFIG_ROOT: CONFIG_ROOT,
  OPENFLARE_REPO_DIR: REPO,
}
const composeArgs = [
  'compose',
  '--project-directory',
  REPO,
  '--env-file',
  ENV_FILE,
  '-f',
  COMPOSE_FILE,
]

/** @param {string} root */
function removeRoot(root) {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch (error) {
    // The updater container writes the extension tree as root; CI runners
    // clean up with passwordless sudo when the host uid differs.
    const result = spawnSync('sudo', ['-n', 'rm', '-rf', root], { stdio: 'ignore' })
    if (result.error || result.status !== 0) throw error
  }
}

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  })
}

function tryRun(command, args, options = {}) {
  try {
    return { ok: true, stdout: run(command, args, options) }
  } catch (error) {
    return {
      ok: false,
      stdout: String(error.stdout ?? ''),
      stderr: String(error.stderr ?? ''),
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, label, timeoutMs = 180_000, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(intervalMs)
  }
  throw new Error(`${label} timed out${last ? `: ${last.message}` : ''}`)
}

/**
 * @param {string} url
 * @param {{ method?: string, token?: string, body?: unknown }} [options]
 */
async function json(url, { method = 'GET', token, body } = {}) {
  const headers = { authorization: `Bearer ${token}` }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let parsed
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  return { status: response.status, body: parsed, text }
}

async function plane(method, path, body) {
  return json(`${PLANE}${path}`, { method, token: ADMIN, body })
}

async function updater(method, path, body) {
  return json(`${UPDATER}${path}`, { method, token: UPDATER_TOKEN, body })
}

async function waitJob(jobId, label) {
  const finished = await waitFor(
    async () => {
      const response = await updater('GET', `/v1/jobs/${encodeURIComponent(jobId)}`)
      assert.equal(response.status, 200, `GET /v1/jobs/${jobId}: ${response.text}`)
      const job = response.body?.data?.job
      assert.ok(job, `job ${jobId} response missing`)
      if (job.status === 'SUCCEEDED') return job
      if (job.status === 'FAILED' || job.status === 'INTERRUPTED') {
        throw new Error(`${label} ended ${job.status}: ${job.error ?? JSON.stringify(job)}`)
      }
      return null
    },
    label,
    240_000,
    1000
  )
  return finished
}

async function startExtensionJob(path, body, label) {
  const started = await updater('POST', path, body)
  assert.equal(started.status, 202, `${path}: ${started.text}`)
  const jobId = started.body?.data?.job?.id
  assert.ok(jobId, `${path} returned no job id`)
  return waitJob(jobId, label)
}

function registryDigest(tag) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: REGISTRY_PORT,
        path: `/v2/extension-hello/manifests/${tag}`,
        method: 'HEAD',
        headers: {
          Accept:
            'application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json',
        },
      },
      (res) => {
        res.resume()
        const digest = res.headers['docker-content-digest']
        if (res.statusCode !== 200 || typeof digest !== 'string') {
          reject(new Error(`registry returned ${res.statusCode} for ${tag}`))
          return
        }
        resolve(digest)
      }
    )
    req.on('error', reject)
    req.setTimeout(30_000, () => req.destroy(new Error('registry manifest request timed out')))
    req.end()
  })
}

async function waitHealth(url, label, timeoutMs = 180_000) {
  await waitFor(async () => (await fetch(`${url}/healthz`)).ok, label, timeoutMs, 1000)
}

let attemptedInstall = false

try {
  removeRoot(ROOT)
  mkdirSync(CONFIG_ROOT, { recursive: true })
  writeFileSync(
    ENV_FILE,
    [
      'OPENFLARE_IMAGE_TAG=v0.0.0',
      'COMPOSE_PROFILES=update',
      `OPENFLARE_CONFIG_ROOT=${CONFIG_ROOT}`,
      `OPENFLARE_REPO_DIR=${REPO}`,
      '',
    ].join('\n'),
    { mode: 0o600 }
  )
  writeFileSync(join(CONFIG_ROOT, 'plane_admin_token'), `${ADMIN}\n`, { mode: 0o644 })

  run(
    'docker',
    [
      'build',
      '-f',
      'contrib/extension-hello/Dockerfile',
      '--build-arg',
      'EXTENSION_VERSION=0.1.0',
      '-t',
      IMAGE_1_TAG,
      '.',
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] }
  )
  run(
    'docker',
    [
      'build',
      '-f',
      'contrib/extension-hello/Dockerfile',
      '--build-arg',
      'EXTENSION_VERSION=0.2.0',
      '-t',
      IMAGE_2_TAG,
      '.',
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] }
  )

  run(
    'docker',
    [...composeArgs, 'up', '-d', '--build', 'postgres', 'registry', 'plane', 'console', 'updater'],
    { env: composeEnv, stdio: ['ignore', 'inherit', 'inherit'] }
  )
  await waitHealth(PLANE, 'plane')
  await waitHealth(UPDATER, 'updater')

  for (const [tag, image] of [
    ['0.1.0', IMAGE_1_TAG],
    ['0.2.0', IMAGE_2_TAG],
  ]) {
    const remote = `localhost:${REGISTRY_PORT}/extension-hello:${tag}`
    run('docker', ['tag', image, remote])
    run('docker', ['push', remote], { stdio: ['ignore', 'inherit', 'inherit'] })
  }
  const digest1 = await registryDigest('0.1.0')
  const digest2 = await registryDigest('0.2.0')
  assert.match(digest1, /^sha256:[0-9a-f]{64}$/)
  assert.match(digest2, /^sha256:[0-9a-f]{64}$/)
  assert.notEqual(digest1, digest2)
  const image1 = `localhost:${REGISTRY_PORT}/extension-hello@${digest1}`
  const image2 = `localhost:${REGISTRY_PORT}/extension-hello@${digest2}`

  // ---- install ------------------------------------------------------------
  attemptedInstall = true
  const installed = await startExtensionJob(
    '/v1/extensions/install',
    { id: 'hello', image: image1, scopes: ['events:read'] },
    'extension install'
  )
  assert.equal(installed.extension?.id, 'hello')
  assert.equal(installed.result?.version, '0.1.0')

  const listed = await plane('GET', '/api/v1/system/extensions')
  assert.equal(listed.status, 200, listed.text)
  const registered = listed.body.data.extensions.find((entry) => entry.id === 'hello')
  assert.ok(registered, 'installed extension is registered on the plane')
  assert.equal(registered.status, 'healthy')
  assert.equal(registered.version, '0.1.0')
  assert.equal(registered.extensionApi, 1)
  assert.match(String(registered.identityKeyId ?? ''), /^[0-9a-f]{16}$/)

  const credentials = await plane('GET', '/api/v1/system/extensions/hello/credentials')
  assert.equal(credentials.status, 200, credentials.text)
  const activeUpdaterKey = credentials.body.data.credentials.find(
    (entry) => entry.label === 'updater:ext-hello' && entry.revoked === false
  )
  assert.ok(activeUpdaterKey, 'updater-minted credential is active')
  assert.equal(registered.identityKeyId, activeUpdaterKey.id)

  const keyDocument = await fetch(`${PLANE}/api/internal/extension-identity/keys`)
  assert.equal(keyDocument.status, 200)
  const keys = (await keyDocument.json()).data.keys
  assert.ok(Array.isArray(keys) && keys.length === 1)
  assert.match(keys[0].keyId, /^[0-9a-f]{24}$/)
  assert.equal(keys[0].alg, 'EdDSA')
  assert.equal(keys[0].kty, 'OKP')
  assert.equal(keys[0].crv, 'Ed25519')
  assert.equal(keys[0].use, 'sig')
  assert.equal(typeof keys[0].x, 'string')
  assert.equal(typeof keys[0].publicKey, 'string')

  const installedList = await updater('GET', '/v1/extensions')
  assert.equal(installedList.status, 200, installedList.text)
  assert.equal(installedList.body.data.extensions.length, 1)
  assert.equal(installedList.body.data.extensions[0].id, 'hello')
  assert.equal(installedList.body.data.extensions[0].image, image1)
  assert.equal(installedList.body.data.extensions[0].version, '0.1.0')
  assert.equal(installedList.body.data.job?.status, 'SUCCEEDED')

  // ---- upgrade ------------------------------------------------------------
  const beforeUpgrade = Date.parse(registered.lastHeartbeatAt)
  assert.ok(Number.isFinite(beforeUpgrade), 'installed extension reported a heartbeat')
  const upgraded = await startExtensionJob(
    '/v1/extensions/upgrade',
    { id: 'hello', image: image2 },
    'extension upgrade'
  )
  assert.equal(upgraded.extension?.id, 'hello')
  assert.equal(upgraded.result?.version, '0.2.0')

  const afterUpgrade = await waitFor(
    async () => {
      const response = await plane('GET', '/api/v1/system/extensions')
      assert.equal(response.status, 200, response.text)
      const entry = response.body.data.extensions.find((candidate) => candidate.id === 'hello')
      if (!entry || entry.status !== 'healthy' || entry.version !== '0.2.0') return null
      if (!(Date.parse(entry.lastHeartbeatAt) > beforeUpgrade)) return null
      return entry
    },
    'plane shows the upgraded registration',
    60_000,
    1000
  )
  assert.equal(afterUpgrade.identityKeyId, activeUpdaterKey.id)

  const upgradedList = await updater('GET', '/v1/extensions')
  assert.equal(upgradedList.body.data.extensions[0].image, image2)
  assert.equal(upgradedList.body.data.extensions[0].version, '0.2.0')
  const containerId = run('docker', ['ps', '-q', '--filter', 'name=^/openflare-ext-hello$']).trim()
  assert.ok(containerId, 'extension container is running after upgrade')
  const runningImage = run('docker', [
    'inspect',
    '--format',
    '{{.Config.Image}}',
    containerId,
  ]).trim()
  assert.equal(runningImage, image2)

  // ---- remove -------------------------------------------------------------
  const removed = await startExtensionJob(
    '/v1/extensions/remove',
    { id: 'hello', purge: true },
    'extension remove'
  )
  assert.equal(removed.result?.id, 'hello')
  assert.equal(removed.result?.purged, true)

  const afterRemove = await plane('GET', '/api/v1/system/extensions')
  assert.equal(afterRemove.status, 200, afterRemove.text)
  assert.equal(
    afterRemove.body.data.extensions.some((entry) => entry.id === 'hello'),
    false,
    'removed extension is deregistered'
  )
  const revoked = await plane('GET', '/api/v1/system/extensions/hello/credentials')
  assert.equal(revoked.status, 200, revoked.text)
  assert.equal(
    revoked.body.data.credentials.some((entry) => entry.revoked === false),
    false,
    'every extension credential is revoked on removal'
  )
  assert.equal(
    revoked.body.data.credentials.some((entry) => entry.id === activeUpdaterKey.id),
    true
  )

  const afterList = await updater('GET', '/v1/extensions')
  assert.equal(afterList.body.data.extensions.length, 0)
  const leftovers = run('docker', [
    'ps',
    '-a',
    '-q',
    '--filter',
    'name=^/openflare-ext-hello$',
  ]).trim()
  assert.equal(leftovers, '', 'removed extension container is gone')
  assert.equal(existsSync(join(CONFIG_ROOT, 'extensions', 'hello')), false)

  console.log(
    `OK: extension lifecycle e2e passed (${digest1.slice(0, 19)} -> ${digest2.slice(0, 19)})`
  )
} finally {
  if (attemptedInstall) tryRun('docker', ['rm', '-f', 'openflare-ext-hello'])
  tryRun('docker', [...composeArgs, 'down', '-v', '--remove-orphans'], { env: composeEnv })
  for (const image of [
    IMAGE_1_TAG,
    IMAGE_2_TAG,
    `localhost:${REGISTRY_PORT}/extension-hello:0.1.0`,
    `localhost:${REGISTRY_PORT}/extension-hello:0.2.0`,
    'openflare-extensions-e2e-plane',
    'openflare-extensions-e2e-console',
    'openflare-extensions-e2e-updater',
  ]) {
    tryRun('docker', ['image', 'rm', '-f', image])
  }
  removeRoot(ROOT)
}
