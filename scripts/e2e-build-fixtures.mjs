// Real end-to-end framework fixture e2e (issue #548, build pipeline §18).
//
// The release-matrix `e2e-build-pipeline` job brings up the clean-host stack
// with the containers, standalone-containers, builds and gitdeploy profiles.
// This script drives the public plane API and the published ingress:
//
//   1. every fixture under packages/app-build/test/fixtures/apps is packed as
//      a build-context upload (no Dockerfile), created with the `generated`
//      strategy, built by the real build-runner, deployed, and required to
//      answer HTTP through the cell ingress;
//   2. one fixture per template family is created from a GitHub source. The
//      lane aliases github.com and api.github.com to the fixture GitHub double
//      (.github/fixture-github/server.mjs, built by the compose overlay), so the
//      real plane App client, git-runner checkout/context pack and build-runner
//      generated build all run unchanged.
//
// The fixture ports are read from the same `openflare-app-build` planner the
// build-runner uses, so a template port change fails here instead of producing
// an unreachable app.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { planAppBuild } from '../packages/app-build/dist/index.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURES = join(ROOT, 'packages', 'app-build', 'test', 'fixtures', 'apps')
const PLANE = process.env.OPENFLARE_E2E_PLANE ?? 'http://127.0.0.1:8787'
const INGRESS = new URL(process.env.OPENFLARE_E2E_INGRESS ?? 'http://127.0.0.1:8080')
const ADMIN = process.env.PLANE_ADMIN_TOKEN
const CELL = process.env.OF_CELL_ID ?? 'local'
const GITHUB_APP_ID = process.env.FIXTURE_GITHUB_APP_ID ?? process.env.OPENFLARE_GITHUB_APP_ID
const GITHUB_PRIVATE_KEY_FILE = process.env.FIXTURE_GITHUB_PRIVATE_KEY_FILE
const GITHUB_INSTALLATION_ID = process.env.FIXTURE_GITHUB_INSTALLATION_ID ?? '98765'
const GITHUB_OWNER = 'OpenFlare-Test'
const GITHUB_BRANCH = 'main'
const SUFFIX = Math.random().toString(36).slice(2, 7)
const TEAM = `fx-${SUFFIX}`
const BUILD_TIMEOUT_MS = 20 * 60 * 1000

assert.ok(ADMIN, 'PLANE_ADMIN_TOKEN is required')
assert.ok(GITHUB_APP_ID, 'FIXTURE_GITHUB_APP_ID or OPENFLARE_GITHUB_APP_ID is required')
assert.ok(GITHUB_PRIVATE_KEY_FILE, 'FIXTURE_GITHUB_PRIVATE_KEY_FILE is required')

// One fixture per execution/template family: server-rendered framework, SPA,
// Node, Python, Go and static. The upload half covers all eleven fixtures.
const GITHUB_FIXTURES = ['astro', 'vite-spa', 'node', 'python', 'go', 'static']
// The server and static fixtures print a fixed marker. Rendered framework
// pages are JavaScript-driven, so those only need a non-empty HTML response.
const BODY_MARKERS = {
  node: 'ok node',
  python: 'ok python',
  go: 'ok go',
  static: 'ok static',
}

const api = async (method, path, body) => {
  const headers = { authorization: `Bearer ${ADMIN}` }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${PLANE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return {
    status: res.status,
    body: (res.headers.get('content-type') ?? '').includes('json')
      ? JSON.parse(text || 'null')
      : text,
  }
}

async function data(method, path, body) {
  const res = await api(method, path, body)
  assert.ok([200, 201, 202].includes(res.status), `${method} ${path}: ${JSON.stringify(res.body)}`)
  return res.body.data
}

async function waitFor(fn, label, timeoutMs = BUILD_TIMEOUT_MS, intervalMs = 2500) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      if (error?.fatal) throw error
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`${label} timed out${last ? `: ${last.message}` : ''}`)
}

const ingress = (host, pathname = '/') =>
  new Promise((resolve, reject) => {
    const req = request(
      new URL(pathname, INGRESS),
      { headers: { host, connection: 'close' }, timeout: 30_000 },
      (res) => {
        let body = ''
        res.on('data', (chunk) => (body += chunk))
        res.on('end', () => resolve({ status: res.statusCode, body }))
      }
    )
    req.on('timeout', () => req.destroy(new Error('ingress request timed out')))
    req.on('error', reject)
    req.end()
  })

// ---- build-context tarballs ------------------------------------------------
// Minimal ustar writer. The runner's extractor is the authority on entry
// safety, so this only needs well-formed regular files with their nested paths.
function tarBlock(fileName, content) {
  const octal = (value, width) => value.toString(8).padStart(width - 1, '0') + '\0'
  const bytes = Buffer.from(content)
  const block = Buffer.alloc(512)
  block.write(fileName, 0, 100, 'utf8')
  block.write(octal(0o644, 8), 100, 'ascii')
  block.write(octal(0, 8), 108, 'ascii')
  block.write(octal(0, 8), 116, 'ascii')
  block.write(octal(bytes.byteLength, 12), 124, 'ascii')
  block.write(octal(0, 12), 136, 'ascii')
  block.write('        ', 148, 'ascii')
  block.write('0', 156, 'ascii')
  block.write('ustar\0', 257, 'ascii')
  block.write('00', 263, 'ascii')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  const padded = Buffer.alloc(Math.ceil(bytes.byteLength / 512) * 512)
  bytes.copy(padded)
  return [block, padded]
}

function readFixture(name) {
  const directory = join(FIXTURES, name)
  const files = []
  const contents = new Map()
  const walk = (current) => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry)
      const info = statSync(path)
      if (info.isDirectory()) walk(path)
      else if (info.isFile()) {
        const relativePath = relative(directory, path).split(sep).join('/')
        files.push(relativePath)
        contents.set(relativePath, readFileSync(path))
      }
    }
  }
  walk(directory)
  return { files, contents }
}

function tarGz(files, contents) {
  const entries = []
  for (const name of files.sort()) {
    const [header, body] = tarBlock(name, contents.get(name))
    entries.push(header, body)
  }
  entries.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(entries))
}

async function planFixture(name) {
  const fixture = readFixture(name)
  const plan = await planAppBuild({
    files: fixture.files,
    read: async (path) => fixture.contents.get(path)?.toString('utf8') ?? null,
  })
  assert.ok(
    plan.ok,
    `${name}: detection failed: ${JSON.stringify('error' in plan ? plan.error : null)}`
  )
  assert.equal(plan.plan.strategy, 'generated', `${name}: expected a generated strategy`)
  assert.ok(plan.plan.dockerfile, `${name}: generated plan has no Dockerfile`)
  return { fixture, plan: plan.plan }
}

// ---- plane helpers ---------------------------------------------------------
const base = `/api/v1/cells/${CELL}/teams/${TEAM}/containers`

async function uploadContext(name, bytes) {
  const res = await fetch(`${PLANE}${base}/${name}/uploads`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/gzip' },
    body: bytes,
  })
  const body = await res.json()
  assert.equal(res.status, 201, `upload: ${JSON.stringify(body)}`)
  return body.data
}

const getContainer = async (name) => (await data('GET', `${base}/${name}`)).container
const listDeployments = async (name) =>
  (await data('GET', `${base}/${name}/deployments`)).deployments

function managedHost(container) {
  const host = (container.hostnames ?? []).find((item) => item.kind === 'MANAGED')?.hostname
  assert.ok(host, `managed hostname present: ${JSON.stringify(container.hostnames)}`)
  return host
}

async function waitDeploymentActive(name, deploymentId, label) {
  return waitFor(async () => {
    const found = (await listDeployments(name)).find((item) => item.deploymentId === deploymentId)
    if (!found) return false
    if (found.status === 'ACTIVE') return found
    if (['FAILED', 'CANCELED', 'SUPERSEDED'].includes(found.status)) {
      throw Object.assign(
        new Error(
          `${label}: deployment ended ${found.status}: ${JSON.stringify({
            error: found.error,
            build: found.build,
          })}`
        ),
        { fatal: true }
      )
    }
    return false
  }, label)
}

async function waitContainerActive(name, label) {
  let lastReport = ''
  return waitFor(
    async () => {
      const container = await getContainer(name)
      const deployments = await listDeployments(name)
      lastReport = deployments
        .map((item) => `${item.deploymentId}:${item.status}:${item.error?.code ?? ''}`)
        .join(', ')
      const active = deployments.find((item) => item.deploymentId === container.activeDeploymentId)
      if (container.activeDeploymentId && active?.status === 'ACTIVE') return container
      if (
        container.activeDeploymentId == null &&
        deployments.length > 0 &&
        deployments.every((item) => ['FAILED', 'CANCELED', 'SUPERSEDED'].includes(item.status))
      ) {
        throw Object.assign(new Error(`${label}: no deployment activated (${lastReport})`), {
          fatal: true,
        })
      }
      return false
    },
    label,
    BUILD_TIMEOUT_MS,
    3000
  ).catch((error) => {
    throw new Error(`${error.message}${lastReport ? `; deployments: ${lastReport}` : ''}`)
  })
}

async function waitServing(host, marker, label) {
  return waitFor(
    async () => {
      const response = await ingress(host, '/')
      if (response.status !== 200 || response.body.length === 0) return false
      if (marker && !response.body.includes(marker)) return false
      return response
    },
    label,
    5 * 60 * 1000,
    2000
  )
}

async function removeContainer(name) {
  const res = await api('DELETE', `${base}/${name}`)
  if (![200, 202, 204].includes(res.status))
    console.warn(`[${name}] cleanup returned ${res.status}: ${JSON.stringify(res.body)}`)
}

async function verify(name, host, marker, label) {
  const response = await waitServing(host, marker, label)
  console.log(
    `[${name}] ok: ${label} answered ${response.status} (${response.body
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 48)})`
  )
}

async function deployUploadedFixture(name) {
  const { fixture, plan } = await planFixture(name)
  const containerName = `fx-${name.replace(/[^a-z0-9-]/g, '-')}-${SUFFIX}`
  const upload = await uploadContext(containerName, tarGz(fixture.files, fixture.contents))
  const created = await data('POST', base, {
    name: containerName,
    source: { upload: upload.uploadId, strategy: 'generated' },
    ports: [{ name: 'http', containerPort: plan.port }],
    autoDomain: true,
    instance: 'basic',
  })
  assert.equal(created.deployment.status, 'BUILDING', JSON.stringify(created.deployment))
  await waitDeploymentActive(containerName, created.deployment.deploymentId, `${name} upload build`)
  const container = await getContainer(containerName)
  const host = managedHost(container)
  await verify(name, host, BODY_MARKERS[name], `${name} upload`)
  return { name, template: plan.templateId, port: plan.port }
}

async function connectGitHubApp() {
  const privateKeyPem = readFileSync(GITHUB_PRIVATE_KEY_FILE, 'utf8')
  const webhookSecret = 'fixture-github-webhook-secret-0123456789'
  const connected = await api('POST', '/api/v1/git-deploy/github-app/connect', {
    appId: GITHUB_APP_ID,
    privateKeyPem,
    webhookSecret,
  })
  assert.equal(connected.status, 201, `connect app: ${JSON.stringify(connected.body)}`)
  const started = await data('POST', '/api/v1/git-deploy/github-app/installations/start', {
    appId: GITHUB_APP_ID,
  })
  const url = new URL(started.url)
  assert.equal(url.hostname, 'github.com', `install URL host: ${started.url}`)
  const state = url.searchParams.get('state')
  assert.ok(state, `install URL carries state: ${started.url}`)
  const callback = await fetch(
    `${PLANE}/api/v1/git-deploy/github-app/install/callback?${new URLSearchParams({
      installation_id: GITHUB_INSTALLATION_ID,
      setup_action: 'install',
      state,
    })}`,
    { headers: { authorization: `Bearer ${ADMIN}` }, redirect: 'manual' }
  )
  assert.ok(
    [301, 302, 303, 307, 308].includes(callback.status),
    `install callback: ${callback.status}`
  )
  console.log(`ok github app: installation ${GITHUB_INSTALLATION_ID} verified and stored`)
}

async function deployGitHubFixture(name) {
  const { plan } = await planFixture(name)
  const containerName = `gh-${name.replace(/[^a-z0-9-]/g, '-')}-${SUFFIX}`
  const repository = `${GITHUB_OWNER}/fixture-${name}`
  const created = await data('POST', base, {
    name: containerName,
    source: {
      github: {
        installationId: GITHUB_INSTALLATION_ID,
        repository,
        branch: GITHUB_BRANCH,
        strategy: 'generated',
      },
    },
    ports: [{ name: 'http', containerPort: plan.port }],
    autoDomain: true,
    instance: 'basic',
  })
  assert.equal(created.job?.targetType, 'app', JSON.stringify(created.job))
  const container = await waitContainerActive(containerName, `${name} GitHub checkout and build`)
  const host = managedHost(container)
  await verify(name, host, BODY_MARKERS[name], `${name} GitHub`)
  return { name, template: plan.templateId, repository }
}

async function main() {
  await waitFor(async () => (await fetch(`${PLANE}/healthz`)).ok, 'plane healthz', 180_000)
  const createdTeam = await api('POST', '/api/v1/teams', {
    teamId: TEAM,
    name: 'Framework Fixtures E2E',
  })
  assert.equal(createdTeam.status, 201, JSON.stringify(createdTeam.body))

  const fixtureNames = readdirSync(FIXTURES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  assert.equal(fixtureNames.length, 11, `expected eleven fixtures, found ${fixtureNames.length}`)

  console.log(`upload fixtures: ${fixtureNames.join(', ')}`)
  const uploaded = []
  for (const name of fixtureNames) {
    try {
      uploaded.push(await deployUploadedFixture(name))
    } finally {
      await removeContainer(`fx-${name.replace(/[^a-z0-9-]/g, '-')}-${SUFFIX}`)
    }
  }
  assert.equal(uploaded.length, 11)

  console.log(`GitHub fixtures: ${GITHUB_FIXTURES.join(', ')}`)
  await connectGitHubApp()
  const githubbed = []
  for (const name of GITHUB_FIXTURES) {
    try {
      githubbed.push(await deployGitHubFixture(name))
    } finally {
      await removeContainer(`gh-${name.replace(/[^a-z0-9-]/g, '-')}-${SUFFIX}`)
    }
  }
  assert.equal(githubbed.length, GITHUB_FIXTURES.length)

  console.log(
    `framework fixture e2e passed: ${uploaded.length} upload apps and ` +
      `${githubbed.length} GitHub apps answered HTTP`
  )
}

await main()
