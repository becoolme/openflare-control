import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Run one real backup through the plane queue and backup-runner, inspect the
 * artifact inside the backup-data volume, prove the plane download streams
 * exactly those bytes, then exercise the delete surface.
 */
export async function verifyBackupDrill({ api, waitFor, composeArgs, plane, adminToken }) {
  const listBackups = async () => {
    const r = await api('GET', '/api/v1/backups')
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return r.body.data.backups
  }
  const backupById = async (id) => (await listBackups()).find((backup) => backup.id === id)
  const waitSettled = async (id, label) =>
    waitFor(
      async () => {
        const backup = await backupById(id)
        return backup && backup.status !== 'pending' && backup.status !== 'running' && backup
      },
      label,
      240_000,
      1_000
    )

  // backup-runner intentionally enqueues its first scheduled backup one
  // minute after boot. Jobs are serialized, so the drill may have to yield to
  // that real schedule once before its manual enqueue is accepted.
  let created = null
  const enqueueDeadline = Date.now() + 240_000
  while (Date.now() < enqueueDeadline && !created) {
    const r = await api('POST', '/api/v1/backups', { kind: 'manual' })
    if (r.status === 201) {
      created = r.body.data
      break
    }
    if (r.status !== 409) {
      throw new Error(`backup enqueue: HTTP ${r.status}: ${JSON.stringify(r.body)}`)
    }
    const active = (await listBackups()).find(
      (backup) => backup.status === 'pending' || backup.status === 'running'
    )
    if (active) await waitSettled(active.id, `active backup ${active.id} settled`)
    else await sleep(500)
  }
  assert.ok(created, 'manual backup enqueue timed out behind scheduled work')
  assert.equal(created.kind, 'manual')
  assert.equal(created.status, 'pending')

  const job = await waitFor(
    async () => {
      const backup = await backupById(created.id)
      if (backup?.status === 'failed') {
        throw new Error(`backup failed: ${backup.error ?? 'no error reported'}`)
      }
      return backup?.status === 'done' && backup
    },
    `backup ${created.id} done`,
    240_000,
    1_000
  )
  assert.match(job.id, /^[0-9a-f]{26}$/)

  // The runner holds the Postgres password as a file-backed compose secret,
  // never as an environment entry visible through docker inspect.
  const runnerContainer = execFileSync(
    'docker',
    ['compose', ...composeArgs, 'ps', '-q', 'backup-runner'],
    { encoding: 'utf8' }
  ).trim()
  assert.ok(runnerContainer, 'backup-runner container id is empty')
  const inspectedEnv = JSON.parse(
    execFileSync('docker', ['inspect', '--format', '{{json .Config.Env}}', runnerContainer], {
      encoding: 'utf8',
    })
  )
  assert.equal(
    inspectedEnv.some((entry) => /^PGPASSWORD=/.test(entry)),
    false,
    'backup-runner container env must not contain PGPASSWORD'
  )
  assert.ok(
    inspectedEnv.includes('BACKUP_PG_PASSWORD_FILE=/run/secrets/postgres_password'),
    'backup-runner container env must point at the postgres_password file secret'
  )

  if (job.artifactFile?.endsWith('.age')) {
    // The drill untars inside the stack, which by design holds no identity.
    throw new Error(
      `artifact ${job.artifactFile} is age-encrypted: this drill verifies an unencrypted stack only — ` +
        'run it with OPENFLARE_BACKUP_AGE_RECIPIENTS empty and OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1, and verify encrypted restores with scripts/restore.sh --identity'
    )
  }
  assert.match(job.artifactFile, /^openflare-backup-[0-9A-Za-z.-]+\.tar\.gz$/)
  assert.ok(job.artifactBytes > 0, 'artifact byte count must be positive')
  assert.match(job.artifactSha256, /^[0-9a-f]{64}$/)

  // The runner owns the read-write mount. Untar one artifact there rather
  // than trusting the database row: the restore inputs must physically exist.
  // The checked-in writer's manifest contract is format/job/kind/startedAt/
  // database/entries; artifact sha256+size live on the job row (verified
  // below against the downloaded bytes), not inside the self-describing tar.
  const nodeVerify = [
    "import fs from 'node:fs';",
    "const root='/tmp/backup-verify';",
    "const manifest=JSON.parse(fs.readFileSync(root+'/manifest.json','utf8'));",
    `if(manifest.format!==1||manifest.jobId!=='${job.id}'||manifest.kind!=='manual')process.exit(2);`,
    "if(typeof manifest.startedAt!=='string'||Number.isNaN(Date.parse(manifest.startedAt)))process.exit(3);",
    "for(const entry of['plane.pgdump','bundles','assets','state'])if(!Array.isArray(manifest.entries)||!manifest.entries.includes(entry))process.exit(4);",
    "const out={pgdumpBytes:fs.statSync(root+'/plane.pgdump').size,entries:manifest.entries,database:manifest.database,manifestKeys:Object.keys(manifest),bundleEntries:fs.readdirSync(root+'/bundles').length,stateEntries:fs.readdirSync(root+'/state').length};",
    'if(out.bundleEntries===0||out.stateEntries===0)process.exit(5);',
    'console.log(JSON.stringify(out))',
  ].join('')
  const inspectScript = [
    'rm -rf /tmp/backup-verify',
    'mkdir /tmp/backup-verify',
    `tar -xzf /backups/${job.artifactFile} -C /tmp/backup-verify`,
    'test -s /tmp/backup-verify/plane.pgdump',
    'test -s /tmp/backup-verify/manifest.json',
    'test -d /tmp/backup-verify/bundles',
    'test -d /tmp/backup-verify/assets',
    'test -d /tmp/backup-verify/state',
    `node --input-type=module -e "${nodeVerify}"`,
  ].join('\n')
  const inspectedText = execFileSync(
    'docker',
    ['compose', ...composeArgs, 'exec', '-T', 'backup-runner', 'sh', '-ec', inspectScript],
    { encoding: 'utf8' }
  )
  const inspected = JSON.parse(inspectedText.trim().split('\n').at(-1))
  assert.ok(inspected.pgdumpBytes > 0, 'plane.pgdump must be non-empty')
  assert.deepEqual(inspected.manifestKeys, [
    'format',
    'jobId',
    'kind',
    'startedAt',
    'database',
    'entries',
  ])
  assert.equal(inspected.database, 'of_plane')
  assert.deepEqual(inspected.entries, [
    'plane.pgdump',
    'manifest.json',
    'bundles',
    'assets',
    'state',
  ])

  const download = await fetch(`${plane}/api/v1/backups/${job.id}/download`, {
    headers: { authorization: `Bearer ${adminToken}` },
  })
  assert.equal(download.status, 200, 'backup download must stream the finished artifact')
  assert.equal(download.headers.get('content-type'), 'application/gzip')
  assert.equal(download.headers.get('content-length'), String(job.artifactBytes))
  assert.ok(
    (download.headers.get('content-disposition') ?? '').includes(job.artifactFile),
    'download must attach the artifact filename'
  )
  const downloaded = Buffer.from(await download.arrayBuffer())
  assert.equal(downloaded.length, job.artifactBytes, 'downloaded byte count must match the job row')
  assert.equal(
    createHash('sha256').update(downloaded).digest('hex'),
    job.artifactSha256,
    'downloaded bytes must match the runner-reported artifact sha256'
  )

  const deleted = await api('DELETE', `/api/v1/backups/${job.id}`)
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
  assert.equal(deleted.body.data.deleted, true)
  assert.equal(await backupById(job.id), undefined, 'deleted backup row must leave the history')
}
