// backup-runner unit tests cover the pure local pieces only: artifact naming,
// retention sweep semantics, and env config validation. The pg_dump/tar
// execution path, queue polling, and dynamic destination uploads are not
// covered here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, mkdir, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { artifactName, sweepRetention } from '../lib/backup.mjs'
import { loadConfig } from '../lib/config.mjs'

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
