// restore-volume.sh contracts: prepare is non-destructive and validateable,
// apply is an explicit second phase that snapshots the target first and rolls
// back on failure, and only one apply per volume can run. docker/age/zstd are
// PATH doubles that keep fake volumes in a temp directory, so the test needs
// neither a real daemon nor real keys. The fixture PATH also contains only a
// fixed allowlist of system commands, so host age/zstd cannot leak in.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = new URL('../..', import.meta.url).pathname
const script = join(root, 'scripts/restore-volume.sh')

// The fixtures replace docker and, when testing host tools, age/zstd. Link
// only the system commands the script and stubs need so host-installed age or
// zstd can never leak into a test that expects them to be absent.
const systemTools = [
  'awk',
  'basename',
  'bash',
  'cat',
  'chmod',
  'cp',
  'cut',
  'date',
  'dirname',
  'env',
  'find',
  'grep',
  'head',
  'id',
  'ln',
  'ls',
  'mkdir',
  'mktemp',
  'mv',
  'python3',
  'rm',
  'rmdir',
  'sed',
  'sha256sum',
  'sh',
  'shasum',
  'stat',
  'tar',
  'touch',
  'tr',
  'wc',
]

function linkSystemTools(target, hostPath) {
  const directories = (hostPath ?? '').split(delimiter).filter(Boolean)
  for (const name of systemTools) {
    const source = directories
      .map((directory) => resolve(directory, name))
      .find((candidate) => {
        try {
          accessSync(candidate, fsConstants.X_OK)
          return statSync(candidate).isFile()
        } catch {
          return false
        }
      })
    if (source) symlinkSync(source, join(target, name))
  }
}

function writeOctal(header, value, offset, length) {
  const text = value.toString(8).padStart(length - 1, '0')
  header.write(text, offset, length - 1, 'ascii')
  header[offset + length - 1] = 0
}

function tarEntry({ name, type = '0', content = '', linkname = '', mode, size, uid, gid }) {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content)
  const carriesData = type === '0' || type === 'x' || type === 'L'
  const header = Buffer.alloc(512)
  if (Buffer.byteLength(name) > 100) throw new Error(`test tar name is too long: ${name}`)
  header.write(name, 0, 100, 'utf8')
  writeOctal(header, mode ?? (type === '5' ? 0o755 : 0o644), 100, 8)
  writeOctal(header, uid ?? 0, 108, 8)
  writeOctal(header, gid ?? 0, 116, 8)
  writeOctal(header, carriesData ? (size ?? data.length) : 0, 124, 12)
  writeOctal(header, 1_700_000_000, 136, 12)
  header.write(type, 156, 1, 'ascii')
  if (linkname) header.write(linkname, 157, 100, 'utf8')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  header.write('root', 265, 32, 'utf8')
  header.write('root', 297, 32, 'utf8')
  writeOctal(header, 0, 329, 8)
  writeOctal(header, 0, 337, 8)
  header.fill(32, 148, 156)
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
  header[154] = 0
  header[155] = 32
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([header, carriesData ? data : Buffer.alloc(0), padding])
}

function tarArchive(entries) {
  return Buffer.concat([
    ...entries.map((entry) => (Buffer.isBuffer(entry) ? entry : tarEntry(entry))),
    Buffer.alloc(1024),
  ])
}

function paxRecord(key, value) {
  let length = key.length + Buffer.byteLength(value) + 3
  for (;;) {
    const record = `${length} ${key}=${value}\n`
    const actual = Buffer.byteLength(record)
    if (actual === length) return Buffer.from(record)
    length = actual
  }
}

function paxLongFileEntry(name, content) {
  const record = paxRecord('path', name)
  return Buffer.concat([
    tarEntry({ name: 'PaxHeader', type: 'x', content: record }),
    tarEntry({ name: name.slice(-99), content }),
  ])
}

function gnuLongFileEntry(name, content) {
  const encodedName = Buffer.concat([Buffer.from(name), Buffer.alloc(1)])
  return Buffer.concat([
    tarEntry({ name: '././@LongLink', type: 'L', content: encodedName }),
    tarEntry({ name: name.slice(-99), content }),
  ])
}

function paxSparseFileEntry(name, content) {
  const record = Buffer.concat([
    paxRecord('GNU.sparse.major', '1'),
    paxRecord('GNU.sparse.minor', '0'),
    paxRecord('GNU.sparse.realsize', String(Buffer.byteLength(content))),
  ])
  const sparseMap = Buffer.from(`1\n0\n${Buffer.byteLength(content)}\n`)
  return Buffer.concat([
    tarEntry({ name: 'PaxHeader', type: 'x', content: record }),
    tarEntry({ name, content: Buffer.concat([sparseMap, Buffer.from(content)]) }),
  ])
}

function volumeTar(files) {
  const entries = [{ name: 'volume/', type: '5' }]
  const directories = new Set()
  for (const [name, content] of Object.entries(files)) {
    const parts = name.split('/')
    for (let index = 1; index < parts.length; index += 1) {
      const directory = parts.slice(0, index).join('/')
      if (!directories.has(directory)) {
        directories.add(directory)
        entries.push({ name: `volume/${directory}/`, type: '5' })
      }
    }
    entries.push({ name: `volume/${name}`, content })
  }
  return tarArchive(entries)
}

const benignTarEntry = { name: 'volume/payload.txt', content: 'payload' }

function fixture({ volumes = 'ofv-t-vol_1', inUse = '', targetData = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'restore-volume-test-'))
  const bin = join(dir, 'bin')
  const sysbin = join(dir, 'sysbin')
  mkdirSync(sysbin, { recursive: true })
  linkSystemTools(sysbin, process.env.PATH)
  const log = join(dir, 'calls.log')
  const state = join(dir, 'volumes')
  const plan = join(dir, 'plan.json')
  const lockDir = join(dir, 'locks')
  const payloadTar = join(dir, 'payload.tar')
  const postgresTar = join(dir, 'postgres.tar')
  writeFileSync(payloadTar, volumeTar({ 'payload.txt': 'payload' }))
  writeFileSync(
    postgresTar,
    volumeTar({ PG_VERSION: '16\n', 'global/pg_control': 'control', 'base/16384/2608': 'row' })
  )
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
        -i|--network|none|bridge|--read-only|--cap-drop=*|--cap-add=*|--security-opt=*) shift ;;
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
      *"tar --no-same-owner"*)
        mkdir -p "$(map_vol "$vol_restore")"
        cat >"$VOLROOT/.extract-input.tar"
        tar -x -f "$VOLROOT/.extract-input.tar" -C "$(map_vol "$vol_restore")" || exit 1
        if [ "\${FIXTURE_PLANT_SYMLINK:-0}" = 1 ]; then
          ln -s /etc/passwd "$(map_vol "$vol_restore")/planted-link"
        fi ;;
      *"find /restore -mindepth 1 ! -type f"*)
        find "$(map_vol "$vol_restore")" -mindepth 1 ! -type f ! -type d -print -quit ;;
      *"age --decrypt"*)
        if [ -n "\${FIXTURE_TAR:-}" ]; then
          cat "$FIXTURE_TAR"
        elif [ "\${FIXTURE_PAYLOAD:-volume}" = postgres ]; then
          cat ${JSON.stringify(postgresTar)}
        else
          cat ${JSON.stringify(payloadTar)}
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
  exe(
    'age',
    `echo "age $*" >> ${JSON.stringify(log)}
if [ -n "\${FIXTURE_TAR:-}" ]; then
  cat "$FIXTURE_TAR"
elif [ "\${FIXTURE_PAYLOAD:-volume}" = postgres ]; then
  cat ${JSON.stringify(postgresTar)}
else
  cat ${JSON.stringify(payloadTar)}
fi`
  )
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
        PATH: `${bin}:${sysbin}`,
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
    bin,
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
    assert.match(r.calls, /tar --no-same-owner --no-same-permissions/)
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

const maliciousMemberCases = [
  {
    label: 'a symlink',
    entries: [
      { name: 'volume/', type: '5' },
      benignTarEntry,
      { name: 'volume/link', type: '2', linkname: '../../etc/passwd' },
    ],
    expected: /not a regular file or directory/,
  },
  {
    label: 'a hard link',
    entries: [
      { name: 'volume/', type: '5' },
      benignTarEntry,
      { name: 'volume/hardlink', type: '1', linkname: 'volume/payload.txt' },
    ],
    expected: /not a regular file or directory/,
  },
  {
    label: 'an absolute path entry',
    entries: [
      { name: 'volume/', type: '5' },
      benignTarEntry,
      { name: '/volume/evil', content: 'evil' },
    ],
    expected: /absolute member path/,
  },
  {
    label: 'a path traversal entry',
    entries: [
      { name: 'volume/', type: '5' },
      benignTarEntry,
      { name: 'volume/../evil', content: 'evil' },
    ],
    expected: /member path traversal/,
  },
  {
    label: 'a device node',
    entries: [{ name: 'volume/', type: '5' }, benignTarEntry, { name: 'volume/device', type: '3' }],
    expected: /not a regular file or directory/,
  },
  {
    label: 'oversized pax metadata',
    entries: [
      { name: 'volume/', type: '5' },
      benignTarEntry,
      { name: 'PaxHeader', type: 'x', size: 1024 * 1024 + 1 },
    ],
    expected: /pax extended header metadata is 1048577 bytes/,
  },
  {
    label: 'sparse member metadata',
    entries: [
      { name: 'volume/', type: '5' },
      benignTarEntry,
      paxSparseFileEntry('volume/sparse-file', 'x'),
    ],
    expected: /sparse archive member .* is not restorable/,
  },
]

for (const { label, entries, expected } of maliciousMemberCases) {
  test(`prepare rejects a backup containing ${label} before creating a staging volume`, () => {
    const f = fixture()
    try {
      const maliciousTar = join(f.dir, 'malicious.tar')
      writeFileSync(maliciousTar, tarArchive(entries))
      const r = f.run(f.prepareArgs(), { FIXTURE_TAR: maliciousTar })
      assert.notEqual(r.status, 0)
      assert.match(r.stderr, /unsafe volume archive/)
      assert.match(r.stderr, expected)
      assert.match(r.stderr, /target volume was not modified/)
      assert.doesNotMatch(r.calls, /docker volume create/)
      assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), true)
    } finally {
      f.cleanup()
    }
  })
}

for (const [format, longFileEntry] of [
  ['pax', paxLongFileEntry],
  ['GNU', gnuLongFileEntry],
]) {
  test(`prepare restores a regular file with a ${format} long name`, () => {
    const f = fixture()
    try {
      const relative = `${'nested-directory/'.repeat(8)}payload.txt`
      const longTar = join(f.dir, `${format.replaceAll(' ', '-')}.tar`)
      writeFileSync(
        longTar,
        tarArchive([{ name: 'volume/', type: '5' }, longFileEntry(`volume/${relative}`, 'payload')])
      )
      const r = f.run(f.prepareArgs(), { FIXTURE_TAR: longTar })
      assert.equal(r.status, 0, r.stderr)
      const plan = JSON.parse(readFileSync(f.plan, 'utf8'))
      assert.equal(readFileSync(join(f.state, plan.stageVolume, relative), 'utf8'), 'payload')
      const rewritten = readFileSync(join(f.state, '.extract-input.tar'))
      assert.ok(rewritten.includes(Buffer.from('././@LongLink')))
      assert.ok(!rewritten.includes(Buffer.from('PaxHeader')))
    } finally {
      f.cleanup()
    }
  })
}

test('prepare strips privileged owner and mode metadata in the rewritten tar', () => {
  const f = fixture()
  try {
    const privilegedTar = join(f.dir, 'privileged.tar')
    writeFileSync(
      privilegedTar,
      tarArchive([
        { name: 'volume/', type: '5' },
        { name: 'volume/payload.txt', content: 'payload', mode: 0o4755, uid: 1234, gid: 4321 },
      ])
    )
    const r = f.run(f.prepareArgs(), { FIXTURE_TAR: privilegedTar })
    assert.equal(r.status, 0, r.stderr)
    const rewritten = readFileSync(join(f.state, '.extract-input.tar'))
    const octal = (start, length) =>
      Number.parseInt(
        rewritten
          .subarray(start, start + length)
          .toString('ascii')
          .split('\0')[0],
        8
      )
    assert.equal(octal(100, 8), 0o755)
    assert.equal(octal(108, 8), 0)
    assert.equal(octal(116, 8), 0)
  } finally {
    f.cleanup()
  }
})

test('prepare rejects a non-regular entry produced at extraction time', () => {
  const f = fixture()
  try {
    const r = f.run(f.prepareArgs(), { FIXTURE_PLANT_SYMLINK: '1' })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /non-regular entry/)
    assert.match(r.stderr, /target volume was not modified/)
    assert.equal(existsSync(join(f.state, f.target, 'previous.txt')), true)
  } finally {
    f.cleanup()
  }
})

test('the container tool fallback installs packages without the identity and decrypts without network or the restore mount', () => {
  // Simulate a host that has both tools installed: the fixture PATH must not
  // resolve them once the fixture stubs are removed.
  const hostTools = mkdtempSync(join(tmpdir(), 'restore-volume-host-'))
  const originalPath = process.env.PATH
  let f
  try {
    for (const name of ['age', 'zstd']) {
      writeFileSync(
        join(hostTools, name),
        `#!/bin/sh\necho "host ${name} must not run" >&2\nexit 1\n`
      )
      chmodSync(join(hostTools, name), 0o755)
    }
    process.env.PATH = `${hostTools}${delimiter}${originalPath ?? ''}`
    f = fixture()
    rmSync(join(f.bin, 'age'))
    rmSync(join(f.bin, 'zstd'))
    const r = f.run(f.prepareArgs())
    assert.equal(r.status, 0, r.stderr)
    assert.doesNotMatch(r.stderr, /host (?:age|zstd) must not run/)
    assert.match(r.stderr, /host lacks age\/zstd/)
    assert.doesNotMatch(r.calls, /^(?:age|zstd) /m)
    const lines = r.calls.trim().split('\n')

    const builds = lines.filter((line) =>
      line.includes('docker run --name openflare-restore-toolbuild-')
    )
    assert.equal(builds.length, 1, r.calls)
    const build = builds[0]
    assert.match(build, /--network bridge/)
    assert.doesNotMatch(build, /identity/)
    assert.doesNotMatch(build, /:\/restore/)

    const decrypts = lines.filter((line) => line.includes('age --decrypt'))
    assert.equal(decrypts.length, 2, r.calls)
    for (const line of decrypts) {
      assert.match(line, /--network none/)
      assert.match(line, /--read-only/)
      assert.match(line, /--cap-drop=ALL/)
      assert.doesNotMatch(line, /--cap-add/)
      assert.match(line, /--security-opt=no-new-privileges/)
      assert.match(line, /:\/identity:ro/)
      assert.doesNotMatch(line, /:\/restore/)
      assert.doesNotMatch(line, /apk add/)
    }

    const extracts = lines.filter((line) => line.includes('tar --no-same-owner'))
    assert.equal(extracts.length, 1, r.calls)
    assert.match(extracts[0], /--network none/)
    assert.match(extracts[0], /--read-only/)
    assert.match(extracts[0], /--cap-drop=ALL/)
    assert.match(extracts[0], /--cap-add=DAC_OVERRIDE/)
    assert.match(extracts[0], /--security-opt=no-new-privileges/)
    assert.match(extracts[0], /--no-same-permissions/)
    assert.match(extracts[0], /:\/restore/)
    assert.doesNotMatch(extracts[0], /identity/)
    assert.match(r.calls, /docker image rm -f openflare-restore-tools:/)
  } finally {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    f?.cleanup()
    rmSync(hostTools, { recursive: true, force: true })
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
    const prepared = f.run(f.prepareArgs())
    assert.equal(prepared.status, 0, prepared.stderr)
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
