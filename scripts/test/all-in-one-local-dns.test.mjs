// all-in-one-local-dns.mjs regression contracts. The resolver staging file
// used to live at a predictable /tmp path opened with a plain write, so a
// local user could pre-plant a symlink and have the operator's setup truncate
// its target. These tests pin the private-directory staging shape and probe
// the filesystem semantics the fix relies on, so the predictable-path write
// cannot creep back.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const root = new URL('../..', import.meta.url).pathname
const script = readFileSync(join(root, 'scripts/all-in-one-local-dns.mjs'), 'utf8')

test('the resolver body is staged inside a private mkdtemp directory, never a predictable path', () => {
  assert.match(
    script,
    /mkdtempSync\(join\(tmpdir\(\), 'openflare-resolver-'\)\)/,
    'staging must come from mkdtempSync — a private, unpredictable directory'
  )
  assert.ok(
    !script.includes('`/tmp/openflare-resolver-${domain}`'),
    'the predictable fixed /tmp path must not come back'
  )
  // The write must target a path inside the staging directory, not a
  // domain-derived name directly in the shared temp root.
  assert.match(
    script,
    /join\(staging, domain\)/,
    'the resolver file must be written inside the private staging directory'
  )
})

test('mkdtemp semantics the fix relies on: private unpredictable dirs defeat pre-planted symlinks', () => {
  // Proof, not vibes: even with a symlink pre-planted at the old predictable
  // path, a write inside a fresh mkdtemp directory can never reach it.
  const predictableDir = mkdtempSync(join(tmpdir(), 'openflare-dns-test-'))
  const victimDir = mkdtempSync(join(tmpdir(), 'openflare-dns-victim-'))
  const legacyPredictable = join(predictableDir, 'openflare-resolver-workers.local')
  const victim = join(victimDir, 'victim.txt')
  writeFileSync(victim, 'victim-content')
  symlinkSync(victim, legacyPredictable)

  const staging = mkdtempSync(join(tmpdir(), 'openflare-resolver-'))
  try {
    assert.ok(
      !staging.startsWith('/tmp/openflare-resolver-workers'),
      'mkdtemp adds a random suffix, so the staging path is never the predictable one'
    )
    writeFileSync(join(staging, 'workers.local'), 'nameserver 127.0.0.1\n', { mode: 0o600 })
    assert.equal(
      readFileSync(victim, 'utf8'),
      'victim-content',
      'writes inside the private dir never touch the pre-planted symlink target'
    )
  } finally {
    rmSync(staging, { recursive: true, force: true })
    rmSync(predictableDir, { recursive: true, force: true })
    rmSync(victimDir, { recursive: true, force: true })
  }
})

test('the manual-install failure path keeps the staging copy it points at', () => {
  // Regression guard for a fix regression: the sudo-failure instructions copy
  // out of the staging file, so deleting the staging directory in the failure
  // path would hand the operator a broken command.
  const failureBranch = script.indexOf('sudo failed')
  assert.ok(failureBranch !== -1, 'failure branch missing')
  const tail = script.slice(failureBranch, failureBranch + 600)
  assert.ok(
    !/rmSync\(staging/.test(tail),
    'the failure path must not delete the staging directory its instructions reference'
  )
})
