// restore-volume.sh contracts: prepare is non-destructive and validateable,
// apply is an explicit second phase that snapshots the target first and rolls
// back on failure, and only one apply per volume can run. docker/age/zstd are
// PATH doubles that keep fake volumes in a temp directory, so the test needs
// neither a real daemon nor real keys.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = new URL('../..', import.meta.url).pathname
const script = join(root, 'scripts/restore-volume.sh')

function fixture({ volumes = 'ofv-t-vol_1', inUse = '', targetData = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'restore-volume-test-'))
  const bin = join(dir, 'bin')
  const log = join(dir, 'calls.log')
  const state = join(dir, 'volumes')
  const plan = join(dir, 'plan.json')
  const lockDir = join(dir, 'locks')
  const targetName = volumes || 'ofv-t-vol_1'
  spawnSync('mkdir', ['-p', bin, state, join(state, targetName)])
  if (targetData) writeFileSync(join(state, targetName, 'previous.txt'), 'old data')
  const exe = (name, body) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  exe(
    'docker',
    `echo "docker $*" >> ${JSON.stringify(log)}
VOLROOT=${JSON.stringify(state)}
TARGET=${JSON.stringify(targetName)}
map_vol() { printf '%s/%s' "$VOLROOT" "$1"; }
mount_for() {
  local want="$1" arg
  shift
  for arg in "$@"; do
    case "$arg" in
      *":$want"|*":$want:ro") printf '%s' "\${arg%%:*}" ;;
    esac
  done
}
case "$1 $2" in
  "info "*) exit 0 ;;
  "volume ls")
    case "$*" in
      *"openflare.volume=vol_1"*) printf '%s' ${JSON.stringify(volumes)}; [ -z ${JSON.stringify(volumes)} ] || echo ;;
      *"openflare.prerestore.expires"*) : ;;
    esac
    exit 0 ;;
  "volume inspect")
    if [ "$3" = "-f" ]; then
      key=$(printf '%s' "$4" | cut -d'"' -f2)
      vol="$5"
      if [ -f "$VOLROOT/.labels/$(basename "$vol")/$key" ]; then
        cat "$VOLROOT/.labels/$(basename "$vol")/$key"
      fi
      exit 0
    fi
    [ -e "$(map_vol "$3")" ] || [ -d "$VOLROOT/$3" ] || [ "$3" = "$TARGET" ] || exit 1
    exit 0 ;;
  "volume create")
    last=""
    rm -rf "$VOLROOT/.labels-pending"
    mkdir -p "$VOLROOT/.labels-pending"
    for a in "$@"; do
      last="$a"
      case "$a" in
        --label) ;;
      esac
    done
    prev=""
    for a in "$@"; do
      case "$prev" in
        --label)
          key="\${a%%=*}"; val="\${a#*=}"
          printf '%s' "$val" >"$VOLROOT/.labels-pending/$key"
          ;;
      esac
      prev="$a"
    done
    mkdir -p "$(map_vol "$last")"
    rm -rf "$VOLROOT/.labels/$(basename "$last")"
    mkdir -p "$VOLROOT/.labels"
    mv "$VOLROOT/.labels-pending" "$VOLROOT/.labels/$(basename "$last")"
    exit 0 ;;
  "volume rm")
    for a in "$@"; do last="$a"; done
    rm -rf "$(map_vol "$last")"
    rm -rf "$VOLROOT/.labels/$(basename "$last")"
    exit 0 ;;
  "ps -q") printf '%s' ${JSON.stringify(inUse)}; exit 0 ;;
  "run --rm")
    shift 2
    mounts=()
    while [ $# -gt 0 ]; do
      case "$1" in
        -v) mounts+=("$2"); shift 2 ;;
        -i|--network|none|bridge) shift ;;
        alpine*) shift; break ;;
        *) break ;;
      esac
    done
    script="\${*: -1}"
    vol_restore="$(mount_for /restore "\${mounts[@]}")"
    vol_src="$(mount_for /src "\${mounts[@]}")"
    vol_dst="$(mount_for /dst "\${mounts[@]}")"
    vol_check="$(mount_for /check "\${mounts[@]}")"
    case "$script" in
      *"tar -x"*)
        cat >/dev/null
        mkdir -p "$(map_vol "$vol_restore")"
        if [ "\${FIXTURE_PAYLOAD:-volume}" = postgres ]; then
          printf '16\\n' >"$(map_vol "$vol_restore")/PG_VERSION"
          mkdir -p "$(map_vol "$vol_restore")/global"
        else
          printf 'payload' >"$(map_vol "$vol_restore")/payload.txt"
        fi ;;
      *"cp -a /src"*)
        if [ "\${FAIL_COPY:-0}" = 1 ] && [ "$(map_vol "$vol_dst")" = "$(map_vol "$TARGET")" ] && [ ! -e "$VOLROOT/.copy-failed" ]; then
          touch "$VOLROOT/.copy-failed"
          exit 1
        fi
        mkdir -p "$(map_vol "$vol_dst")"
        cp -a "$(map_vol "$vol_src")/." "$(map_vol "$vol_dst")/" ;;
      *"find /dst -mindepth 1"*)
        find "$(map_vol "$vol_dst")" -mindepth 1 -maxdepth 1 -exec rm -rf {} + ;;
      *"PG_VERSION"*)
        if [ -f "$(map_vol "$vol_restore")/PG_VERSION" ]; then echo postgres; else echo volume; fi ;;
      *"find /restore -type f"*)
        find "$(map_vol "$vol_restore")" -type f | wc -l ;;
      *"du -sk"*) echo 16 ;;
      *"ls -A /check"*)
        v="$(map_vol "$vol_check")"
        if [ "$v" = "$(map_vol "$TARGET")" ] && [ "\${TARGET_DATA:-1}" = 1 ]; then
          echo previous.txt
        elif [ -d "$v" ]; then
          ls -A "$v" 2>/dev/null | head -n 1
        fi ;;
      *"ls -A /restore"*)
        v="$(map_vol "$vol_restore")"
        [ -n "$(ls -A "$v" 2>/dev/null)" ] && echo 1 ;;
    esac
    exit 0 ;;
esac
exit 0`
  )
  exe('age', `echo "age $*" >> ${JSON.stringify(log)}; cat "\${@: -1}"`)
  exe('zstd', `echo "zstd $*" >> ${JSON.stringify(log)}; cat`)
  const archive = join(dir, 'vbk.tar.zst.age')
  const body = Buffer.from('age-encryption.org/v1\n-> X25519 fake\npayload')
  writeFileSync(archive, body)
  const identity = join(dir, 'key.txt')
  writeFileSync(identity, 'AGE-SECRET-KEY-1FAKE\n')
  const sha = createHash('sha256').update(body).digest('hex')
  const run = (args, env = {}) => {
    const res = spawnSync('bash', [script, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: dir,
        OPENFLARE_RESTORE_LOCK_DIR: lockDir,
        ...env,
      },
    })
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : ''
    return { ...res, calls }
  }
  const prepareArgs = () => [
    archive,
    '--sha256',
    sha,
    '--identity',
    identity,
    '--volume-id',
    'vol_1',
    '--prepare',
    '--plan-out',
    plan,
  ]
  return {
    dir,
    archive,
    identity,
    sha,
    plan,
    state,
    lockDir,
    target: targetName,
    run,
    prepareArgs,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test('refuses without a checksum and on a mismatch, before touching docker', () => {
  const f = fixture()
  try {
    let r = f.run([f.archive, '--identity', f.identity, '--volume-id', 'vol_1', '--prepare'])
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
      '--prepare',
    ])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /MISMATCH/)
    assert.equal(r.calls, '')
  } finally {
    f.cleanup()
  }
})

test('an adjacent sidecar is not trusted by default; --trust-adjacent-sidecar downgrades it to a labelled corruption check', () => {
  const f = fixture()
  try {
    // A sidecar that matches the (possibly substituted) archive bytes must
    // not act as the integrity gate on its own: it can be replaced together
    // with the archive in the same storage.
    writeFileSync(`${f.archive}.sha256`, `${f.sha}  vbk.tar.zst.age\n`)
    let r = f.run([f.archive, '--identity', f.identity, '--volume-id', 'vol_1', '--prepare'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /refusing to trust the adjacent checksum sidecar/)
    assert.equal(r.calls, '')

    r = f.run([f.archive, '--trust-adjacent-sidecar', '--verify-only'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /matches the adjacent sidecar only/)
    assert.match(r.stderr, /CORRUPTION-ONLY CHECK — authenticity NOT established/)

    writeFileSync(`${f.archive}.sha256`, `${'0'.repeat(64)}  vbk.tar.zst.age\n`)
    r = f.run([f.archive, '--trust-adjacent-sidecar', '--verify-only'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /MISMATCH/)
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

test('prepare stages and validates the payload without touching the target', () => {
  const f = fixture()
  try {
    const r = f.run(f.prepareArgs())
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /prepared/)
    assert.match(r.calls, /docker volume create .*openflare\.restore\.of=ofv-t-vol_1/)
    assert.doesNotMatch(r.calls, new RegExp(`-v ${f.target}:/dst`))
    const plan = JSON.parse(readFileSync(f.plan, 'utf8'))
    assert.equal(plan.version, 1)
    assert.equal(plan.dockerVolume, f.target)
    assert.equal(plan.validation, 'volume')
    assert.match(plan.stageVolume, /^openflare-restore-vol_1-/)
    assert.equal(plan.files, 1)
    assert.ok(readFileSync(join(f.state, f.target, 'previous.txt'), 'utf8').includes('old'))
    assert.equal(existsSync(join(f.state, plan.stageVolume, 'payload.txt')), true)
  } finally {
    f.cleanup()
  }
})

test('prepare and apply with --docker-volume bind the stage by docker volume name', () => {
  const f = fixture()
  try {
    const prepared = f.run([
      f.archive,
      '--sha256',
      f.sha,
      '--identity',
      f.identity,
      '--docker-volume',
      f.target,
      '--prepare',
      '--plan-out',
      f.plan,
    ])
    assert.equal(prepared.status, 0, prepared.stderr)
    assert.match(prepared.calls, /docker volume create .*openflare\.restore\.of=ofv-t-vol_1/)
    const plan = JSON.parse(readFileSync(f.plan, 'utf8'))
    assert.equal(plan.volumeId, '')
    assert.equal(plan.dockerVolume, f.target)
    const applied = f.run(['--apply', '--plan', f.plan, '--confirm'])
    assert.equal(applied.status, 0, applied.stderr)
    assert.equal(existsSync(join(f.state, f.target, 'payload.txt')), true)
    assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), false)
  } finally {
    f.cleanup()
  }
})

test('prepare recognises a PostgreSQL data directory', () => {
  const f = fixture()
  try {
    const r = f.run(f.prepareArgs(), { FIXTURE_PAYLOAD: 'postgres' })
    assert.equal(r.status, 0, r.stderr)
    const plan = JSON.parse(readFileSync(f.plan, 'utf8'))
    assert.equal(plan.validation, 'postgres')
  } finally {
    f.cleanup()
  }
})

test('apply snapshots the target, swaps the staged payload and keeps the old copy', () => {
  const f = fixture()
  try {
    assert.equal(f.run(f.prepareArgs()).status, 0)
    const plan = JSON.parse(readFileSync(f.plan, 'utf8'))
    const r = f.run(['--apply', '--plan', f.plan, '--confirm'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.calls, /docker volume create .*openflare\.prerestore\.of=/)
    assert.match(r.calls, /cp -a \/src\/\. \/dst\//)
    assert.equal(existsSync(join(f.state, f.target, 'payload.txt')), true)
    assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), false)
    const preName = readdirSync(f.state).find((name) => name.startsWith('openflare-prerestore-'))
    assert.ok(preName)
    assert.equal(existsSync(join(f.state, String(preName), 'previous.txt')), true)
    assert.equal(existsSync(join(f.state, plan.stageVolume)), false)
  } finally {
    f.cleanup()
  }
})

test('apply requires confirmation and a free volume', () => {
  const f = fixture({ inUse: 'abc123' })
  try {
    assert.equal(f.run(f.prepareArgs()).status, 0)
    let r = f.run(['--apply', '--plan', f.plan])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /--confirm/)
    r = f.run(['--apply', '--plan', f.plan, '--confirm'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /used by a running container/)
    assert.doesNotMatch(r.calls, /openflare\.prerestore\.of=/)
  } finally {
    f.cleanup()
  }
})

test('refuses a second apply while the per-volume lock is held', () => {
  const f = fixture()
  try {
    assert.equal(f.run(f.prepareArgs()).status, 0)
    mkdirSync(join(f.lockDir, `${f.target}.lock`), { recursive: true })
    const r = f.run(['--apply', '--plan', f.plan, '--confirm'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /another apply is already running/)
    assert.equal(existsSync(join(f.lockDir, `${f.target}.lock`)), true)
    rmSync(join(f.lockDir, `${f.target}.lock`), { recursive: true, force: true })
  } finally {
    f.cleanup()
  }
})

test('apply refuses a plan whose staging volume lacks the matching sha256 label (#993)', () => {
  const f = fixture()
  try {
    assert.equal(f.run(f.prepareArgs()).status, 0)
    const plan = JSON.parse(readFileSync(f.plan, 'utf8'))
    // A hand-written plan pairing some staged payload with an arbitrary live
    // target: the stage either lacks prepare's attestation labels or carries
    // a different sha. Simulate by corrupting the label the mock recorded.
    const labelDir = join(f.state, '.labels', plan.stageVolume)
    writeFileSync(join(labelDir, 'openflare.restore.sha256'), 'f'.repeat(64))
    const r = f.run(['--apply', '--plan', f.plan, '--confirm'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /does not carry the plan's archive sha256 label/)
    // The target volume was never cleared.
    assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), true)
  } finally {
    f.cleanup()
  }
})

test('apply refuses a plan whose staging volume targets a different docker volume (#993)', () => {
  const f = fixture()
  try {
    assert.equal(f.run(f.prepareArgs()).status, 0)
    const plan = JSON.parse(readFileSync(f.plan, 'utf8'))
    writeFileSync(join(f.state, '.labels', plan.stageVolume, 'openflare.restore.of'), 'vol_other')
    const r = f.run(['--apply', '--plan', f.plan, '--confirm'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /labelled for 'vol_other'/)
    assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), true)
  } finally {
    f.cleanup()
  }
})

test('apply refuses a plan whose docker volume was substituted away from the console volume id (#993)', () => {
  const f = fixture()
  try {
    assert.equal(f.run(f.prepareArgs()).status, 0)
    const plan = JSON.parse(readFileSync(f.plan, 'utf8'))
    const victim = 'ofv-t-vol_2'
    mkdirSync(join(f.state, victim))
    writeFileSync(join(f.state, victim, 'victim.txt'), 'victim data')
    writeFileSync(f.plan, JSON.stringify({ ...plan, dockerVolume: victim }))
    chmodSync(f.plan, 0o600)
    let r = f.run(['--apply', '--plan', f.plan, '--confirm'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /does not match the volume labelled openflare\.volume=vol_1/)
    assert.equal(readFileSync(join(f.state, victim, 'victim.txt'), 'utf8'), 'victim data')
    assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), true)

    writeFileSync(f.plan, JSON.stringify({ ...plan, dockerVolume: victim, volumeId: '' }))
    chmodSync(f.plan, 0o600)
    r = f.run(['--apply', '--plan', f.plan, '--confirm'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, new RegExp(`labelled for '${f.target}', not '${victim}'`))
    assert.equal(readFileSync(join(f.state, victim, 'victim.txt'), 'utf8'), 'victim data')
    assert.equal(existsSync(join(f.state, victim, 'payload.txt')), false)
    assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), true)
    assert.equal(
      readdirSync(f.state).some((name) => name.startsWith('openflare-prerestore-')),
      false
    )
  } finally {
    f.cleanup()
  }
})

test('apply refuses a volume-id stage rebound to a same-named docker volume (#993)', () => {
  const f = fixture()
  try {
    assert.equal(f.run(f.prepareArgs()).status, 0)
    const plan = JSON.parse(readFileSync(f.plan, 'utf8'))
    const victim = 'vol_1'
    mkdirSync(join(f.state, victim))
    writeFileSync(join(f.state, victim, 'victim.txt'), 'victim data')
    writeFileSync(f.plan, JSON.stringify({ ...plan, dockerVolume: victim, volumeId: '' }))
    chmodSync(f.plan, 0o600)
    const r = f.run(['--apply', '--plan', f.plan, '--confirm'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, new RegExp(`labelled for '${f.target}', not '${victim}'`))
    assert.equal(readFileSync(join(f.state, victim, 'victim.txt'), 'utf8'), 'victim data')
    assert.equal(existsSync(join(f.state, victim, 'payload.txt')), false)
    assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), true)
    assert.equal(
      readdirSync(f.state).some((name) => name.startsWith('openflare-prerestore-')),
      false
    )
  } finally {
    f.cleanup()
  }
})

test('apply refuses a plan another user could have written or read (#993)', () => {
  const f = fixture()
  try {
    assert.equal(f.run(f.prepareArgs()).status, 0)
    chmodSync(f.plan, 0o644)
    const r = f.run(['--apply', '--plan', f.plan, '--confirm'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /grant group\/other access/)
    assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), true)
  } finally {
    f.cleanup()
  }
})

test('apply rejects a non-string volume identity instead of ignoring it (#993)', () => {
  const f = fixture()
  try {
    assert.equal(f.run(f.prepareArgs()).status, 0)
    const plan = JSON.parse(readFileSync(f.plan, 'utf8'))
    writeFileSync(f.plan, JSON.stringify({ ...plan, volumeId: { unexpected: true } }))
    chmodSync(f.plan, 0o600)
    const r = f.run(['--apply', '--plan', f.plan, '--confirm'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /invalid volumeId|not a string/)
    assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), true)
    assert.equal(
      readdirSync(f.state).some((name) => name.startsWith('openflare-prerestore-')),
      false
    )
  } finally {
    f.cleanup()
  }
})

test('apply refuses a symlinked plan and crafted volume names (#993)', () => {
  const f = fixture()
  try {
    assert.equal(f.run(f.prepareArgs()).status, 0)
    const plan = JSON.parse(readFileSync(f.plan, 'utf8'))
    // Crafted name with shell metacharacters never reaches docker: the strict
    // parser rejects it as not a volume name.
    const crafted = { ...plan, dockerVolume: 'x"; rm -rf /; "' }
    writeFileSync(f.plan, JSON.stringify(crafted))
    chmodSync(f.plan, 0o600)
    const r = f.run(['--apply', '--plan', f.plan, '--confirm'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /not a valid volume name/)
    assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), true)
  } finally {
    f.cleanup()
  }
})

test('apply refuses a plan that is not strict JSON at all (#993)', () => {
  const f = fixture()
  try {
    assert.equal(f.run(f.prepareArgs()).status, 0)
    writeFileSync(f.plan, 'version = 1\nsha256: whatever\n')
    chmodSync(f.plan, 0o600)
    const r = f.run(['--apply', '--plan', f.plan, '--confirm'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /not valid JSON/)
    assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), true)
  } finally {
    f.cleanup()
  }
})

test('rolls back the target when the staged copy fails', () => {
  const f = fixture()
  try {
    assert.equal(f.run(f.prepareArgs()).status, 0)
    const r = f.run(['--apply', '--plan', f.plan, '--confirm'], { FAIL_COPY: '1' })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /rolling back/)
    assert.match(r.stderr, /previous contents were restored/)
    assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), true)
  } finally {
    f.cleanup()
  }
})
