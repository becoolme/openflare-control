// The all-in-one plane learns the console's public origin from the console
// host. Runs `docker compose config` only; no containers are started.
//
//   node --test scripts/test/all-in-one-console-origin.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const composeFile = join(root, 'docker-compose.all-in-one.yml')
const hasCompose = spawnSync('docker', ['compose', 'version']).status === 0

/** Every variable the compose file refuses to render without. */
const required = [
  ...new Set(
    [...readFileSync(composeFile, 'utf8').matchAll(/\$\{([A-Z0-9_]+):?\?/g)].map((m) => m[1])
  ),
].map((name) => `${name}=fixture-value-0123456789abcdef`)

function planeConsoleOrigin(...lines) {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-console-origin-'))
  try {
    const envFile = join(dir, 'env')
    writeFileSync(envFile, `${[...required, ...lines].join('\n')}\n`)
    const result = spawnSync(
      'docker',
      ['compose', '--env-file', envFile, '-f', composeFile, 'config', '--format', 'json'],
      // Only the env file may supply values: the caller's shell would win over it.
      { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } }
    )
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout).services.plane.environment.CONSOLE_PUBLIC_ORIGIN
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test(
  'plane console origin follows the console host unless set explicitly',
  { skip: !hasCompose && 'docker compose unavailable' },
  () => {
    const host = 'OPENFLARE_CONSOLE_HOST=console.example.com'
    assert.equal(planeConsoleOrigin(host), 'https://console.example.com')
    assert.equal(
      planeConsoleOrigin(host, 'CONSOLE_PUBLIC_ORIGIN=https://admin.example.net:8443'),
      'https://admin.example.net:8443'
    )
    // Never a bare "https://": the plane refuses to start on an invalid origin.
    assert.equal(planeConsoleOrigin(), '')
    assert.equal(planeConsoleOrigin('OPENFLARE_CONSOLE_HOST='), '')
  }
)
