// Version-pin synchronization coverage. The release tag must move as one unit
// in every shipped compose file — including overlays that are easy to forget
// when adding a hard-coded file to the sync list.
//
//   node --test scripts/test/sync-version.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const script = join(root, 'scripts', 'sync-version.mjs')

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sync-version-test-'))
  mkdirSync(join(dir, 'packages', 'control', 'src'), { recursive: true })
  mkdirSync(join(dir, 'scripts', 'test'), { recursive: true })
  writeFileSync(join(dir, 'packages', 'control', 'package.json'), '{"version":"1.2.3"}\n')
  writeFileSync(
    join(dir, 'packages', 'control', 'src', 'version.ts'),
    "export const OPENFLARE_VERSION = '1.2.3'\n"
  )
  writeFileSync(
    join(dir, 'scripts', 'test', 'all-in-one-compose.test.mjs'),
    '// ghcr.io/becoolme/openflare-plane:v1.2.3\n'
  )
  writeFileSync(
    join(dir, 'docker-compose.all-in-one.yml'),
    'services:\n  plane:\n    image: ghcr.io/becoolme/openflare-plane:${OPENFLARE_IMAGE_TAG:-v1.2.3}\n'
  )
  writeFileSync(
    join(dir, 'docker-compose.all-in-one.multi-node.yml'),
    'services:\n  node:\n    image: ghcr.io/becoolme/openflare-host:${OPENFLARE_IMAGE_TAG:-v1.2.3}\n'
  )
  return dir
}

function runSync(cwd, args = []) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' })
}

test('sync-version rewrites the multi-node overlay with every other compose default', () => {
  const dir = fixture()
  try {
    const multiNode = join(dir, 'docker-compose.all-in-one.multi-node.yml')
    writeFileSync(multiNode, readFileSync(multiNode, 'utf8').replace('v1.2.3', 'v0.11.0'))
    const result = runSync(dir)
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
    assert.match(readFileSync(multiNode, 'utf8'), /OPENFLARE_IMAGE_TAG:-v1\.2\.3/)
    assert.equal(runSync(dir, ['--check']).status, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('check-version fails when any compose overlay default drifts', () => {
  const dir = fixture()
  try {
    const multiNode = join(dir, 'docker-compose.all-in-one.multi-node.yml')
    writeFileSync(multiNode, readFileSync(multiNode, 'utf8').replace('v1.2.3', 'v0.11.0'))
    const result = runSync(dir, ['--check'])
    assert.notEqual(result.status, 0, 'drifted multi-node overlay was accepted')
    assert.match(result.stderr, /docker-compose\.all-in-one\.multi-node\.yml/)
    assert.match(result.stderr, /out of sync with v1\.2\.3/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sync-version keeps strict rc pins in the same compose inventory', () => {
  const dir = fixture()
  try {
    writeFileSync(join(dir, 'packages', 'control', 'package.json'), '{"version":"1.2.3-rc.1"}\n')
    writeFileSync(
      join(dir, 'packages', 'control', 'src', 'version.ts'),
      "export const OPENFLARE_VERSION = '1.2.3-rc.1'\n"
    )
    writeFileSync(
      join(dir, 'scripts', 'test', 'all-in-one-compose.test.mjs'),
      '// ghcr.io/becoolme/openflare-plane:v1.2.3-rc.1\n'
    )
    const compose = join(dir, 'docker-compose.all-in-one.yml')
    writeFileSync(compose, readFileSync(compose, 'utf8').replace('v1.2.3', 'v1.2.3-rc.0'))
    const result = runSync(dir)
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
    assert.match(readFileSync(compose, 'utf8'), /OPENFLARE_IMAGE_TAG:-v1\.2\.3-rc\.1/)
    assert.equal(runSync(dir, ['--check']).status, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('check-version discovers compose files instead of relying on a hard-coded inventory', () => {
  const dir = fixture()
  try {
    writeFileSync(
      join(dir, 'docker-compose.all-in-one.new-overlay.yml'),
      'services:\n  x:\n    image: ghcr.io/becoolme/openflare-plane:${OPENFLARE_IMAGE_TAG:-v0.11.0}\n'
    )
    const result = runSync(dir, ['--check'])
    assert.notEqual(result.status, 0, 'a drifted newly added compose file was invisible')
    assert.match(result.stderr, /docker-compose\.all-in-one\.new-overlay\.yml/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
