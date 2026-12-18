#!/usr/bin/env node
/**
 * Docker end-to-end check for every generated template.
 *
 * For each fixture under `test/fixtures/apps`, run the same detector used by
 * the platform, build the rendered Dockerfile, boot the image and require an
 * HTTP response. This is intentionally outside the unit suite: it needs a
 * Docker daemon and network access for dependency installs.
 *
 *   pnpm --filter openflare-app-build test:docker
 *   pnpm --filter openflare-app-build test:docker -- next nuxt
 */
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { planAppBuild } from '../dist/index.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURES = join(ROOT, 'test', 'fixtures', 'apps')
const EXPECTED_FRAMEWORK = {
  angular: 'angular',
  astro: 'astro',
  cra: 'cra',
  go: 'go',
  next: 'next',
  node: 'node',
  nuxt: 'nuxt',
  python: 'python',
  static: 'static',
  sveltekit: 'sveltekit',
  'vite-spa': 'vite-spa',
}
const BUILD_TIMEOUT_MS = 20 * 60 * 1000
const BOOT_TIMEOUT_MS = 120 * 1000

function docker(args, options = {}) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: BUILD_TIMEOUT_MS,
    ...options,
  })
  if (result.error) throw result.error
  return result
}

function requireDocker() {
  const result = docker(['info'], { timeout: 30_000 })
  if (result.status !== 0)
    throw new Error(`Docker is required for the template e2e:\n${result.stderr ?? ''}`)
}

function readFixture(directory) {
  const files = []
  const contents = new Map()
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      if (name === 'node_modules' || name === '.git') continue
      const path = join(current, name)
      const stat = statSync(path)
      if (stat.isDirectory()) walk(path)
      else if (stat.isFile()) {
        const relativePath = relative(directory, path).split(sep).join('/')
        files.push(relativePath)
        contents.set(relativePath, readFileSync(path, 'utf8'))
      }
    }
  }
  walk(directory)
  return { files, contents }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : null
      server.close(() => (port ? resolve(port) : reject(new Error('no free port'))))
    })
  })
}

async function waitForHttp(port) {
  const deadline = Date.now() + BOOT_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(3000),
      })
      if (response.ok) {
        const body = await response.text()
        if (body.length > 0) return body
      }
    } catch {
      // The container is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  return null
}

async function runFixture(name) {
  const fixture = readFixture(join(FIXTURES, name))
  const plan = await planAppBuild({
    files: fixture.files,
    read: async (path) => fixture.contents.get(path) ?? null,
  })
  if (!plan.ok) throw new Error(`detection failed: ${JSON.stringify(plan.error)}`)
  if (plan.plan.strategy !== 'generated' || !plan.plan.dockerfile)
    throw new Error(`expected a generated strategy, got ${plan.plan.strategy}`)
  const expected = EXPECTED_FRAMEWORK[name]
  if (expected && plan.plan.detection?.framework !== expected)
    throw new Error(`expected ${expected}, detected ${plan.plan.detection?.framework}`)

  const work = mkdtempSync(join(tmpdir(), `openflare-app-build-${name}-`))
  const image = `openflare-app-build-e2e-${name}:local`
  let containerId
  try {
    cpSync(join(FIXTURES, name), work, { recursive: true })
    writeFileSync(join(work, 'Dockerfile'), plan.plan.dockerfile)
    if (plan.plan.dockerignore) writeFileSync(join(work, '.dockerignore'), plan.plan.dockerignore)

    const build = docker(['build', '-f', join(work, 'Dockerfile'), '-t', image, work], {
      stdio: 'inherit',
    })
    if (build.status !== 0) throw new Error(`docker build failed with exit ${build.status}`)

    const hostPort = await freePort()
    const port = plan.plan.port
    const run = docker([
      'run',
      '-d',
      '--rm',
      '-e',
      `PORT=${port}`,
      '-p',
      `${hostPort}:${port}`,
      image,
    ])
    if (run.status !== 0) throw new Error(`docker run failed: ${run.stderr ?? ''}`)
    containerId = run.stdout.trim()

    const body = await waitForHttp(hostPort)
    if (body === null) {
      const logs = docker(['logs', containerId])
      throw new Error(`app did not answer on port ${hostPort}\n${logs.stdout}\n${logs.stderr}`)
    }
    console.log(
      `[${name}] ok: ${plan.plan.templateId} on port ${port} (${body.trim().slice(0, 60)})`
    )
  } finally {
    if (containerId) docker(['rm', '-f', containerId], { stdio: 'ignore' })
    docker(['rmi', '-f', image], { stdio: 'ignore' })
    rmSync(work, { recursive: true, force: true })
  }
}

async function main() {
  requireDocker()
  const names = process.argv.slice(2).length
    ? process.argv.slice(2)
    : readdirSync(FIXTURES, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
  const failures = []
  for (const name of names) {
    try {
      await runFixture(name)
    } catch (error) {
      failures.push({ name, error })
      console.error(`[${name}] FAILED: ${error instanceof Error ? error.message : error}`)
    }
  }
  if (failures.length) {
    console.error(
      `\n${failures.length} fixture(s) failed: ${failures.map((item) => item.name).join(', ')}`
    )
    process.exit(1)
  }
  console.log(`\n${names.length} generated image(s) built and answered HTTP`)
}

await main()
