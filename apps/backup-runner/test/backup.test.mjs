// backup-runner unit tests cover the local pieces: artifact naming, retention
// sweep semantics, env config validation, and the tar|age encryption pipe
// (driven through a fake age binary so the suite runs without age installed).
// The pg_dump execution path, queue polling, and dynamic destination uploads
// are not covered here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, mkdir, readdir, rm, readFile, chmod, stat } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  ARTIFACT_FILE,
  ARTIFACT_JOB_ID,
  CHILD_STDERR_TAIL_BYTES,
  JOB_KINDS,
  appendStderrTail,
  artifactName,
  archiveSources,
  backupSources,
  checkAgeRecipients,
  checksumSidecarContent,
  checksumSidecarName,
  executeBackup,
  isExecutableJob,
  packEncrypted,
  packPlaintext,
  publishArtifact,
  shareArtifactWithReader,
  sweepRetention,
  sweepStale,
  tarSourceArgs,
} from '../lib/backup.mjs'
import {
  backupEncryptionRefusal,
  effectiveSettings,
  loadConfig,
  parseAgeRecipients,
  scheduleDue,
} from '../lib/config.mjs'
import { deleteFromS3, scrubUrlCredentials, uploadToS3 } from '../lib/s3.mjs'
import { createPinnedRequest } from '../lib/pinnedRequest.mjs'
import { createServer } from 'node:http'

const AGE_A = 'age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p'
const AGE_B = 'age1lggyhqrw2nlhcxprm67z43rta597azn8gknawjehu9d9dl0jq3yqqvfafg'
const SSH_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
// Local servers listen on 127.0.0.1, which the production guard refuses by
// design. Request-path tests opt into an explicitly permissive policy.
const loopbackS3Request = createPinnedRequest({
  isAllowed: () => true,
  isHostnameBlocked: () => false,
})

test('backup sources stream into the archive with restore-compatible names', async (t) => {
  const version = execFileSync('tar', ['--version'], { encoding: 'utf8' })
  if (!/GNU tar/.test(version)) {
    t.skip('GNU tar is required for --transform')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'backup-stream-'))
  try {
    for (const [base, name, file] of [
      ['bundles-src', 'bundles', 'a/1'],
      ['assets-src', 'assets', 'b/2'],
      ['state-src', 'state', '.env'],
    ]) {
      await mkdir(join(dir, base, join(...file.split('/').slice(0, -1))), { recursive: true })
      await writeFile(join(dir, base, file), name)
    }
    const sources = [
      { parent: dir, base: 'bundles-src', name: 'bundles' },
      { parent: dir, base: 'assets-src', name: 'assets' },
      { parent: dir, base: 'state-src', name: 'state' },
    ]
    const archive = join(dir, 'out.tar.gz')
    execFileSync('tar', tarSourceArgs(sources, archive), { stdio: 'pipe' })
    const list = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' })
    assert.match(list, /^bundles\/a\/1$/m)
    assert.match(list, /^assets\/b\/2$/m)
    assert.match(list, /^state\/\.env$/m)
    assert.doesNotMatch(list, /bundles-src|assets-src|state-src/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('archive carries the pg dump and manifest beside the data trees', async (t) => {
  const version = execFileSync('tar', ['--version'], { encoding: 'utf8' })
  if (!/GNU tar/.test(version)) {
    t.skip('GNU tar is required for --transform')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'backup-archive-'))
  try {
    const work = join(dir, 'work')
    await mkdir(work)
    await writeFile(join(work, 'plane.pgdump'), 'dump')
    await writeFile(join(work, 'manifest.json'), '{}')
    // A state dir whose name prefixes plane.pgdump must not rename it.
    await mkdir(join(dir, 'plane'))
    await writeFile(join(dir, 'plane', '.env'), 'state')
    const sources = archiveSources(work, { stateDir: join(dir, 'plane') }).filter(
      (source) => source.name !== 'bundles' && source.name !== 'assets'
    )
    const archive = join(dir, 'out.tar.gz')
    execFileSync('tar', tarSourceArgs(sources, archive), { stdio: 'pipe' })
    const list = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' })
    assert.match(list, /^plane\.pgdump$/m)
    assert.match(list, /^manifest\.json$/m)
    assert.match(list, /^state\/\.env$/m)
    assert.doesNotMatch(list, /^state\.pgdump$/m)
    assert.doesNotMatch(list, /^plane\//m)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('backupSources keeps the archive names stable and maps the state dir', () => {
  const sources = backupSources({ stateDir: '/var/lib/openflare' })
  assert.deepEqual(
    sources.map((source) => source.name),
    ['bundles', 'assets', 'state']
  )
  assert.equal(sources[2].parent, '/var/lib')
  assert.equal(sources[2].base, 'openflare')
})

test('artifact names are sortable, flat, and carry kind+job id', () => {
  const name = artifactName(
    'manual',
    'ab12cd34ef56ab78cd90ef1234',
    new Date('2026-01-02T03:04:05.006Z')
  )
  assert.match(
    name,
    /^openflare-backup-2026-01-02T03-04-05-006Z-manual-ab12cd34ef56ab78cd90ef1234\.tar\.gz$/
  )
  assert.ok(!name.includes('/'), 'flat in the backup dir')
  // the retention->row linkage regex the server uses must match
  assert.match(name, /-(?:manual|scheduled|pre-upgrade)-([0-9a-f]{26})\.tar\.gz$/)
})

test('a claimed job is executable only in the plane contract shape', () => {
  const id = 'ab12cd34ef56ab78cd90ef1234'
  for (const kind of JOB_KINDS) assert.equal(isExecutableJob({ id, kind }), true)
  for (const jobId of [
    undefined,
    null,
    '',
    'job1',
    id.toUpperCase(),
    id.slice(1),
    `${id}0`,
    '../../etc/passwd',
  ]) {
    assert.equal(isExecutableJob({ id: jobId, kind: 'manual' }), false)
  }
  for (const kind of [undefined, null, '', 'MANUAL', 'restore', 'manual/../../x']) {
    assert.equal(isExecutableJob({ id, kind }), false)
  }
})

test('executeBackup refuses a hostile id or kind before touching the filesystem', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'br-job-shape-'))
  try {
    const backupDir = join(dir, 'backups')
    await mkdir(backupDir)
    const config = {
      backupDir,
      stateDir: join(dir, 'state'),
      pg: { host: 'db', port: 5432, user: 'u', database: 'd', password: 'p' },
      ageRecipients: [],
      ageBin: 'age',
    }

    for (const jobId of [
      '../../escape',
      '../escape',
      'job1',
      'a'.repeat(25),
      'a'.repeat(27),
      'A'.repeat(26),
      '',
      null,
      undefined,
    ]) {
      await assert.rejects(
        executeBackup({ config, kind: 'manual', jobId }),
        /refusing backup job: id/
      )
    }
    for (const kind of ['manual/../../escape', 'unknown', '', 'MANUAL', null, undefined]) {
      await assert.rejects(
        executeBackup({ config, kind, jobId: 'a'.repeat(26) }),
        /refusing backup job: kind/
      )
    }

    // Nothing was removed, created or overwritten outside the backup dir, and
    // the refused jobs left no staging debris inside it.
    assert.deepEqual(await readdir(dir), ['backups'])
    assert.deepEqual(await readdir(backupDir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('executeBackup stages in a locally named work dir, never one derived from the id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'br-job-work-'))
  const prevPath = process.env.PATH
  const prevRecord = process.env.BR_RECORD
  try {
    const backupDir = join(dir, 'backups')
    const bin = join(dir, 'bin')
    const record = join(dir, 'pgdump-file')
    await mkdir(backupDir)
    await mkdir(bin)
    // A stand-in for pg_dump that records the dump path it was given and then
    // fails, so the run stops before tar without needing postgres.
    await writeFile(
      join(bin, 'pg_dump'),
      `#!/bin/sh
for a in "$@"; do
  case "$a" in
    --file=*) printf '%s' "\${a#--file=}" > "$BR_RECORD" ;;
  esac
done
exit 1
`
    )
    await chmod(join(bin, 'pg_dump'), 0o755)
    process.env.PATH = `${bin}:${prevPath}`
    process.env.BR_RECORD = record
    const jobId = 'ab12cd34ef56ab78cd90ef1234'
    const config = {
      backupDir,
      stateDir: join(dir, 'state'),
      pg: { host: 'db', port: 5432, user: 'u', database: 'd', password: 'p' },
      ageRecipients: [],
      allowPlaintext: true,
      ageBin: 'age',
    }

    await assert.rejects(
      executeBackup({ config, kind: 'manual', jobId, logger: { log() {} } }),
      /Command failed: pg_dump/
    )

    const staged = await readFile(record, 'utf8')
    const work = dirname(staged)
    assert.equal(dirname(work), backupDir)
    assert.equal(basename(staged), 'plane.pgdump')
    assert.match(
      basename(work),
      /^\.work-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    )
    assert.equal(work.includes(jobId), false, 'the peer id must not select the work dir')
    // The failed run removed its staging dir.
    assert.deepEqual(await readdir(backupDir), [])
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    if (prevRecord === undefined) delete process.env.BR_RECORD
    else process.env.BR_RECORD = prevRecord
    await rm(dir, { recursive: true, force: true })
  }
})

test('executeBackup publishes the artifact and checksum sidecar it acknowledges', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'br-job-publish-'))
  const prevPath = process.env.PATH
  try {
    const backupDir = join(dir, 'backups')
    const bin = join(dir, 'bin')
    await mkdir(backupDir)
    await mkdir(bin)
    // A successful pg_dump stand-in: write the dump exactly where the runner
    // asked, then let the real tar pack the staged tree.
    await writeFile(
      join(bin, 'pg_dump'),
      `#!/bin/sh
out=''
for a in "$@"; do
  case "$a" in
    --file=*) out=\${a#--file=} ;;
  esac
done
[ -n "$out" ] || exit 2
printf 'dump' > "$out"
`
    )
    await chmod(join(bin, 'pg_dump'), 0o755)
    process.env.PATH = `${bin}:${prevPath}`

    const artifact = await executeBackup({
      config: {
        backupDir,
        stateDir: join(dir, 'state'),
        pg: { host: 'db', port: 5432, user: 'u', database: 'd', password: 'p' },
        ageRecipients: [],
        allowPlaintext: true,
        ageBin: 'age',
      },
      kind: 'manual',
      jobId: 'ab12cd34ef56ab78cd90ef1234',
      logger: { log() {} },
    })

    const artifactPath = join(backupDir, artifact.file)
    const sidecarPath = join(backupDir, checksumSidecarName(artifact.file))
    assert.deepEqual(
      (await readdir(backupDir)).sort(),
      [artifact.file, basename(sidecarPath)].sort()
    )
    assert.equal((await stat(artifactPath)).size, artifact.bytes)
    const artifactBytes = await readFile(artifactPath)
    assert.equal(createHash('sha256').update(artifactBytes).digest('hex'), artifact.sha256)
    assert.equal(
      await readFile(sidecarPath, 'utf8'),
      checksumSidecarContent(artifact.file, artifact.sha256)
    )
    assert.equal((await stat(artifactPath)).mode & 0o777, 0o600)
    const listing = execFileSync('tar', ['-tzf', artifactPath], { encoding: 'utf8' })
    assert.match(listing, /^plane\.pgdump$/m)
    assert.match(listing, /^manifest\.json$/m)
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    await rm(dir, { recursive: true, force: true })
  }
})

test('retention keeps the newest N artifacts and sweeps work debris', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'retention-'))
  try {
    // oldest first; filenames sort by content but mtime is the ordering truth
    for (let i = 0; i < 5; i++) {
      const name = `openflare-backup-2026-01-0${i + 1}T00-00-00-000Z-manual-${'a'.repeat(26)}.tar.gz`
      const path = join(dir, name)
      await writeFile(path, `artifact-${i}`)
      // strict ordering: each file one second older than the next
      const when = new Date(Date.UTC(2026, 0, i + 1))
      const { utimes } = await import('node:fs/promises')
      await utimes(path, when, when)
    }
    await writeFile(join(dir, 'openflare-backup-incomplete.tmp'), 'debris')
    await mkdir(join(dir, '.work-interrupted'))
    const pruned = await sweepRetention({ backupDir: dir, retentionCount: 2, logger: { log() {} } })
    assert.equal(pruned.length, 3)
    const remaining = (await readdir(dir)).filter((n) => n.endsWith('.tar.gz'))
    assert.equal(remaining.length, 2)
    assert.ok(
      remaining.some((n) => n.includes('01-05')),
      'newest kept'
    )
    assert.ok(
      remaining.some((n) => n.includes('01-04')),
      'second-newest kept'
    )
    assert.ok(
      !(await readdir(dir)).some((n) => n.endsWith('.tmp') || n.startsWith('.work-')),
      'debris swept'
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('config fails loudly on missing credentials and keeps upload destinations out of env', () => {
  const base = {
    BACKUP_TOKEN: 'x'.repeat(32),
    PGPASSWORD: 'pw',
  }
  assert.doesNotThrow(() => loadConfig({ ...base }))
  assert.throws(() => loadConfig({}), /BACKUP_TOKEN/)
  assert.throws(() => loadConfig({ BACKUP_TOKEN: 'x'.repeat(32) }), /PGPASSWORD/)

  // Upload destinations are plane database rows fetched at execution time;
  // legacy static S3 env must neither be required nor become service config.
  const withLegacyS3Env = loadConfig({
    ...base,
    S3_ENDPOINT: 'https://s3.example.com',
    S3_BUCKET: 'backups',
    S3_ACCESS_KEY: 'ak',
    S3_SECRET_KEY: 'sk',
  })
  assert.equal('s3' in withLegacyS3Env, false)
})

test('config integer ranges reject garbage', () => {
  const base = { BACKUP_TOKEN: 'x'.repeat(32), PGPASSWORD: 'pw' }
  assert.throws(() => loadConfig({ ...base, BACKUP_RETENTION_COUNT: 'abc' }), /integer/)
  assert.throws(() => loadConfig({ ...base, BACKUP_RETENTION_COUNT: '0' }), /between/)
  assert.equal(loadConfig({ ...base }).retentionCount, 14)
  assert.equal(loadConfig({ ...base }).scheduleHours, 24)
})

test('encrypted artifact names end in .age and still link back to their job row', () => {
  const id = 'ab12cd34ef56ab78cd90ef1234'
  const name = artifactName('scheduled', id, new Date('2026-01-02T03:04:05.006Z'), {
    encrypted: true,
  })
  assert.ok(name.endsWith('.tar.gz.age'))
  assert.match(name, ARTIFACT_FILE)
  assert.equal(ARTIFACT_JOB_ID.exec(name)?.[1], id)
  assert.equal(ARTIFACT_JOB_ID.exec(artifactName('manual', id))?.[1], id)
  assert.doesNotMatch(`${name}.tmp`, ARTIFACT_FILE)
})

test('retention counts plaintext and age artifacts as one series', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'retention-age-'))
  try {
    const { utimes } = await import('node:fs/promises')
    const names = [0, 1, 2, 3].map(
      (i) =>
        `openflare-backup-2026-01-0${i + 1}T00-00-00-000Z-manual-${String(i).repeat(26)}.tar.gz${i >= 2 ? '.age' : ''}`
    )
    for (const [i, name] of names.entries()) {
      await writeFile(join(dir, name), 'x')
      const when = new Date(Date.UTC(2026, 0, i + 1))
      await utimes(join(dir, name), when, when)
    }
    const pruned = await sweepRetention({ backupDir: dir, retentionCount: 2 })
    assert.deepEqual([...pruned].sort(), names.slice(0, 2).sort())
    assert.deepEqual((await readdir(dir)).sort(), names.slice(2).sort())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('age recipients parse, normalize, dedupe and reject identities or garbage', () => {
  assert.deepEqual(parseAgeRecipients(undefined), [])
  assert.deepEqual(parseAgeRecipients('  '), [])
  assert.deepEqual(
    parseAgeRecipients(`# offline laptop\n${AGE_A}\n\n${SSH_KEY} ops@laptop, ${AGE_B},${AGE_A}`),
    [AGE_A, SSH_KEY, AGE_B]
  )
  assert.throws(
    () => parseAgeRecipients('AGE-SECRET-KEY-1QQQQSECRETBODY'),
    (e) => /identity/.test(e.message) && !e.message.includes('QQQQ')
  )
  assert.throws(() => parseAgeRecipients('age1short'), /not an age recipient/)
  assert.throws(() => parseAgeRecipients('ssh-dss AAAA'), /not an age recipient/)

  const base = { BACKUP_TOKEN: 'x'.repeat(32), PGPASSWORD: 'pw' }
  assert.deepEqual(loadConfig(base).ageRecipients, [])
  assert.equal(loadConfig(base).ageBin, 'age')
  assert.deepEqual(loadConfig({ ...base, BACKUP_AGE_RECIPIENTS: AGE_A }).ageRecipients, [AGE_A])
  assert.throws(
    () => loadConfig({ ...base, BACKUP_AGE_RECIPIENTS: 'nope' }),
    /BACKUP_AGE_RECIPIENTS/
  )
})

test('config requires an encryption policy: recipients or explicit plaintext opt-in', () => {
  const base = { BACKUP_TOKEN: 'x'.repeat(32), PGPASSWORD: 'pw' }
  const unconfigured = loadConfig(base)
  assert.equal(unconfigured.allowPlaintext, false)
  assert.match(backupEncryptionRefusal(unconfigured), /BACKUP_ALLOW_PLAINTEXT/)

  // A recipient is enough, whether native age or SSH.
  assert.equal(backupEncryptionRefusal(loadConfig({ ...base, BACKUP_AGE_RECIPIENTS: AGE_A })), null)
  assert.equal(
    backupEncryptionRefusal(loadConfig({ ...base, BACKUP_AGE_RECIPIENTS: SSH_KEY })),
    null
  )

  // The plaintext opt-out is accepted only as the literal 1.
  const optedOut = loadConfig({ ...base, BACKUP_ALLOW_PLAINTEXT: '1' })
  assert.equal(optedOut.allowPlaintext, true)
  assert.equal(backupEncryptionRefusal(optedOut), null)
  assert.equal(loadConfig({ ...base, BACKUP_ALLOW_PLAINTEXT: '0' }).allowPlaintext, false)
  assert.throws(
    () => loadConfig({ ...base, BACKUP_ALLOW_PLAINTEXT: 'true' }),
    /BACKUP_ALLOW_PLAINTEXT must be 1 or 0/
  )
})

test('executeBackup refuses before staging when no recipient and no opt-in is configured', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'backup-refuse-'))
  const logged = []
  try {
    await assert.rejects(
      executeBackup({
        config: {
          backupDir: dir,
          stateDir: join(dir, 'state'),
          ageRecipients: [],
          allowPlaintext: false,
        },
        kind: 'manual',
        jobId: 'a'.repeat(26),
        logger: { log: (line) => logged.push(line) },
      }),
      /refusing to write a plaintext backup.*PLANE_SECRETS_KEY/
    )
    // The refusal happens before the work dir, pg_dump or an artifact exists.
    assert.deepEqual(await readdir(dir), [])
    assert.deepEqual(logged, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// A stand-in for age: records its argv, writes a header plus stdin to
// --output, and exits with FAKE_AGE_EXIT. Enough to prove the pipe wiring,
// argument shape, and failure propagation without the real binary.
async function fakeAge(dir) {
  const bin = join(dir, 'fake-age')
  await writeFile(
    bin,
    `#!/bin/sh
out=''
prev=''
for a in "$@"; do
  [ "$prev" = --output ] && out=$a
  prev=$a
done
printf '%s\\n' "$@" > "$(dirname "$0")/argv"
if [ -n "$FAKE_AGE_EXIT" ] && [ "$FAKE_AGE_EXIT" != 0 ]; then
  cat >/dev/null
  echo 'fake age: boom' >&2
  exit "$FAKE_AGE_EXIT"
fi
{ printf 'age-encryption.org/v1\\n'; cat; } > "$out"
`
  )
  await chmod(bin, 0o755)
  return bin
}

test('packing creates the artifact mode 0600 even under a permissive umask', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pack-private-'))
  try {
    // The plaintext tar path: same-name sources need no --transform, so any
    // tar implementation exercises the real production invocation.
    const src = join(dir, 'state')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, '.env'), 'PLANE_SECRETS_KEY=topsecret\n')
    const plain = join(dir, 'plain.tar.gz')
    await packPlaintext({ sources: [{ parent: dir, base: 'state', name: 'state' }], output: plain })
    assert.equal((await stat(plain)).mode & 0o777, 0o600)
    const listing = execFileSync('tar', ['-tzf', plain], { encoding: 'utf8' })
    assert.match(listing, /state\/\.env/)

    // The age-sealed path: the fake age creates the output itself, exactly
    // like the real binary — under the default umask that file would be
    // world-readable for its whole write window without the wrapper.
    const ageBin = await fakeAge(dir)
    const sealedOut = join(dir, 'sealed.tar.gz.age')
    await packEncrypted({ dir: src, output: sealedOut, recipients: [AGE_A], ageBin })
    assert.equal((await stat(sealedOut)).mode & 0o777, 0o600)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a finished artifact is shared with the reader group only, never with others', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pack-share-'))
  try {
    const src = join(dir, 'state')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, '.env'), 'PLANE_SECRETS_KEY=topsecret\n')
    const out = join(dir, 'plain.tar.gz')
    await packPlaintext({ sources: [{ parent: dir, base: 'state', name: 'state' }], output: out })

    // No reader group configured: the artifact stays private to the runner.
    await shareArtifactWithReader(out, null)
    assert.equal((await stat(out)).mode & 0o777, 0o600)

    // The plane's group gains read and nothing else; other users stay out.
    const gid = process.getgid()
    await shareArtifactWithReader(out, gid)
    const shared = await stat(out)
    assert.equal(shared.mode & 0o777, 0o640)
    assert.equal(shared.gid, gid)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('BACKUP_ARTIFACT_GID is optional and validated', () => {
  const base = { BACKUP_TOKEN: 'x'.repeat(32), PGPASSWORD: 'pw' }
  assert.equal(loadConfig(base).artifactGid, null)
  assert.equal(loadConfig({ ...base, BACKUP_ARTIFACT_GID: '' }).artifactGid, null)
  assert.equal(loadConfig({ ...base, BACKUP_ARTIFACT_GID: '1000' }).artifactGid, 1000)
  assert.throws(() => loadConfig({ ...base, BACKUP_ARTIFACT_GID: '-1' }), /BACKUP_ARTIFACT_GID/)
  assert.throws(() => loadConfig({ ...base, BACKUP_ARTIFACT_GID: 'node' }), /BACKUP_ARTIFACT_GID/)
})

test('child stderr collection keeps only a bounded tail', () => {
  let tail = ''
  tail = appendStderrTail(tail, Buffer.from(`head${'x'.repeat(CHILD_STDERR_TAIL_BYTES)}`))
  tail = appendStderrTail(tail, Buffer.from('tail-end'))
  assert.equal(tail.length, CHILD_STDERR_TAIL_BYTES)
  assert.ok(tail.endsWith('tail-end'))
  assert.equal(tail.includes('head'), false)
  assert.equal(appendStderrTail('abc', 'defghij', 5), 'fghij')
  const multibyte = appendStderrTail('', '界'.repeat(CHILD_STDERR_TAIL_BYTES))
  assert.ok(Buffer.byteLength(multibyte, 'utf8') <= CHILD_STDERR_TAIL_BYTES)
  const invalidUtf8 = appendStderrTail('', Buffer.alloc(CHILD_STDERR_TAIL_BYTES, 0xff))
  assert.ok(Buffer.byteLength(invalidUtf8, 'utf8') <= CHILD_STDERR_TAIL_BYTES)
})

test('backup child stderr handlers retain recent diagnostics instead of the whole stream', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pack-stderr-tail-'))
  const prevPath = process.env.PATH
  try {
    const bin = join(dir, 'bin')
    await mkdir(bin)
    const noisyScript = `#!/usr/bin/env node
for (let i = 0; i < 100; i += 1) {
  const prefix = 'chunk-' + String(i).padStart(4, '0') + ':'
  process.stderr.write(prefix + 'x'.repeat(128 - prefix.length - 1) + '\\n')
}
process.exitCode = 1
`
    process.env.PATH = `${bin}:${prevPath}`

    const assertBoundedReport = (error, prefix) => {
      assert.ok(error.message.includes(prefix))
      // Every diagnostic line is 128 bytes, so more than 8 KiB of output
      // pushes the first lines out of the retained tail. With the old
      // unbounded accumulation the 500-byte report still began at chunk 0.
      assert.match(error.message, /chunk-00(?:3[6-9]|4[0-9])/)
      assert.doesNotMatch(error.message, /chunk-0000/)
      return true
    }

    for (const noisyChild of ['tar', 'age']) {
      await writeFile(
        join(bin, 'tar'),
        noisyChild === 'tar' ? noisyScript : '#!/usr/bin/env node\n'
      )
      await chmod(join(bin, 'tar'), 0o755)
      const ageBin = join(dir, `fake-age-${noisyChild}`)
      await writeFile(ageBin, noisyChild === 'age' ? noisyScript : '#!/usr/bin/env node\n')
      await chmod(ageBin, 0o755)
      await assert.rejects(
        packEncrypted({
          dir,
          output: join(dir, `out-${noisyChild}.age`),
          recipients: [AGE_A],
          ageBin,
        }),
        (error) => assertBoundedReport(error, `${noisyChild} exited 1`)
      )
    }

    const checkAgeBin = join(dir, 'fake-age-check')
    await writeFile(checkAgeBin, noisyScript)
    await chmod(checkAgeBin, 0o755)
    await assert.rejects(
      checkAgeRecipients({ recipients: [AGE_A], ageBin: checkAgeBin }),
      (error) => assertBoundedReport(error, 'age rejected the recipients')
    )
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    await rm(dir, { recursive: true, force: true })
  }
})

test('backup child process timeouts are configurable and validated', () => {
  const base = { BACKUP_TOKEN: 'x'.repeat(32), PGPASSWORD: 'pw' }
  assert.equal(loadConfig(base).pgDumpTimeoutMs, 60 * 60_000)
  assert.equal(loadConfig(base).archiveTimeoutMs, 6 * 60 * 60_000)
  assert.equal(loadConfig({ ...base, BACKUP_PG_DUMP_TIMEOUT_MS: '5000' }).pgDumpTimeoutMs, 5000)
  assert.equal(loadConfig({ ...base, BACKUP_ARCHIVE_TIMEOUT_MS: '7000' }).archiveTimeoutMs, 7000)
  assert.throws(
    () => loadConfig({ ...base, BACKUP_PG_DUMP_TIMEOUT_MS: '0' }),
    /BACKUP_PG_DUMP_TIMEOUT_MS/
  )
  assert.throws(
    () => loadConfig({ ...base, BACKUP_ARCHIVE_TIMEOUT_MS: 'abc' }),
    /BACKUP_ARCHIVE_TIMEOUT_MS/
  )
})

test('a wedged pg_dump child is killed at its configured deadline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'br-pg-timeout-'))
  const prevPath = process.env.PATH
  try {
    const backupDir = join(dir, 'backups')
    const bin = join(dir, 'bin')
    await mkdir(backupDir)
    await mkdir(bin)
    await writeFile(join(bin, 'pg_dump'), '#!/bin/sh\nsleep 30\n')
    await chmod(join(bin, 'pg_dump'), 0o755)
    process.env.PATH = `${bin}:${prevPath}`
    const started = Date.now()
    await assert.rejects(
      executeBackup({
        config: {
          backupDir,
          stateDir: join(dir, 'state'),
          pg: { host: 'db', port: 5432, user: 'u', database: 'd', password: 'p' },
          pgDumpTimeoutMs: 40,
          ageRecipients: [],
          allowPlaintext: true,
          ageBin: 'age',
        },
        kind: 'manual',
        jobId: 'ab12cd34ef56ab78cd90ef1234',
        logger: { log() {} },
      }),
      /Command failed: pg_dump/
    )
    assert.ok(Date.now() - started < 2000, 'pg_dump must not keep running past its deadline')
    assert.deepEqual(await readdir(backupDir), [])
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    await rm(dir, { recursive: true, force: true })
  }
})

test('packPlaintext kills a wedged tar child at its deadline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pack-plain-timeout-'))
  const prevPath = process.env.PATH
  try {
    const bin = join(dir, 'bin')
    await mkdir(bin)
    await writeFile(join(bin, 'tar'), '#!/bin/sh\nsleep 30\n')
    await chmod(join(bin, 'tar'), 0o755)
    process.env.PATH = `${bin}:${prevPath}`
    const started = Date.now()
    await assert.rejects(
      packPlaintext({
        sources: [{ parent: dir, base: 'missing', name: 'missing' }],
        output: join(dir, 'out.tar.gz'),
        timeoutMs: 40,
      }),
      /Command failed/
    )
    assert.ok(Date.now() - started < 2000, 'tar must not keep running past its deadline')
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    await rm(dir, { recursive: true, force: true })
  }
})

test('packEncrypted kills both pipeline children at its deadline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pack-age-timeout-'))
  const prevPath = process.env.PATH
  const prevTarPidFile = process.env.FAKE_TAR_PID_FILE
  const prevAgePidFile = process.env.FAKE_AGE_PID_FILE
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const readPid = async (path, label) => {
    const deadline = Date.now() + 1000
    for (;;) {
      const text = await readFile(path, 'utf8').catch(() => '')
      if (/^\d+$/.test(text.trim())) return Number(text.trim())
      if (Date.now() >= deadline) assert.fail(`${label} did not report its process id`)
      await delay(10)
    }
  }
  const assertProcessGone = async (pid, label) => {
    const deadline = Date.now() + 1000
    for (;;) {
      try {
        process.kill(pid, 0)
      } catch (error) {
        if (error?.code === 'ESRCH') return
        throw error
      }
      if (Date.now() >= deadline) assert.fail(`${label} survived the archive deadline`)
      await delay(10)
    }
  }
  try {
    const bin = join(dir, 'bin')
    await mkdir(bin)
    await writeFile(
      join(bin, 'tar'),
      '#!/bin/sh\nprintf "%s\\n" "$$" > "$FAKE_TAR_PID_FILE"\nexec sleep 5\n'
    )
    await writeFile(
      join(dir, 'fake-age'),
      '#!/bin/sh\nprintf "%s\\n" "$$" > "$FAKE_AGE_PID_FILE"\nexec sleep 5\n'
    )
    await chmod(join(bin, 'tar'), 0o755)
    await chmod(join(dir, 'fake-age'), 0o755)
    process.env.PATH = `${bin}:${prevPath}`
    process.env.FAKE_TAR_PID_FILE = join(dir, 'tar.pid')
    process.env.FAKE_AGE_PID_FILE = join(dir, 'age.pid')
    const started = Date.now()
    const packing = packEncrypted({
      dir,
      output: join(dir, 'out.age'),
      recipients: [AGE_A],
      ageBin: join(dir, 'fake-age'),
      timeoutMs: 1000,
    })
    delete process.env.FAKE_TAR_PID_FILE
    delete process.env.FAKE_AGE_PID_FILE
    await assert.rejects(packing, /backup archive timed out after 1000 ms/)
    assert.ok(
      Date.now() - started < 3000,
      'the pipeline must not wait for inherited pipes to close'
    )
    await assertProcessGone(await readPid(join(dir, 'tar.pid'), 'tar'), 'tar')
    await assertProcessGone(await readPid(join(dir, 'age.pid'), 'age'), 'age')
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    if (prevTarPidFile === undefined) delete process.env.FAKE_TAR_PID_FILE
    else process.env.FAKE_TAR_PID_FILE = prevTarPidFile
    if (prevAgePidFile === undefined) delete process.env.FAKE_AGE_PID_FILE
    else process.env.FAKE_AGE_PID_FILE = prevAgePidFile
    await rm(dir, { recursive: true, force: true })
  }
})

test('publishArtifact flushes file bodies before renames and the directory after them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'publish-fsync-'))
  try {
    const backupDir = join(dir, 'backups')
    await mkdir(backupDir)
    const file = `openflare-backup-2026-01-02T00-00-00-000Z-manual-${'a'.repeat(26)}.tar.gz`
    const tmpPath = join(backupDir, `${file}.tmp`)
    await writeFile(tmpPath, 'artifact')
    const sha256 = createHash('sha256').update('artifact').digest('hex')
    const calls = []
    const result = await publishArtifact({
      backupDir,
      file,
      tmpPath,
      sha256,
      syncFile: async (path) => calls.push(['file', basename(path)]),
      syncDirectory: async (path) => calls.push(['dir', basename(path)]),
    })
    assert.deepEqual(calls, [
      ['file', `${file}.tmp`],
      ['file', `${file}.sha256.tmp`],
      ['dir', 'backups'],
    ])
    assert.equal((await stat(result.path)).size, 'artifact'.length)
    assert.equal(await readFile(result.sidecarPath, 'utf8'), checksumSidecarContent(file, sha256))
    assert.deepEqual((await readdir(backupDir)).sort(), [file, `${file}.sha256`].sort())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('publishArtifact removes a partial visible pair when final publication fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'publish-fsync-fail-'))
  try {
    const backupDir = join(dir, 'backups')
    await mkdir(backupDir)
    const file = `openflare-backup-2026-01-02T00-00-00-000Z-manual-${'b'.repeat(26)}.tar.gz`
    const tmpPath = join(backupDir, `${file}.tmp`)
    await writeFile(tmpPath, 'artifact')
    await assert.rejects(
      publishArtifact({
        backupDir,
        file,
        tmpPath,
        sha256: createHash('sha256').update('artifact').digest('hex'),
        syncFile: async () => {},
        syncDirectory: async () => {
          throw new Error('directory flush failed')
        },
      }),
      /directory flush failed/
    )
    assert.deepEqual(await readdir(backupDir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('packEncrypted pipes tar straight into age with every recipient', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pack-age-'))
  try {
    const ageBin = await fakeAge(dir)
    const src = join(dir, 'work')
    await mkdir(join(src, 'state'), { recursive: true })
    await writeFile(join(src, 'state', '.env'), 'PLANE_SECRETS_KEY=topsecret\n')
    const output = join(dir, 'out.tar.gz.age')
    await packEncrypted({ dir: src, output, recipients: [AGE_A, SSH_KEY], ageBin })

    const argv = (await readFile(join(dir, 'argv'), 'utf8')).trim().split('\n')
    assert.deepEqual(argv, [
      '--encrypt',
      '--recipient',
      AGE_A,
      '--recipient',
      SSH_KEY,
      '--output',
      output,
    ])
    const sealed = await readFile(output)
    const header = Buffer.from('age-encryption.org/v1\n')
    assert.ok(sealed.subarray(0, header.length).equals(header))
    // what age received on stdin is the gzip'd tar of the work dir
    const inner = join(dir, 'inner.tar.gz')
    await writeFile(inner, sealed.subarray(header.length))
    const listing = execFileSync('tar', ['-tzf', inner], { encoding: 'utf8' })
    assert.match(listing, /state\/\.env/)
    assert.deepEqual(
      (await readdir(dir)).filter((n) => n.endsWith('.tar.gz')),
      ['inner.tar.gz']
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('age failures reject instead of leaving a plaintext fallback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pack-age-fail-'))
  const prev = process.env.FAKE_AGE_EXIT
  try {
    const ageBin = await fakeAge(dir)
    await mkdir(join(dir, 'work'))
    await writeFile(join(dir, 'work', 'f'), 'x')
    process.env.FAKE_AGE_EXIT = '3'
    await assert.rejects(
      packEncrypted({
        dir: join(dir, 'work'),
        output: join(dir, 'o.age'),
        recipients: [AGE_A],
        ageBin,
      }),
      /age/
    )
    await assert.rejects(checkAgeRecipients({ recipients: [AGE_A], ageBin }), /age/)
    await assert.rejects(
      checkAgeRecipients({ recipients: [AGE_A], ageBin: join(dir, 'missing-age') }),
      /ENOENT|age/
    )
    process.env.FAKE_AGE_EXIT = '0'
    await checkAgeRecipients({ recipients: [AGE_A], ageBin })
  } finally {
    if (prev === undefined) delete process.env.FAKE_AGE_EXIT
    else process.env.FAKE_AGE_EXIT = prev
    await rm(dir, { recursive: true, force: true })
  }
})

test('startup sweep drops plaintext staging dirs and tmp artifacts only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'br-stale-'))
  try {
    await mkdir(join(dir, '.work-01jabc'), { recursive: true })
    await writeFile(join(dir, '.work-01jabc', 'state.env'), 'PLANE_SECRETS_KEY=x')
    await writeFile(join(dir, 'openflare-backup-x-manual-a.tar.gz.tmp'), 'partial')
    await writeFile(join(dir, 'openflare-backup-x-manual-a.tar.gz.age'), 'keep')
    await sweepStale({ backupDir: dir })
    assert.deepEqual(await readdir(dir), ['openflare-backup-x-manual-a.tar.gz.age'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('checksum sidecar is sha256sum-compatible and follows its artifact through retention', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'br-sidecar-'))
  try {
    const { utimes } = await import('node:fs/promises')
    const names = []
    for (let i = 0; i < 3; i++) {
      const name = `openflare-backup-2026-01-0${i + 1}T00-00-00-000Z-manual-${'b'.repeat(26)}.tar.gz`
      const path = join(dir, name)
      await writeFile(path, `artifact-${i}`)
      const digest = createHash('sha256').update(`artifact-${i}`).digest('hex')
      assert.equal(checksumSidecarName(name), `${name}.sha256`)
      await writeFile(join(dir, checksumSidecarName(name)), checksumSidecarContent(name, digest))
      const when = new Date(Date.UTC(2026, 0, i + 1))
      await utimes(path, when, when)
      names.push(name)
    }
    // "<hex>  <name>\n" — the exact line `sha256sum -c` and restore verification read.
    const line = await readFile(join(dir, checksumSidecarName(names[2])), 'utf8')
    assert.match(line, /^[0-9a-f]{64} {2}openflare-backup-[^/\s]+\.tar\.gz\n$/)
    // A sidecar never counts as an artifact itself.
    assert.equal(ARTIFACT_FILE.test(checksumSidecarName(names[0])), false)

    const pruned = await sweepRetention({ backupDir: dir, retentionCount: 1, logger: { log() {} } })
    assert.deepEqual(pruned.sort(), [names[0], names[1]].sort())
    assert.deepEqual((await readdir(dir)).sort(), [names[2], checksumSidecarName(names[2])].sort())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stale sweep drops checksum sidecars whose artifact never landed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'br-orphan-'))
  try {
    const kept = 'openflare-backup-x-manual-a.tar.gz.age'
    await writeFile(join(dir, kept), 'keep')
    await writeFile(join(dir, `${kept}.sha256`), 'keep')
    await writeFile(join(dir, 'openflare-backup-y-manual-b.tar.gz.sha256'), 'orphan')
    await writeFile(join(dir, 'unrelated.sha256'), 'not ours')
    await sweepStale({ backupDir: dir })
    assert.deepEqual((await readdir(dir)).sort(), [kept, `${kept}.sha256`, 'unrelated.sha256'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('scrubUrlCredentials masks URL userinfo and leaves plain URLs alone', () => {
  const secret = `sk_SENTINEL_${process.pid}`
  assert.equal(
    scrubUrlCredentials(
      `Request cannot be constructed from a URL that includes credentials: https://AKID:${secret}@minio.example.com/b/k`
    ),
    'Request cannot be constructed from a URL that includes credentials: https://***@minio.example.com/b/k'
  )
  assert.equal(
    scrubUrlCredentials(`pg_dump: error: postgres://u:p@ss@${secret}@db:5432/x failed`),
    'pg_dump: error: postgres://***@db:5432/x failed'
  )
  assert.equal(
    scrubUrlCredentials('see https://AKID@host and http://x:y@h2/'),
    'see https://***@host and http://***@h2/'
  )
  assert.equal(
    scrubUrlCredentials('HTTP 403 at https://s3.example.com/b/k?x=1 by a@b.example'),
    'HTTP 403 at https://s3.example.com/b/k?x=1 by a@b.example'
  )
})

test('an s3 upload to a userinfo endpoint fails without echoing the secret', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'backup-s3-'))
  try {
    const file = join(dir, 'a.tar.gz')
    await writeFile(file, 'payload')
    const secret = `sk_SENTINEL_${Date.now()}`
    const error = await uploadToS3(
      {
        endpoint: `https://AKID:${secret}@127.0.0.1:9`,
        bucket: 'b',
        accessKey: 'AKID',
        secretKey: secret,
        region: 'auto',
        prefix: 'p',
      },
      file,
      'a.tar.gz'
    ).then(
      () => assert.fail('upload must fail'),
      (e) => e
    )
    assert.ok(error instanceof Error)
    assert.doesNotMatch(error.message, new RegExp(secret))
    assert.doesNotMatch(scrubUrlCredentials(error.message), /AKID:/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('retention by age prunes old artifacts but always keeps the newest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'retention-days-'))
  const { utimes } = await import('node:fs/promises')
  const now = Date.UTC(2026, 5, 30)
  try {
    const names = []
    for (const ageDays of [40, 20, 5, 1]) {
      const name = `openflare-backup-age${ageDays}-manual-${'b'.repeat(26)}.tar.gz`
      const when = new Date(now - ageDays * 86_400_000)
      await writeFile(join(dir, name), 'x')
      await utimes(join(dir, name), when, when)
      names.push(name)
    }
    // count 10 alone keeps all; 10 days prunes the two older ones.
    const pruned = await sweepRetention({
      backupDir: dir,
      retentionCount: 10,
      retentionDays: 10,
      now,
      logger: { log() {} },
    })
    assert.deepEqual(pruned.sort(), [names[0], names[1]].sort())
    // Even when every artifact is past the age limit, the newest survives.
    const later = await sweepRetention({
      backupDir: dir,
      retentionCount: 10,
      retentionDays: 1,
      now: now + 100 * 86_400_000,
      logger: { log() {} },
    })
    assert.deepEqual(later, [names[2]])
    assert.deepEqual(
      (await readdir(dir)).filter((n) => ARTIFACT_FILE.test(n)),
      [names[3]]
    )
    // retentionDays 0 = age rule off, count still applies.
    assert.deepEqual(
      await sweepRetention({
        backupDir: dir,
        retentionCount: 1,
        retentionDays: 0,
        now,
        logger: { log() {} },
      }),
      []
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('plane settings override env defaults field by field and are range-checked', () => {
  const env = { scheduleHours: 24, retentionCount: 14, retentionDays: 0 }
  assert.deepEqual(effectiveSettings(env, null), env)
  assert.deepEqual(
    effectiveSettings(env, { scheduleHours: 0, retentionCount: null, retentionDays: 30 }),
    { scheduleHours: 0, retentionCount: 14, retentionDays: 30 }
  )
  assert.deepEqual(
    effectiveSettings(env, { scheduleHours: -1, retentionCount: 0, retentionDays: 1.5 }),
    env
  )
  assert.equal(loadConfig({ BACKUP_TOKEN: 'x'.repeat(32), PGPASSWORD: 'p' }).retentionDays, 0)
  assert.throws(
    () =>
      loadConfig({ BACKUP_TOKEN: 'x'.repeat(32), PGPASSWORD: 'p', BACKUP_RETENTION_DAYS: '-1' }),
    /BACKUP_RETENTION_DAYS/
  )
})

test('schedule is due one minute after boot, then every scheduleHours, never when 0', () => {
  const bootAt = 1_000_000
  assert.equal(
    scheduleDue({ now: bootAt + 30_000, bootAt, lastEnqueueAt: null, scheduleHours: 24 }),
    false
  )
  assert.equal(
    scheduleDue({ now: bootAt + 60_000, bootAt, lastEnqueueAt: null, scheduleHours: 24 }),
    true
  )
  assert.equal(
    scheduleDue({ now: bootAt + 3_600_000, bootAt, lastEnqueueAt: bootAt, scheduleHours: 2 }),
    false
  )
  assert.equal(
    scheduleDue({ now: bootAt + 7_200_000, bootAt, lastEnqueueAt: bootAt, scheduleHours: 2 }),
    true
  )
  assert.equal(
    scheduleDue({ now: bootAt + 9e9, bootAt, lastEnqueueAt: null, scheduleHours: 0 }),
    false
  )
})

test('deleteFromS3 signs a DELETE on the upload key and treats 404 as done', async () => {
  const seen = []
  let status = 204
  const server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization })
    res.writeHead(status)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const target = {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    bucket: 'bk',
    accessKey: 'AKID',
    secretKey: 'secret',
    region: 'auto',
    prefix: 'ofb',
  }
  try {
    assert.deepEqual(
      await deleteFromS3(target, 'a.tar.gz.age', { requestImpl: loopbackS3Request }),
      { key: 'ofb/a.tar.gz.age' }
    )
    status = 404
    await deleteFromS3(target, 'a.tar.gz.age.sha256', {
      requestImpl: loopbackS3Request,
    })
    status = 403
    await assert.rejects(
      deleteFromS3(target, 'x', { requestImpl: loopbackS3Request }),
      /S3 delete failed: HTTP 403/
    )
    assert.equal(seen[0].method, 'DELETE')
    assert.equal(seen[0].url, '/bk/ofb/a.tar.gz.age')
    assert.match(seen[0].auth, /^AWS4-HMAC-SHA256 Credential=AKID\//)
  } finally {
    server.close()
  }
})
