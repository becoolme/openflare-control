// control-plane-standby.sh contracts that need no real database: argument
// validation, the promote fence, --dry-run touching nothing, and ALTER SYSTEM
// statements sent one per psql call (postgres refuses them inside the
// implicit transaction of a multi-statement -c). docker is a PATH double that
// logs every call; `--primary local` keeps ssh out of the picture. The full
// base-backup / ship / promote cycle is exercised against real postgres
// containers in the drill described in docs/control-plane-redundancy.md.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = new URL('../..', import.meta.url).pathname
const script = join(root, 'scripts/control-plane-standby.sh')

function fixture({ archiveMode = 'off', inRecovery = 't' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-standby-'))
  const log = join(dir, 'docker.log')
  writeFileSync(
    join(dir, 'docker'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >>${JSON.stringify(log)}
case "$*" in
  *"show archive_mode"*) echo ${JSON.stringify(archiveMode)} ;;
  *"pg_is_in_recovery()"*) echo ${JSON.stringify(inRecovery)} ;;
  *"{{.State.Running}}"*) echo true ;;
esac
exit 0
`
  )
  chmodSync(join(dir, 'docker'), 0o755)
  const run = (...args) =>
    spawnSync('bash', [script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
    })
  const calls = () =>
    existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []
  return { run, calls, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('help prints the header and exits 0', () => {
  const f = fixture()
  try {
    const out = f.run('--help')
    assert.equal(out.status, 0)
    assert.match(out.stdout, /primary-enable/)
    assert.match(out.stdout, /docs\/control-plane-redundancy\.md/)
    assert.doesNotMatch(out.stdout, /set -Eeuo/)
  } finally {
    f.cleanup()
  }
})

test('rejects unknown commands, options and unsafe names before calling docker', () => {
  const f = fixture()
  try {
    assert.notEqual(f.run('frobnicate').status, 0)
    assert.notEqual(f.run('status', '--bogus').status, 0)
    const badProject = f.run('status', '--project', 'Bad;Name')
    assert.notEqual(badProject.status, 0)
    assert.match(badProject.stderr, /invalid compose project name/)
    const badPrimary = f.run('sync', '--primary', 'host;rm -rf /')
    assert.notEqual(badPrimary.status, 0)
    assert.match(badPrimary.stderr, /invalid --primary/)
    assert.match(f.run('sync').stderr, /needs --primary/)
    assert.deepEqual(f.calls(), [])
  } finally {
    f.cleanup()
  }
})

test('promote refuses without the fence confirmation and touches nothing', () => {
  const f = fixture()
  try {
    const out = f.run('promote', '--primary', 'local')
    assert.notEqual(out.status, 0)
    assert.match(out.stderr, /--confirm-primary-fenced/)
    assert.deepEqual(f.calls(), [])
  } finally {
    f.cleanup()
  }
})

test('primary-enable --dry-run only reads; each ALTER SYSTEM is its own statement', () => {
  const f = fixture()
  try {
    const out = f.run('primary-enable', '--primary', 'local', '--dry-run', '--restart-postgres')
    assert.equal(out.status, 0, out.stderr)
    // The only docker call is the read of archive_mode.
    assert.deepEqual(
      f.calls().map((c) => /show archive_mode/.test(c)),
      [true]
    )
    const alters = out.stdout.split('\n').filter((l) => l.includes('ALTER'))
    assert.equal(alters.length, 3)
    for (const line of alters) assert.equal(line.match(/ALTER/g).length, 1)
    assert.match(out.stdout, /archive_timeout/)
    assert.match(out.stdout, /docker restart openflare-all-in-one-postgres-1/)
  } finally {
    f.cleanup()
  }
})

test('primary-enable runs three separate ALTER SYSTEM calls against the primary project', () => {
  const f = fixture({ archiveMode: 'on' })
  try {
    const out = f.run(
      'primary-enable',
      '--primary',
      'local',
      '--primary-project',
      'of-a',
      '--project',
      'of-b'
    )
    assert.equal(out.status, 0, out.stderr)
    const alters = f.calls().filter((c) => c.includes('ALTER SYSTEM'))
    assert.equal(alters.length, 3)
    for (const call of alters) {
      assert.match(call, /^exec of-a-postgres-1 psql /)
      assert.equal(call.match(/ALTER SYSTEM/g).length, 1)
    }
    assert.match(out.stderr, /already active/)
    assert.equal(
      f.calls().some((c) => c.startsWith('restart')),
      false
    )
  } finally {
    f.cleanup()
  }
})

test('sync refuses on a promoted (non-standby) database', () => {
  const f = fixture({ inRecovery: 'f' })
  try {
    const out = f.run('sync', '--primary', 'local')
    assert.notEqual(out.status, 0)
    assert.match(out.stderr, /not a standby/)
    assert.equal(
      f.calls().some((c) => c.includes('tar')),
      false
    )
  } finally {
    f.cleanup()
  }
})
