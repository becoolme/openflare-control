// Reconcile converges the host paths scripts/upgrade/host-state.json marks
// with source "reconcile" (#2283). Here: the ACME CA directory Traefik
// bind-mounts with create_host_path: false.
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { ensureAcmeCaDirectory } from '../lib/all-in-one-reconcile-host-state.mjs'
import {
  composeSpawn,
  isTraefikRecreateCall,
  makeFixture,
  runFixture,
} from './all-in-one-reconcile-fixture.mjs'

const mode = (path) => statSync(path).mode & 0o777

function runLogged(fixture, extra = {}) {
  const lines = []
  const outcome = runFixture(fixture, {
    ...extra,
    runOptions: { ...extra.runOptions, log: (line) => lines.push(line) },
  })
  return { ...outcome, lines }
}

test('reconcile creates a missing acme-ca directory the way a fresh install does', () => {
  const fixture = makeFixture()
  const acmeCa = join(fixture.configRoot, 'acme-ca')
  assert.equal(existsSync(acmeCa), false, 'the fixture models a config root without acme-ca')

  const { lines } = runLogged(fixture)
  const info = lstatSync(acmeCa)
  assert.equal(info.isDirectory(), true)
  assert.equal(info.isSymbolicLink(), false)
  assert.equal(mode(acmeCa), 0o750)
  assert.ok(lines.includes('reconcile: created missing ACME CA directory'), lines.join('\n'))

  // Idempotent: the second run finds it and says nothing.
  const second = runLogged(fixture)
  assert.equal(mode(acmeCa), 0o750)
  assert.equal(second.lines.includes('reconcile: created missing ACME CA directory'), false)
})

test('acme-ca exists before reconcile force-recreates traefik', () => {
  const fixture = makeFixture()
  const acmeCa = join(fixture.configRoot, 'acme-ca')
  // The first publication changes the static config, so reconcile recreates
  // traefik, which compose would refuse while the acme-ca bind source is missing.
  const calls = []
  const delegate = composeSpawn(calls)
  let presentAtRecreate = null
  const spawnImpl = (cmd, args, options) => {
    if (isTraefikRecreateCall({ cmd, args })) presentAtRecreate = existsSync(acmeCa)
    return delegate(cmd, args, options)
  }
  runFixture(fixture, { runOptions: { spawnImpl } })
  assert.equal(presentAtRecreate, true, 'traefik was recreated after acme-ca was created')
})

test('reconcile leaves an existing acme-ca directory and its certificates untouched', () => {
  const fixture = makeFixture()
  const acmeCa = join(fixture.configRoot, 'acme-ca')
  mkdirSync(acmeCa, { mode: 0o700 })
  chmodSync(acmeCa, 0o700)
  const pem = join(acmeCa, 'ca-0.pem')
  writeFileSync(pem, '-----BEGIN CERTIFICATE-----\nfixture\n', { mode: 0o640 })

  const { lines } = runLogged(fixture)
  assert.equal(mode(acmeCa), 0o700, 'an operator directory is never chmodded')
  assert.equal(readFileSync(pem, 'utf8'), '-----BEGIN CERTIFICATE-----\nfixture\n')
  assert.equal(lines.includes('reconcile: created missing ACME CA directory'), false)

  // Any existing mode is accepted: storage-init owns normalization.
  chmodSync(acmeCa, 0o755)
  assert.deepEqual(ensureAcmeCaDirectory({ configRoot: fixture.configRoot }), {
    path: acmeCa,
    created: false,
  })
  assert.equal(mode(acmeCa), 0o755)
})

test('reconcile refuses an acme-ca path that is a symlink or a file', () => {
  const symlinked = makeFixture()
  const target = join(symlinked.dir, 'elsewhere')
  mkdirSync(target)
  symlinkSync(target, join(symlinked.configRoot, 'acme-ca'))
  assert.throws(() => runFixture(symlinked), /ACME CA path is not a real directory/)
  assert.equal(lstatSync(join(symlinked.configRoot, 'acme-ca')).isSymbolicLink(), true)

  const file = makeFixture()
  writeFileSync(join(file.configRoot, 'acme-ca'), 'not a directory')
  assert.throws(() => runFixture(file), /ACME CA path is not a real directory/)
  assert.equal(readFileSync(join(file.configRoot, 'acme-ca'), 'utf8'), 'not a directory')
})

test('ensureAcmeCaDirectory creates 0750 regardless of umask', () => {
  const fixture = makeFixture()
  const acmeCa = join(fixture.configRoot, 'acme-ca')
  const previous = process.umask(0o077)
  try {
    assert.deepEqual(ensureAcmeCaDirectory({ configRoot: fixture.configRoot }), {
      path: acmeCa,
      created: true,
    })
  } finally {
    process.umask(previous)
  }
  assert.equal(mode(acmeCa), 0o750)
  rmSync(acmeCa, { recursive: true })
})
