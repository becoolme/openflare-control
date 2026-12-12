// restore.sh integrity gate: an adjacent .sha256 sidecar is a corruption
// check only, never an independent trust source. The sidecar is stored next
// to the archive and uploaded to offsite S3 destinations under the same
// credentials and prefix, so a party that replaces the archive in that
// storage can replace the sidecar to match. A restore must therefore be
// verified against the plane-recorded artifactSha256 (--sha256) unless the
// operator explicitly opts into --trust-adjacent-sidecar. All cases run
// --verify-only, which needs neither root nor docker and never decrypts or
// extracts; the refusal assertions also run without --verify-only to prove
// the gate fires before the root/docker checks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = new URL('../..', import.meta.url).pathname
const script = join(root, 'scripts/restore.sh')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'restore-checksum-test-'))
  const archive = join(
    dir,
    'openflare-backup-2026-01-01T00-00-00-000Z-manual-aaaaaaaaaaaaaaaaaaaaaaaaaa.tar.gz'
  )
  // The plane-recorded digest for the original archive, obtained from the
  // console/API independently of the archive's storage.
  const planeSha256 = sha256('original backup bytes\n')
  const writePair = (bytes) => {
    writeFileSync(archive, bytes)
    writeFileSync(`${archive}.sha256`, `${sha256(bytes)}  ${archive.split('/').at(-1)}\n`)
  }
  const run = (args) => spawnSync('bash', [script, archive, ...args], { encoding: 'utf8' })
  return {
    dir,
    archive,
    planeSha256,
    writePair,
    run,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test('a substituted archive with a rewritten sidecar is refused by default', () => {
  const f = fixture()
  try {
    // Attacker with write access to the backup storage replaces both the
    // archive and its adjacent sidecar so the pair agrees.
    f.writePair('substituted backup bytes\n')
    const r = f.run(['--verify-only'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /refusing to trust the adjacent checksum sidecar/)
    assert.doesNotMatch(r.stderr, /archive sha256 verified/)
    assert.doesNotMatch(r.stderr, /matches the adjacent sidecar/)
  } finally {
    f.cleanup()
  }
})

test('the sidecar refusal fires before any root or docker check', () => {
  const f = fixture()
  try {
    f.writePair('substituted backup bytes\n')
    const r = f.run([])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /refusing to trust the adjacent checksum sidecar/)
    assert.doesNotMatch(r.stderr, /must run as root/)
  } finally {
    f.cleanup()
  }
})

test('the plane-recorded digest catches a substituted archive whose sidecar matches', () => {
  const f = fixture()
  try {
    f.writePair('substituted backup bytes\n')
    const r = f.run(['--verify-only', '--sha256', f.planeSha256])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /checksum MISMATCH/)
    assert.match(r.stderr, new RegExp(f.planeSha256))
  } finally {
    f.cleanup()
  }
})

test('--sha256 verified against the independently supplied digest is labelled as such', () => {
  const f = fixture()
  try {
    f.writePair('original backup bytes\n')
    const r = f.run(['--verify-only', '--sha256', f.planeSha256.toUpperCase()])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, new RegExp(`archive sha256 verified \\(${f.planeSha256}, from --sha256`))
  } finally {
    f.cleanup()
  }
})

test('--trust-adjacent-sidecar accepts the pair as a labelled corruption-only check', () => {
  const f = fixture()
  try {
    f.writePair('original backup bytes\n')
    const r = f.run(['--verify-only', '--trust-adjacent-sidecar'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /matches the adjacent sidecar only/)
    assert.match(r.stderr, /CORRUPTION-ONLY CHECK — authenticity NOT established/)
    assert.doesNotMatch(r.stderr, /independently supplied/)
  } finally {
    f.cleanup()
  }
})

test('a sidecar mismatch refuses even with --trust-adjacent-sidecar and --skip-verify', () => {
  const f = fixture()
  try {
    f.writePair('original backup bytes\n')
    writeFileSync(`${f.archive}.sha256`, `${'0'.repeat(64)}  backup.tar.gz\n`)
    const trusted = f.run(['--verify-only', '--trust-adjacent-sidecar'])
    assert.notEqual(trusted.status, 0)
    assert.match(trusted.stderr, /checksum MISMATCH/)
    const skipped = f.run(['--verify-only', '--skip-verify'])
    assert.notEqual(skipped.status, 0)
    assert.match(skipped.stderr, /refusing to trust the adjacent checksum sidecar/)
  } finally {
    f.cleanup()
  }
})

test('no digest at all refuses by default and --skip-verify stays a loud legacy escape hatch', () => {
  const f = fixture()
  try {
    f.writePair('original backup bytes\n')
    rmSync(`${f.archive}.sha256`)
    const refused = f.run(['--verify-only'])
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /refusing to restore an unverified archive/)
    const skipped = f.run(['--verify-only', '--skip-verify'])
    assert.equal(skipped.status, 0, skipped.stderr)
    assert.match(skipped.stderr, /NO CHECKSUM VERIFICATION/)
  } finally {
    f.cleanup()
  }
})
