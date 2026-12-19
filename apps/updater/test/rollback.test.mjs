import test from 'node:test'
import assert from 'node:assert/strict'
import {
  evaluateRollbackAdmission,
  latestSucceededUpdateJob,
  planeSchemaChangedBetweenReleases,
  recordedPreviousVersion,
  ReleaseSchemaError,
  schemaMigrationRefusalMessage,
} from '../lib/rollback.mjs'

function succeededJob(overrides = {}) {
  return {
    id: 'job-1',
    status: 'SUCCEEDED',
    kind: 'update',
    targetVersion: 'v1.1.0',
    createdAt: '2025-01-02T00:00:00.000Z',
    result: { previousVersion: 'v1.0.0' },
    imageDigests: { previous: { version: 'v1.0.0', entries: [{ image: 'example/app:v1.0.0' }] } },
    ...overrides,
  }
}

test('the recorded previous version comes from result then pre-upgrade digest evidence', () => {
  assert.equal(recordedPreviousVersion(succeededJob()), 'v1.0.0')
  assert.equal(
    recordedPreviousVersion(
      succeededJob({
        result: {},
        imageDigests: { previous: { version: 'v0.9.0', entries: [{ image: 'x' }] } },
      })
    ),
    'v0.9.0'
  )
  assert.equal(
    recordedPreviousVersion(succeededJob({ status: 'FAILED' })),
    null,
    'only succeeded update jobs are rollback sources'
  )
  assert.equal(
    recordedPreviousVersion(succeededJob({ kind: 'rollback' })),
    null,
    'a rollback job is not the update job whose previous release is recorded'
  )
})

test('the latest succeeded update job ignores newer non-update jobs', () => {
  const older = succeededJob({ id: 'older', createdAt: '2025-01-01T00:00:00.000Z' })
  const newer = succeededJob({
    id: 'newer',
    targetVersion: 'v1.2.0',
    createdAt: '2025-01-03T00:00:00.000Z',
  })
  const rollback = succeededJob({
    id: 'rollback',
    kind: 'rollback',
    targetVersion: 'v1.1.0',
    createdAt: '2025-01-04T00:00:00.000Z',
  })
  const failed = succeededJob({
    id: 'failed',
    status: 'FAILED',
    createdAt: '2025-01-05T00:00:00.000Z',
  })
  // Deliberately unsorted input: selection must not depend on list order.
  assert.equal(latestSucceededUpdateJob([older, failed, rollback, newer])?.id, 'newer')
  assert.equal(latestSucceededUpdateJob([]), null)
})

test('admission only admits the recorded previous release of the current deployment', () => {
  const job = succeededJob()

  const admitted = evaluateRollbackAdmission({
    requestedTarget: 'v1.0.0',
    latestSucceededJob: job,
    currentVersion: 'v1.1.0',
  })
  assert.deepEqual(admitted, {
    allowed: true,
    targetVersion: 'v1.0.0',
    fromVersion: 'v1.1.0',
    sourceJobId: 'job-1',
  })

  const arbitraryDowngrade = evaluateRollbackAdmission({
    requestedTarget: 'v0.8.0',
    latestSucceededJob: job,
    currentVersion: 'v1.1.0',
  })
  assert.equal(arbitraryDowngrade.allowed, false)
  assert.equal(arbitraryDowngrade.code, 'ROLLBACK_TARGET_INVALID')
  assert.match(arbitraryDowngrade.message, /only admitted rollback target is v1\.0\.0/)

  const missingTarget = evaluateRollbackAdmission({
    requestedTarget: null,
    latestSucceededJob: job,
    currentVersion: 'v1.1.0',
  })
  assert.equal(missingTarget.code, 'ROLLBACK_TARGET_INVALID')

  const unavailable = evaluateRollbackAdmission({
    requestedTarget: 'v1.0.0',
    latestSucceededJob: null,
    currentVersion: 'v1.1.0',
  })
  assert.equal(unavailable.code, 'ROLLBACK_UNAVAILABLE')
})

test('admission refuses when the rollback point is not the current deployment', () => {
  const job = succeededJob()

  const unknown = evaluateRollbackAdmission({
    requestedTarget: 'v1.0.0',
    latestSucceededJob: job,
    currentVersion: null,
  })
  assert.equal(unknown.code, 'ROLLBACK_CURRENT_UNKNOWN')

  const movedManually = evaluateRollbackAdmission({
    requestedTarget: 'v1.0.0',
    latestSucceededJob: job,
    currentVersion: 'v2.0.0',
  })
  assert.equal(movedManually.code, 'ROLLBACK_SOURCE_MISMATCH')

  const alreadyApplied = evaluateRollbackAdmission({
    requestedTarget: 'v1.0.0',
    latestSucceededJob: job,
    currentVersion: 'v1.0.0',
  })
  assert.equal(alreadyApplied.code, 'ROLLBACK_ALREADY_APPLIED')

  const unrecorded = evaluateRollbackAdmission({
    requestedTarget: 'v1.0.0',
    latestSucceededJob: succeededJob({ result: {}, imageDigests: {} }),
    currentVersion: 'v1.1.0',
  })
  assert.equal(unrecorded.code, 'ROLLBACK_UNAVAILABLE')
  assert.match(unrecorded.message, /did not record the release it upgraded from/)

  const noDigestEvidence = evaluateRollbackAdmission({
    requestedTarget: 'v1.0.0',
    latestSucceededJob: succeededJob({ imageDigests: {} }),
    currentVersion: 'v1.1.0',
  })
  assert.equal(noDigestEvidence.code, 'ROLLBACK_UNAVAILABLE')
  assert.match(noDigestEvidence.message, /image digest evidence/)

  const sameVersion = evaluateRollbackAdmission({
    requestedTarget: 'v1.1.0',
    latestSucceededJob: succeededJob({ result: { previousVersion: 'v1.1.0' } }),
    currentVersion: 'v1.1.0',
  })
  assert.equal(sameVersion.code, 'ROLLBACK_UNAVAILABLE')
  assert.match(sameVersion.message, /no distinct previous release/)
})

test('plane schema comparison distinguishes unchanged, changed and unverifiable states', async () => {
  const calls = []
  const git = async (args) => {
    calls.push(args)
    if (args.some((arg) => String(arg).includes('fail'))) throw new Error('unknown revision')
    return { stdout: args.includes('changed') ? 'apps/plane/src/schema.sql\n' : '' }
  }

  const unchanged = await planeSchemaChangedBetweenReleases({
    git,
    fromVersion: 'v1.0.0',
    toVersion: 'v1.1.0',
  })
  assert.equal(unchanged.changed, false)
  assert.ok(
    calls[0].includes('apps/plane/src/schema.sql'),
    'the diff is scoped to the plane schema'
  )

  const changed = await planeSchemaChangedBetweenReleases({
    git: async () => ({ stdout: 'apps/plane/src/schema.sql\n' }),
    fromVersion: 'v1.0.0',
    toVersion: 'v1.1.0',
  })
  assert.equal(changed.changed, true)
  assert.deepEqual(changed.files, ['apps/plane/src/schema.sql'])

  await assert.rejects(
    planeSchemaChangedBetweenReleases({ git, fromVersion: 'v1.0.0', toVersion: 'fail' }),
    (error) =>
      error instanceof ReleaseSchemaError && /cannot compare the plane schema/.test(error.message)
  )

  const message = schemaMigrationRefusalMessage({
    fromVersion: 'v1.1.0',
    toVersion: 'v1.0.0',
    sourceJobId: 'job-1',
    backupFile: '/state/backups/job-1-postgres.sql',
  })
  assert.match(message, /database migrations/)
  assert.match(message, /never restored automatically/)
  assert.match(message, /\/state\/backups\/job-1-postgres\.sql/)
})
