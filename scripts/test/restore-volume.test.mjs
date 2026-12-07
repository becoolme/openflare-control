// restore-volume.sh contracts: integrity is checked before anything is
// decrypted, the target volume is resolved by its openflare.volume label,
// a volume in use or holding data is refused, and the happy path pipes
// age → zstd → tar into the volume. docker/age/zstd are PATH doubles that
// log their arguments, so the test needs neither a daemon nor real keys.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = new URL('../..', import.meta.url).pathname
const script = join(root, 'scripts/restore-volume.sh')

function fixture({ volumes = 'ofv-t-vol_1', inUse = '', notEmpty = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'restore-volume-test-'))
  const bin = join(dir, 'bin')
  const log = join(dir, 'calls.log')
  const sink = join(dir, 'restored.bin')
  spawnSync('mkdir', ['-p', bin])
  const exe = (name, body) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  exe(
    'docker',
    `echo "docker $*" >> ${JSON.stringify(log)}
case "$1 $2" in
  "info "*) exit 0 ;;
  "volume ls") printf '%s' ${JSON.stringify(volumes)}; [ -z ${JSON.stringify(volumes)} ] || echo ;;
  "volume inspect") [ "$3" = "ofv-t-vol_1" ] || exit 1 ;;
  "ps -q") printf '%s' ${JSON.stringify(inUse)} ;;
  "run --rm")
    case "$*" in
      *"ls -A"*) printf '%s' ${JSON.stringify(notEmpty)} ;;
      *"tar -x"*) cat > ${JSON.stringify(sink)} ;;
    esac ;;
esac`
  )
  exe('age', `echo "age $*" >> ${JSON.stringify(log)}; cat "\${@: -1}"`)
  exe('zstd', `echo "zstd $*" >> ${JSON.stringify(log)}; cat`)
  const archive = join(dir, 'vbk.tar.zst.age')
  const body = Buffer.from('age-encryption.org/v1\n-> X25519 fake\npayload')
  writeFileSync(archive, body)
  const identity = join(dir, 'key.txt')
  writeFileSync(identity, 'AGE-SECRET-KEY-1FAKE\n')
  const sha = createHash('sha256').update(body).digest('hex')
  const run = (args) => {
    const res = spawnSync('bash', [script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: dir },
    })
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : ''
    return { ...res, calls }
  }
  return {
    dir,
    archive,
    identity,
    sha,
    sink,
    run,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test('refuses without a checksum and on a mismatch, before touching docker', () => {
  const f = fixture()
  try {
    let r = f.run([f.archive, '--identity', f.identity, '--volume-id', 'vol_1'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /no checksum/)
    r = f.run([
      f.archive,
      '--sha256',
      'a'.repeat(64),
      '--identity',
      f.identity,
      '--volume-id',
      'vol_1',
    ])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /MISMATCH/)
    assert.equal(r.calls, '')
  } finally {
    f.cleanup()
  }
})

test('--verify-only checks the digest and the age header only', () => {
  const f = fixture()
  try {
    const r = f.run([f.archive, '--sha256', f.sha.toUpperCase(), '--verify-only'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /sha256 verified/)
    assert.equal(r.calls, '')
    writeFileSync(f.archive, 'plain tar')
    const plain = createHash('sha256').update('plain tar').digest('hex')
    const p = f.run([f.archive, '--sha256', plain, '--verify-only'])
    assert.notEqual(p.status, 0)
    assert.match(p.stderr, /not an age-encrypted archive/)
  } finally {
    f.cleanup()
  }
})

test('restores through age | zstd | tar into the labelled volume', () => {
  const f = fixture()
  try {
    const r = f.run([
      f.archive,
      '--sha256',
      f.sha,
      '--identity',
      f.identity,
      '--volume-id',
      'vol_1',
    ])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.calls, /docker volume ls -q --filter label=openflare\.volume=vol_1/)
    assert.match(r.calls, /age --decrypt --identity /)
    assert.match(r.calls, /zstd -d/)
    assert.match(r.calls, /-v ofv-t-vol_1:\/restore .*--strip-components=1/)
    assert.match(readFileSync(f.sink, 'utf8'), /payload/)
  } finally {
    f.cleanup()
  }
})

test('refuses a missing, in-use or non-empty volume', () => {
  let f = fixture({ volumes: '' })
  try {
    const r = f.run([
      f.archive,
      '--sha256',
      f.sha,
      '--identity',
      f.identity,
      '--volume-id',
      'vol_1',
    ])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /no docker volume labelled openflare\.volume=vol_1/)
  } finally {
    f.cleanup()
  }
  f = fixture({ inUse: 'abc123' })
  try {
    const r = f.run([
      f.archive,
      '--sha256',
      f.sha,
      '--identity',
      f.identity,
      '--docker-volume',
      'ofv-t-vol_1',
    ])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /used by a running container/)
    assert.doesNotMatch(r.calls, /age /)
  } finally {
    f.cleanup()
  }
  f = fixture({ notEmpty: 'PG_VERSION' })
  try {
    const args = [f.archive, '--sha256', f.sha, '--identity', f.identity, '--volume-id', 'vol_1']
    const r = f.run(args)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /not empty .*--replace/)
    const ok = f.run([...args, '--replace'])
    assert.equal(ok.status, 0, ok.stderr)
    assert.match(ok.calls, /find \/restore -mindepth 1/)
  } finally {
    f.cleanup()
  }
})
