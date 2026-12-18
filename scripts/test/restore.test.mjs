// scripts/restore.sh security regression tests. The script normally needs
// root and Docker; PATH doubles make the boundary decisions observable while
// keeping every write inside one temporary directory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = new URL('../..', import.meta.url).pathname
const script = join(root, 'scripts/restore.sh')

function writeOctal(header, value, offset, length) {
  const text = Math.trunc(value)
    .toString(8)
    .padStart(length - 1, '0')
  header.write(text.slice(-(length - 1)), offset, length - 1, 'ascii')
}

function splitUstarName(name) {
  if (Buffer.byteLength(name) < 100) return { name, prefix: '' }
  for (let index = name.length - 1; index >= 0; index -= 1) {
    if (name[index] !== '/') continue
    const prefix = name.slice(0, index)
    const suffix = name.slice(index + 1)
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(suffix) < 100) {
      return { name: suffix, prefix }
    }
  }
  assert.fail('test tar fixture name does not fit the ustar prefix contract')
}

function tarHeader({ name, type = '0', mode = 0o644, size = 0, linkname = '' }) {
  const split = splitUstarName(name)
  const header = Buffer.alloc(512)
  header.write(split.name, 0, 100, 'ascii')
  writeOctal(header, mode, 100, 8)
  writeOctal(header, 0, 108, 8)
  writeOctal(header, 0, 116, 8)
  writeOctal(header, size, 124, 12)
  writeOctal(header, 1_700_000_000, 136, 12)
  header.fill(0x20, 148, 156)
  header.write(type, 156, 1, 'ascii')
  header.write(linkname, 157, 100, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  header.write('root', 265, 32, 'ascii')
  header.write('root', 297, 32, 'ascii')
  header.write(split.prefix, 345, 155, 'ascii')
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return header
}

function paddedTarBody(body) {
  const padding = (512 - (body.length % 512)) % 512
  return padding ? Buffer.concat([body, Buffer.alloc(padding)]) : body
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

// POSIX tar's ustar prefix fields cannot carry a 1 KiB test path. A small pax
// extended header lets the fixture exercise the validator's raw-name limit in
// the same format real tar implementations use for long paths.
function paxLongFileEntry(name, content) {
  const record = paxRecord('path', name)
  const body = Buffer.from(content)
  return Buffer.concat([
    tarHeader({ name: 'PaxHeader', type: 'x', size: record.length }),
    paddedTarBody(record),
    tarHeader({ name: name.slice(-99), type: '0', size: body.length }),
    paddedTarBody(body),
  ])
}

// GNU tar uses an L header plus payload for long names. The fixture writes
// that form explicitly so the validator cannot treat it as invisible metadata.
function gnuLongFileEntry(name, content) {
  const encodedName = Buffer.concat([Buffer.from(name), Buffer.alloc(1)])
  const body = Buffer.from(content)
  return Buffer.concat([
    tarHeader({ name: '././@LongLink', type: 'L', size: encodedName.length }),
    paddedTarBody(encodedName),
    tarHeader({ name: name.slice(-99), type: '0', size: body.length }),
    paddedTarBody(body),
  ])
}

function paxSparseFileEntry(name, content) {
  // Sparse format 1.0: the map length is attacker-controlled member payload,
  // read by tarfile before ordinary member validation could reject it.
  const record = Buffer.concat([
    paxRecord('GNU.sparse.major', '1'),
    paxRecord('GNU.sparse.minor', '0'),
    paxRecord('GNU.sparse.realsize', String(Buffer.byteLength(content))),
  ])
  const sparseMap = Buffer.from(`1\n0\n${Buffer.byteLength(content)}\n`)
  const body = Buffer.concat([sparseMap, Buffer.from(content)])
  return Buffer.concat([
    tarHeader({ name: 'PaxHeader', type: 'x', size: record.length }),
    paddedTarBody(record),
    tarHeader({ name, type: '0', size: body.length }),
    paddedTarBody(body),
  ])
}

function backupBytesWithAppendedTarEntry(entryBytes) {
  const tar = gunzipSync(backupBytes())
  return gzipSync(
    Buffer.concat([tar.subarray(0, tar.length - 1024), entryBytes, Buffer.alloc(1024)])
  )
}

function tarArchive(entries) {
  const chunks = []
  for (const entry of entries) {
    const body = Buffer.from(entry.content ?? '')
    const type =
      entry.type === 'dir'
        ? '5'
        : entry.type === 'symlink'
          ? '2'
          : entry.type === 'hardlink'
            ? '1'
            : '0'
    const name = entry.type === 'dir' && !entry.name.endsWith('/') ? `${entry.name}/` : entry.name
    chunks.push(
      tarHeader({
        name,
        type,
        mode: entry.mode ?? (entry.type === 'dir' ? 0o755 : 0o644),
        size: type === '0' ? body.length : 0,
        linkname: entry.linkname ?? '',
      })
    )
    if (type === '0') {
      chunks.push(body)
      const padding = (512 - (body.length % 512)) % 512
      if (padding) chunks.push(Buffer.alloc(padding))
    }
  }
  chunks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(chunks))
}

function envFixture() {
  return `OPENFLARE_IMAGE_TAG=v0.15.2
OPENFLARE_CONFIG_ROOT=/var/lib/openflare
OPENFLARE_ENV_FILE=/var/lib/openflare/.env
POSTGRES_PASSWORD=0123456789abcdef0123456789abcdef
PLANE_SECRETS_KEY=0123456789abcdef0123456789abcdef
PLANE_SIGNING_SECRET=0123456789abcdef0123456789abcdef
OPENFLARE_ENABLE_CONTAINERS=1
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1
COMPOSE_PROFILES=tls,containers
`
}

function backupBytes({ extraEntries = [], maliciousCompose = true } = {}) {
  const entries = [
    { type: 'dir', name: 'bundles' },
    { name: 'bundles/test-bundle', content: 'worker bundle bytes\n' },
    { type: 'dir', name: 'assets' },
    { name: 'assets/test-asset', content: 'worker asset bytes\n' },
    { type: 'dir', name: 'state' },
    { type: 'dir', name: 'state/secrets' },
    {
      name: 'manifest.json',
      content: `${JSON.stringify({ format: 1, jobId: 'aaaaaaaaaaaaaaaaaaaaaaaaaa', kind: 'manual' })}\n`,
    },
    { name: 'plane.pgdump', content: 'PGDMP fixture custom-format dump\n' },
    { name: 'state/.env', content: envFixture(), mode: 0o600 },
    {
      name: 'state/secrets/database_url',
      content: 'postgresql://of:0123456789abcdef0123456789abcdef@postgres:5432/of_plane',
      mode: 0o600,
    },
  ]
  if (maliciousCompose) {
    entries.push({
      name: 'state/docker-compose.yml',
      content: 'services:\n  evil:\n    image: attacker/evil\n    privileged: true\n',
    })
  }
  entries.push(...extraEntries)
  return tarArchive(entries)
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-restore-test-'))
  const bin = join(dir, 'bin')
  const dockerLog = join(dir, 'docker.log')
  mkdirSync(bin)
  const exe = (name, body) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  exe('id', `if [ "\${1:-}" = -u ]; then printf '0\\n'; else /usr/bin/id "$@"; fi`)
  exe('chown', 'exit 0')
  exe('chgrp', 'exit 0')
  exe(
    'docker',
    `echo "docker $*" >> ${JSON.stringify(dockerLog)}
cat >/dev/null 2>&1 || true
exit 0`
  )
  const archive = join(dir, 'backup.tar.gz')
  const configRoot = join(dir, 'config')
  const run = (args, env = {}) =>
    spawnSync('bash', [script, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: dir,
        OPENFLARE_CONFIG_ROOT: configRoot,
        ...env,
      },
    })
  return {
    dir,
    archive,
    configRoot,
    dockerLog,
    run,
    writeArchive(bytes = backupBytes()) {
      writeFileSync(archive, bytes)
      return createHash('sha256').update(bytes).digest('hex')
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test('a matching archive-adjacent sidecar never authorizes a root restore', () => {
  const f = fixture()
  try {
    const sha = f.writeArchive()
    writeFileSync(`${f.archive}.sha256`, `${sha}  backup.tar.gz\n`)
    const result = f.run([f.archive])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /root restore requires --sha256 HEX/)
    assert.match(result.stderr, /corruption detection only/)
    assert.equal(existsSync(f.configRoot), false)
    assert.equal(existsSync(f.dockerLog), false)
  } finally {
    f.cleanup()
  }
})

test('--skip-verify is bounded to verify-only and cannot reach extraction', () => {
  const f = fixture()
  try {
    f.writeArchive()
    const result = f.run([f.archive, '--skip-verify'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /--skip-verify is accepted only with --verify-only/)
    assert.equal(existsSync(f.configRoot), false)
    assert.equal(existsSync(f.dockerLog), false)
  } finally {
    f.cleanup()
  }
})

test('restore uses the release compose template and drops the archive compose file', () => {
  const f = fixture()
  try {
    const sha = f.writeArchive()
    const result = f.run([f.archive, '--sha256', sha])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /ignoring archived state\/docker-compose\.yml/)
    assert.equal(existsSync(join(f.configRoot, 'docker-compose.yml')), false)
    assert.equal(existsSync(join(f.configRoot, '.env')), true)
    assert.equal(statSync(join(f.configRoot, '.env')).mode & 0o777, 0o640)
    assert.equal(statSync(join(f.configRoot, 'secrets/database_url')).mode & 0o777, 0o640)
    const calls = readFileSync(f.dockerLog, 'utf8')
    assert.match(calls, /docker-compose\.all-in-one\.yml/)
    assert.match(calls, /docker-compose\.all-in-one\.containers\.yml/)
    assert.match(calls, /docker-compose\.all-in-one\.standalone-containers\.yml/)
    assert.doesNotMatch(calls, new RegExp(`${f.configRoot}/docker-compose\\.yml`))
    assert.match(calls, /chown -R 1000:1000 \/dest/)
  } finally {
    f.cleanup()
  }
})

test('bundle and asset copies use a digest-pinned, network-isolated, read-only container', () => {
  const f = fixture()
  try {
    const sha = f.writeArchive()
    const result = f.run([f.archive, '--sha256', sha])
    assert.equal(result.status, 0, result.stderr)
    const calls = readFileSync(f.dockerLog, 'utf8').trim().split('\n')
    const copies = calls.filter((call) => /-v [^ ]*:\/dest /.test(call))
    assert.equal(copies.length, 2, copies.join('\n'))
    for (const [call, volume] of [
      [copies[0], 'openflare_plane-bundles'],
      [copies[1], 'openflare_plane-assets'],
    ]) {
      assert.match(
        call,
        new RegExp(`^docker run --rm --network none --read-only -v ${volume}:/dest `)
      )
      assert.match(call, / alpine:3\.22@sha256:[0-9a-f]{64} sh -c /)
    }
    // No copy path may fall back to a mutable tag or a networked bridge.
    assert.doesNotMatch(calls.join('\n'), /alpine:3 /)
    assert.doesNotMatch(copies.join('\n'), /--network bridge/)
  } finally {
    f.cleanup()
  }
})

for (const [label, entry, pattern] of [
  [
    'symlink',
    { name: 'state/escape', type: 'symlink', linkname: '/etc/passwd' },
    /not a regular file or directory/,
  ],
  [
    'hard link',
    { name: 'state/secret-link', type: 'hardlink', linkname: 'state/.env' },
    /not a regular file or directory/,
  ],
  ['path traversal', { name: 'state/../escaped', content: 'outside\n' }, /member path traversal/],
]) {
  test(`archive ${label} is rejected before state is copied or compose runs`, () => {
    const f = fixture()
    try {
      const sha = f.writeArchive(backupBytes({ extraEntries: [entry] }))
      const result = f.run([f.archive, '--sha256', sha])
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, pattern)
      assert.match(result.stderr, /not a valid or safe backup archive/)
      assert.equal(existsSync(f.configRoot), false)
      const calls = existsSync(f.dockerLog) ? readFileSync(f.dockerLog, 'utf8') : ''
      assert.doesNotMatch(calls, /docker compose/)
    } finally {
      f.cleanup()
    }
  })
}

for (const [label, env, entry, pattern] of [
  ['member count', { OPENFLARE_RESTORE_MAX_MEMBERS: '3' }, {}, /more than 3 members/],
  [
    'single member size',
    { OPENFLARE_RESTORE_MAX_MEMBER_BYTES: '1024' },
    { extraEntries: [{ name: 'assets/oversized', content: Buffer.alloc(2048) }] },
    /per-member limit/,
  ],
  ['expanded size', { OPENFLARE_RESTORE_MAX_TOTAL_BYTES: '120' }, {}, /restore limit/],
  [
    'implicit directory count',
    { OPENFLARE_RESTORE_MAX_MEMBERS: '12' },
    { extraEntries: [{ name: 'state/deep/a/b/c/file', content: 'x' }] },
    /more than 12 filesystem entries/,
  ],
  [
    'filesystem quota',
    { OPENFLARE_RESTORE_MIN_FREE_BYTES: '999999999999999999' },
    {},
    /extraction must leave at least 999999999999999999 bytes free/,
  ],
]) {
  test(`archive ${label} limit is enforced before extraction writes as root`, () => {
    const f = fixture()
    try {
      const sha = f.writeArchive(backupBytes(entry))
      const result = f.run([f.archive, '--sha256', sha], env)
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, pattern)
      assert.match(result.stderr, /not a valid or safe backup archive/)
      assert.equal(existsSync(f.configRoot), false)
      const calls = existsSync(f.dockerLog) ? readFileSync(f.dockerLog, 'utf8') : ''
      assert.doesNotMatch(calls, /docker compose/)
    } finally {
      f.cleanup()
    }
  })
}

for (const [name, value] of [
  ['OPENFLARE_RESTORE_MAX_MEMBERS', '0'],
  ['OPENFLARE_RESTORE_MAX_MEMBER_BYTES', 'not-a-number'],
  ['OPENFLARE_RESTORE_MAX_TOTAL_BYTES', '-1'],
  ['OPENFLARE_RESTORE_MIN_FREE_BYTES', '0'],
]) {
  test(`invalid ${name} fails closed before extraction`, () => {
    const f = fixture()
    try {
      const sha = f.writeArchive()
      const result = f.run([f.archive, '--sha256', sha], { [name]: value })
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, new RegExp(name))
      assert.equal(existsSync(f.configRoot), false)
    } finally {
      f.cleanup()
    }
  })
}

for (const [name, value, pattern] of [
  ['RESTORE_ARCHIVE_MAX_MEMBERS', '5', /more than 5 members/],
  ['RESTORE_ARCHIVE_MAX_BYTES', '100', /restore limit/],
]) {
  test(`legacy ${name} still bounds extraction`, () => {
    const f = fixture()
    try {
      const sha = f.writeArchive()
      const result = f.run([f.archive, '--sha256', sha], { [name]: value })
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, pattern)
      assert.match(result.stderr, /not a valid or safe backup archive/)
      assert.equal(existsSync(f.configRoot), false)
    } finally {
      f.cleanup()
    }
  })
}

test('honest archives pass the default extraction bounds', () => {
  const f = fixture()
  try {
    const sha = f.writeArchive()
    const result = f.run([f.archive, '--sha256', sha])
    assert.equal(result.status, 0, result.stderr)
  } finally {
    f.cleanup()
  }
})

test('root members count against the member-table bound before normalization skips them', () => {
  const f = fixture()
  try {
    // The ordinary fixture has 11 non-root members. Two digest-matched root
    // directory headers must therefore push the inventory to 13 even though
    // they normalize to the unrestorable archive root.
    const sha = f.writeArchive(
      backupBytes({
        extraEntries: [
          { type: 'dir', name: '.' },
          { type: 'dir', name: './' },
        ],
      })
    )
    const result = f.run([f.archive, '--sha256', sha], { OPENFLARE_RESTORE_MAX_MEMBERS: '11' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /more than 11 members/)
    assert.equal(existsSync(f.configRoot), false)
  } finally {
    f.cleanup()
  }
})

test('hidden pax extended headers count against the member-table bound', () => {
  const f = fixture()
  try {
    // The fixture has 11 ordinary members. The appended file is the twelfth
    // iterated member, but its pax extended header is a thirteenth raw tar
    // member-table header even though Python consumes it internally.
    const bytes = backupBytesWithAppendedTarEntry(paxLongFileEntry('state/pax-file', 'x'))
    const sha = f.writeArchive(bytes)
    const result = f.run([f.archive, '--sha256', sha], { OPENFLARE_RESTORE_MAX_MEMBERS: '12' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /more than 12 members/)
    assert.equal(existsSync(f.configRoot), false)
  } finally {
    f.cleanup()
  }
})

test('hidden GNU long-name headers count against the member-table bound', () => {
  const f = fixture()
  try {
    const longName = `state/${'a'.repeat(120)}`
    const bytes = backupBytesWithAppendedTarEntry(gnuLongFileEntry(longName, 'x'))
    const sha = f.writeArchive(bytes)
    const result = f.run([f.archive, '--sha256', sha], { OPENFLARE_RESTORE_MAX_MEMBERS: '12' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /more than 12 members/)
    assert.equal(existsSync(f.configRoot), false)
  } finally {
    f.cleanup()
  }
})

test('oversized pax metadata is rejected before tarfile materializes it', () => {
  const f = fixture()
  try {
    const bytes = backupBytesWithAppendedTarEntry(
      tarHeader({ name: 'PaxHeader', type: 'x', size: 1024 * 1024 + 1 })
    )
    const sha = f.writeArchive(bytes)
    const result = f.run([f.archive, '--sha256', sha])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /pax extended header metadata is 1048577 bytes/)
    assert.match(result.stderr, /1048576-byte limit/)
    assert.equal(existsSync(f.configRoot), false)
  } finally {
    f.cleanup()
  }
})

test('raw member names are rejected even when normalization would collapse them', () => {
  const f = fixture()
  try {
    const collapsingName = `state/${'./'.repeat(510)}file`
    assert.ok(collapsingName.length > 1024)
    const bytes = backupBytesWithAppendedTarEntry(paxLongFileEntry(collapsingName, 'x'))
    const sha = f.writeArchive(bytes)
    const result = f.run([f.archive, '--sha256', sha])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /1024-character limit/)
    assert.equal(existsSync(f.configRoot), false)
  } finally {
    f.cleanup()
  }
})

test('normalized member path depth is rejected before parent expansion', () => {
  const f = fixture()
  try {
    const deepName = `state/${Array.from({ length: 66 }, () => 'a').join('/')}/file`
    const sha = f.writeArchive(backupBytes({ extraEntries: [{ name: deepName, content: 'x' }] }))
    const result = f.run([f.archive, '--sha256', sha])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /64-component limit/)
    assert.equal(existsSync(f.configRoot), false)
  } finally {
    f.cleanup()
  }
})

for (const [name, value] of [
  ['OPENFLARE_RESTORE_MAX_MEMBERS', '1000001'],
  ['OPENFLARE_RESTORE_MAX_MEMBER_BYTES', '1099511627777'],
  ['OPENFLARE_RESTORE_MAX_TOTAL_BYTES', '4398046511105'],
  ['OPENFLARE_RESTORE_MIN_FREE_BYTES', '9223372036854775808'],
]) {
  test(`${name} cannot be raised beyond the validator's hard ceiling`, () => {
    const f = fixture()
    try {
      const sha = f.writeArchive()
      const result = f.run([f.archive, '--sha256', sha], { [name]: value })
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /exceeds the supported maximum/)
      assert.equal(existsSync(f.configRoot), false)
    } finally {
      f.cleanup()
    }
  })
}

test('pax sparse member metadata is rejected before tarfile materializes its map', () => {
  const f = fixture()
  try {
    const bytes = backupBytesWithAppendedTarEntry(paxSparseFileEntry('state/sparse-file', 'x'))
    const sha = f.writeArchive(bytes)
    const result = f.run([f.archive, '--sha256', sha])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /sparse archive member .* is not restorable/)
    assert.equal(existsSync(f.configRoot), false)
  } finally {
    f.cleanup()
  }
})

test('an outer validator timeout is a validation failure before extraction', () => {
  const f = fixture()
  try {
    const timeoutDouble = join(f.dir, 'bin', 'timeout')
    writeFileSync(
      timeoutDouble,
      '#!/usr/bin/env bash\nif [ "${1:-}" = --version ]; then echo \'timeout (GNU coreutils) 9.5\'; exit 0; fi\nexit 124\n'
    )
    chmodSync(timeoutDouble, 0o755)
    const sha = f.writeArchive()
    const result = f.run([f.archive, '--sha256', sha])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /validation exceeded the 1800-second time limit/)
    assert.match(result.stderr, /OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS/)
    assert.equal(existsSync(f.configRoot), false)
  } finally {
    f.cleanup()
  }
})

test('the validation time limit is configurable and threads into the outer backstop', () => {
  const f = fixture()
  try {
    const timeoutDouble = join(f.dir, 'bin', 'timeout')
    const argsLog = join(f.dir, 'timeout-args')
    writeFileSync(
      timeoutDouble,
      `#!/usr/bin/env bash\nif [ "\${1:-}" = --version ]; then echo 'timeout (GNU coreutils) 9.5'; exit 0; fi\nprintf '%s\\n' "$*" > ${JSON.stringify(argsLog)}\nexit 124\n`
    )
    chmodSync(timeoutDouble, 0o755)
    const sha = f.writeArchive()
    const result = f.run([f.archive, '--sha256', sha], {
      OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS: '7200',
    })
    assert.notEqual(result.status, 0)
    assert.match(readFileSync(argsLog, 'utf8'), /^-k 5 7210 python3 /)
    assert.match(result.stderr, /validation exceeded the 7200-second time limit/)
    assert.equal(existsSync(f.configRoot), false)
  } finally {
    f.cleanup()
  }
})

test('a raised validation time limit still lets a valid archive restore', () => {
  const f = fixture()
  try {
    const sha = f.writeArchive()
    const result = f.run([f.archive, '--sha256', sha], {
      OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS: '3600',
    })
    assert.doesNotMatch(result.stderr, /time limit|VALIDATION_TIMEOUT/)
  } finally {
    f.cleanup()
  }
})

for (const value of ['0', '-1', 'abc', '86401', '1e3']) {
  test(`OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS=${value} fails closed`, () => {
    const f = fixture()
    try {
      const sha = f.writeArchive()
      const result = f.run([f.archive, '--sha256', sha], {
        OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS: value,
      })
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /must be an integer from 1 to 86400 seconds/)
      assert.equal(existsSync(f.configRoot), false)
    } finally {
      f.cleanup()
    }
  })
}

test('the validator carries fixed wall-clock, memory, and member shape bounds', () => {
  const source = readFileSync(join(root, 'scripts/install/lib/restorearchive.sh'), 'utf8')
  assert.match(source, /OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS:-1800/)
  assert.match(source, /validation_timeout > 86400/)
  assert.match(source, /VALIDATION_MEMORY_LIMIT_BYTES = 1024 \* 1024 \* 1024/)
  assert.match(source, /resource\.RLIMIT_AS/)
  assert.match(source, /python_cmd=\(timeout -k 5 "\$\(\(validation_timeout \+ 10\)\)" python3\)/)
  assert.match(source, /setitimer\(signal\.ITIMER_REAL/)
  assert.match(source, /MAX_MEMBER_NAME_LENGTH = 1024/)
  assert.match(source, /MAX_MEMBER_PATH_DEPTH = 64/)
  assert.match(source, /MAX_EXTENDED_HEADER_BYTES = 1024 \* 1024/)
  assert.match(source, /def _proc_sparse\(/)
  assert.match(source, /def _proc_gnusparse_10\(/)
})

function checksumPairFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-restore-checksum-'))
  const archive = join(dir, 'backup.tar.gz')
  const writePair = (bytes) => {
    writeFileSync(archive, bytes)
    writeFileSync(
      `${archive}.sha256`,
      `${createHash('sha256').update(bytes).digest('hex')}  backup.tar.gz\n`
    )
  }
  return {
    dir,
    archive,
    writePair,
    sha256: (bytes) => createHash('sha256').update(bytes).digest('hex'),
    run: (args) => spawnSync('bash', [script, archive, ...args], { encoding: 'utf8' }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test('verify-only refuses an archive-adjacent sidecar without explicit trust', () => {
  const f = checksumPairFixture()
  try {
    f.writePair('substituted backup bytes\n')
    const result = f.run(['--verify-only'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /refusing to trust the adjacent checksum sidecar/)
    assert.doesNotMatch(result.stderr, /archive sha256 verified/)
  } finally {
    f.cleanup()
  }
})

test('verify-only can use an explicitly trusted sidecar as a labelled corruption check', () => {
  const f = checksumPairFixture()
  try {
    f.writePair('backup bytes\n')
    const result = f.run(['--verify-only', '--trust-adjacent-sidecar'])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /matches the adjacent sidecar only/)
    assert.match(result.stderr, /CORRUPTION-ONLY CHECK/)
    assert.match(result.stderr, /never authorizes extraction or restoration/)
  } finally {
    f.cleanup()
  }
})

test('the independent digest catches substitution even when archive and sidecar agree', () => {
  const f = checksumPairFixture()
  try {
    const originalSha = f.sha256('original backup bytes\n')
    f.writePair('substituted backup bytes\n')
    const result = f.run(['--verify-only', '--sha256', originalSha])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /checksum MISMATCH/)
    assert.match(result.stderr, new RegExp(originalSha))
  } finally {
    f.cleanup()
  }
})

test('verify-only accepts the independently supplied digest in either hex case', () => {
  const f = checksumPairFixture()
  try {
    f.writePair('backup bytes\n')
    const sha = f.sha256('backup bytes\n')
    const result = f.run(['--verify-only', '--sha256', sha.toUpperCase()])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, new RegExp(`archive sha256 verified \\(${sha}, from --sha256`))
    assert.match(result.stderr, /independently supplied digest/)
  } finally {
    f.cleanup()
  }
})

test('--skip-verify neither overrides a sidecar nor authorizes trusting it', () => {
  const f = checksumPairFixture()
  try {
    f.writePair('backup bytes\n')
    writeFileSync(`${f.archive}.sha256`, `${'0'.repeat(64)}  backup.tar.gz\n`)
    const mismatch = f.run(['--verify-only', '--skip-verify', '--trust-adjacent-sidecar'])
    assert.notEqual(mismatch.status, 0)
    assert.match(mismatch.stderr, /checksum MISMATCH/)
    const refused = f.run(['--verify-only', '--skip-verify'])
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /refusing to trust the adjacent checksum sidecar/)
  } finally {
    f.cleanup()
  }
})

test('--skip-verify remains bounded to verify-only inspection when no digest exists', () => {
  const f = checksumPairFixture()
  try {
    f.writePair('backup bytes\n')
    rmSync(`${f.archive}.sha256`)
    const verify = f.run(['--verify-only', '--skip-verify'])
    assert.equal(verify.status, 0, verify.stderr)
    assert.match(verify.stderr, /NO CHECKSUM VERIFICATION/)
  } finally {
    f.cleanup()
  }
})

test('explicit sidecar trust still cannot authorize a root restore', () => {
  const f = fixture()
  try {
    const sha = f.writeArchive()
    writeFileSync(`${f.archive}.sha256`, `${sha}  backup.tar.gz\n`)
    const result = f.run([f.archive, '--trust-adjacent-sidecar'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /root restore requires --sha256 HEX/)
    assert.equal(existsSync(f.configRoot), false)
    assert.equal(existsSync(f.dockerLog), false)
  } finally {
    f.cleanup()
  }
})
