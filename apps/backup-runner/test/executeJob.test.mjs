import { test } from 'node:test'
import assert from 'node:assert/strict'
import { executeBackupJob } from '../lib/executeJob.mjs'
import { reportBackupDone } from '../lib/completionReport.mjs'

const silent = { log() {}, error() {}, warn() {} }
const artifact = {
  file: 'openflare-backup-job.tar.gz.age',
  bytes: 10,
  sha256: 'a'.repeat(64),
}

function job() {
  return { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaa', kind: 'manual' }
}

test('a done report failure is retried and never contradicted by a failed report', async () => {
  const posts = []
  const api = async (method, path, body) => {
    if (method === 'GET' && path === '/api/internal/backup/destinations') {
      return {
        destinations: [
          {
            id: 'd1',
            name: 'offsite',
            endpoint: 'https://s3.example',
            bucket: 'backups',
            accessKey: 'access-key-value',
            secretKey: 'secret-key-value',
            region: 'auto',
            prefix: 'p',
          },
        ],
      }
    }
    if (method === 'POST' && path.endsWith('/complete')) {
      posts.push(body)
      if (posts.length < 3) throw new Error('plane timeout')
      return { completed: true }
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  let swept = 0
  let executionSignal = null
  const uploadSignals = []
  await executeBackupJob({
    config: { backupDir: '/backups' },
    job: { ...job(), attemptCount: 2 },
    api,
    sweepAfterAttempt: async () => {
      swept += 1
    },
    executeBackupImpl: async ({ signal }) => {
      executionSignal = signal
      return artifact
    },
    reportDoneImpl: (input) => reportBackupDone({ ...input, sleep: async () => {} }),
    uploadToS3Impl: async (_target, _path, name, options) => {
      uploadSignals.push(options?.signal)
      return { key: `p/${name}`, bytes: 10 }
    },
    destinationStillEnabledImpl: async () => true,
    throttledDestinationCheckImpl: () => async () => true,
    logger: silent,
  })

  assert.equal(swept, 1)
  assert.equal(uploadSignals.length, 2)
  assert.ok(executionSignal instanceof AbortSignal)
  assert.deepEqual(uploadSignals, [executionSignal, executionSignal])
  assert.deepEqual(
    posts.map((post) => post.attemptCount),
    [2, 2, 2]
  )
  assert.equal(posts.length, 3)
  assert.deepEqual(
    posts.map((body) => body.outcome),
    ['done', 'done', 'done']
  )
  assert.equal(posts[0].artifact, artifact)
  assert.deepEqual(posts[0].uploads, [
    {
      destinationId: 'd1',
      name: 'offsite',
      status: 'done',
      key: `p/${artifact.file}`,
      endpoint: 'https://s3.example',
      bucket: 'backups',
      region: 'auto',
    },
  ])
})

const DEST = {
  id: 'd1',
  name: 'offsite',
  endpoint: 'https://s3.example',
  bucket: 'backups',
  accessKey: 'access-key-value',
  secretKey: 'secret-key-value',
  region: 'auto',
  prefix: 'p',
}

// Exercises the real revalidation (no injected stand-in): the destination
// list served after the job-start fetch is what decides whether an upload
// may start or continue.
async function runWithChangingDestinations(secondReply) {
  let destinationCalls = 0
  const api = async (method, path) => {
    if (method === 'GET' && path === '/api/internal/backup/destinations') {
      destinationCalls += 1
      if (destinationCalls > 1) {
        if (secondReply instanceof Error) throw secondReply
        return secondReply
      }
      return { destinations: [DEST] }
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  const uploaded = []
  let reportedUploads = null
  await executeBackupJob({
    config: { backupDir: '/backups' },
    job: job(),
    api,
    sweepAfterAttempt: async () => {},
    executeBackupImpl: async () => artifact,
    reportDoneImpl: async ({ uploads }) => {
      reportedUploads = uploads
      return { reported: true }
    },
    uploadToS3Impl: async (_target, _path, name) => {
      uploaded.push(name)
      return { key: `p/${name}`, bytes: 10 }
    },
    logger: silent,
  })
  return { uploaded, reportedUploads }
}

test('#919 a destination that cannot be revalidated is not uploaded to', async () => {
  for (const secondReply of [
    new Error('plane timeout'),
    { destinations: [{ ...DEST, secretKey: 'rotated-secret-value' }] },
    { destinations: [{ ...DEST, endpoint: 'https://other.example' }] },
    { destinations: [] },
  ]) {
    const { uploaded, reportedUploads } = await runWithChangingDestinations(secondReply)
    assert.deepEqual(uploaded, [])
    assert.deepEqual(reportedUploads, [
      {
        destinationId: 'd1',
        name: 'offsite',
        status: 'failed',
        error: 'destination disabled or changed before upload',
      },
    ])
  }
})

test('#919 a destination changed after the artifact upload receives no sidecar', async () => {
  let destinationCalls = 0
  const api = async (method, path) => {
    if (method === 'GET' && path === '/api/internal/backup/destinations') {
      destinationCalls += 1
      // Job-start fetch and the pre-upload recheck see DEST unchanged; the
      // recheck after the artifact upload sees it retargeted.
      if (destinationCalls > 2) {
        return { destinations: [{ ...DEST, bucket: 'other-bucket' }] }
      }
      return { destinations: [DEST] }
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  const uploaded = []
  let reportedUploads = null
  await executeBackupJob({
    config: { backupDir: '/backups' },
    job: job(),
    api,
    sweepAfterAttempt: async () => {},
    executeBackupImpl: async () => artifact,
    reportDoneImpl: async ({ uploads }) => {
      reportedUploads = uploads
      return { reported: true }
    },
    uploadToS3Impl: async (_target, _path, name) => {
      uploaded.push(name)
      return { key: `p/${name}`, bytes: 10 }
    },
    logger: silent,
  })
  assert.deepEqual(uploaded, [artifact.file])
  assert.equal(reportedUploads.length, 1)
  assert.equal(reportedUploads[0].status, 'failed')
  assert.match(reportedUploads[0].error, /disabled or changed/)
})

test('#919 malformed destination entries do not block valid destinations', async () => {
  const api = async (method, path) => {
    if (method === 'GET' && path === '/api/internal/backup/destinations') {
      return { destinations: [null, DEST] }
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  const uploaded = []
  let reportedUploads = null
  await executeBackupJob({
    config: { backupDir: '/backups' },
    job: job(),
    api,
    sweepAfterAttempt: async () => {},
    executeBackupImpl: async () => artifact,
    reportDoneImpl: async ({ uploads }) => {
      reportedUploads = uploads
      return { reported: true }
    },
    uploadToS3Impl: async (_target, _path, name) => {
      uploaded.push(name)
      return { key: `p/${name}`, bytes: 10 }
    },
    logger: silent,
  })
  assert.equal(uploaded.length, 2)
  assert.deepEqual(reportedUploads, [
    {
      destinationId: 'd1',
      name: 'offsite',
      status: 'done',
      key: `p/${artifact.file}`,
      endpoint: 'https://s3.example',
      bucket: 'backups',
      region: 'auto',
    },
  ])
})

test('an upload failure after the artifact landed still records its key and target', async () => {
  const posts = []
  const api = async (method, path, body) => {
    if (method === 'GET' && path === '/api/internal/backup/destinations') {
      return {
        destinations: [
          {
            id: 'd1',
            name: 'offsite',
            endpoint: 'https://s3.example',
            bucket: 'backups',
            accessKey: 'access-key-value',
            secretKey: 'secret-key-value',
            region: 'auto',
            prefix: 'p',
          },
        ],
      }
    }
    if (method === 'POST' && path.endsWith('/complete')) {
      posts.push(body)
      return { completed: true }
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  let uploads = 0
  await executeBackupJob({
    config: { backupDir: '/backups' },
    job: job(),
    api,
    sweepAfterAttempt: async () => {},
    executeBackupImpl: async () => artifact,
    uploadToS3Impl: async (_target, _path, name) => {
      uploads += 1
      if (uploads === 2) throw new Error('sidecar upload lost')
      return { key: `p/${name}`, bytes: 10 }
    },
    destinationStillEnabledImpl: async () => true,
    throttledDestinationCheckImpl: () => async () => true,
    logger: silent,
  })
  assert.equal(posts[0].uploads[0].status, 'failed')
  assert.deepEqual(
    {
      key: posts[0].uploads[0].key,
      endpoint: posts[0].uploads[0].endpoint,
      bucket: posts[0].uploads[0].bucket,
      region: posts[0].uploads[0].region,
    },
    {
      key: `p/${artifact.file}`,
      endpoint: 'https://s3.example',
      bucket: 'backups',
      region: 'auto',
    }
  )
})

test('an execution failure still reports failed', async () => {
  const posts = []
  const api = async (method, path, body) => {
    if (method === 'POST' && path.endsWith('/complete')) {
      posts.push(body)
      return { completed: true }
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  let swept = 0
  await executeBackupJob({
    config: { backupDir: '/backups' },
    job: { ...job(), attemptCount: 2 },
    api,
    sweepAfterAttempt: async () => {
      swept += 1
    },
    executeBackupImpl: async () => {
      throw new Error('pg_dump failed')
    },
    logger: silent,
  })

  assert.equal(swept, 1)
  assert.deepEqual(
    posts.map((body) => body.outcome),
    ['failed']
  )
  assert.equal(posts[0].attemptCount, 2)
  assert.match(posts[0].error, /pg_dump failed/)
})

test('a heartbeat lease loss aborts the executing backup with the typed reason', async () => {
  const posts = []
  const api = async (method, path, body) => {
    if (method === 'GET' && path === '/api/internal/backup/destinations') {
      return { destinations: [] }
    }
    if (method === 'POST' && path.endsWith('/complete')) {
      posts.push(body)
      return { completed: true }
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  let seenSignal = null
  await executeBackupJob({
    config: { backupDir: '/backups' },
    job: job(),
    api,
    sweepAfterAttempt: async () => {},
    executeBackupImpl: ({ signal }) => {
      seenSignal = signal
      // Wedged execution: settles only when the lease-loss cancellation
      // reaches it, which is what lets this job complete at all.
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
    startHeartbeatImpl: ({ onLeaseLost }) => {
      setTimeout(onLeaseLost, 10)
      return { stop() {} }
    },
    logger: silent,
  })

  assert.ok(seenSignal instanceof AbortSignal, 'execution receives the cancellation signal')
  assert.equal(seenSignal.aborted, true)
  assert.equal(seenSignal.reason.code, 'BACKUP_LEASE_LOST')
  assert.deepEqual(
    posts.map((body) => body.outcome),
    ['failed']
  )
  assert.match(posts[0].error, /backup lease lost/)
})

test('a heartbeat lease loss stops waiting for destination revalidation', async () => {
  const posts = []
  const api = async (method, path, body) => {
    if (method === 'GET' && path === '/api/internal/backup/destinations') {
      return { destinations: [DEST] }
    }
    if (method === 'POST' && path.endsWith('/complete')) {
      posts.push(body)
      return { completed: true }
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  let leaseLost = null
  let finishRevalidation = null
  let markRevalidationStarted = null
  const revalidationStarted = new Promise((resolve) => {
    markRevalidationStarted = resolve
  })
  let uploads = 0
  const execution = executeBackupJob({
    config: { backupDir: '/backups' },
    job: job(),
    api,
    sweepAfterAttempt: async () => {},
    executeBackupImpl: async () => artifact,
    reportDoneImpl: async () => ({ reported: true }),
    uploadToS3Impl: async () => {
      uploads += 1
      return { key: 'unused', bytes: 1 }
    },
    destinationStillEnabledImpl: async () => {
      markRevalidationStarted()
      return await new Promise((resolve) => {
        finishRevalidation = resolve
      })
    },
    throttledDestinationCheckImpl: () => async () => true,
    startHeartbeatImpl: ({ onLeaseLost }) => {
      leaseLost = onLeaseLost
      return { stop() {} }
    },
    logger: silent,
  })

  await revalidationStarted
  leaseLost()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const reportedBeforeRevalidation = posts.length === 1
  finishRevalidation(true)
  await execution

  assert.equal(reportedBeforeRevalidation, true)
  assert.equal(posts[0].outcome, 'failed')
  assert.match(posts[0].error, /backup lease lost/)
  assert.equal(uploads, 0)
})

test('a heartbeat lease loss aborts an offsite upload and reports lease loss rather than done', async () => {
  const posts = []
  const api = async (method, path, body) => {
    if (method === 'GET' && path === '/api/internal/backup/destinations') {
      return { destinations: [DEST] }
    }
    if (method === 'POST' && path.endsWith('/complete')) {
      posts.push(body)
      return { completed: true }
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  let leaseLost = null
  let seenSignal = null
  let continuationPromise = null
  let finishContinuationCheck = null
  let doneReports = 0
  await executeBackupJob({
    config: { backupDir: '/backups' },
    job: job(),
    api,
    sweepAfterAttempt: async () => {},
    executeBackupImpl: async () => artifact,
    reportDoneImpl: async () => {
      doneReports += 1
      return { reported: true }
    },
    uploadToS3Impl: async (_target, _path, name, options) => {
      if (name !== artifact.file) return { key: `p/${name}`, bytes: 1 }
      seenSignal = options?.signal
      continuationPromise = options.shouldContinue()
      return new Promise((_, reject) => {
        options.signal.addEventListener(
          'abort',
          () => {
            finishContinuationCheck(true)
            reject(options.signal.reason)
          },
          { once: true }
        )
        Promise.resolve().then(() => leaseLost())
      })
    },
    destinationStillEnabledImpl: async () => true,
    throttledDestinationCheckImpl: () => async () =>
      new Promise((resolve) => {
        finishContinuationCheck = resolve
      }),
    startHeartbeatImpl: ({ onLeaseLost }) => {
      leaseLost = onLeaseLost
      return { stop() {} }
    },
    logger: silent,
  })

  assert.ok(seenSignal instanceof AbortSignal, 'the upload receives the cancellation signal')
  assert.equal(seenSignal.aborted, true)
  assert.equal(seenSignal.reason.code, 'BACKUP_LEASE_LOST')
  assert.equal(await continuationPromise, false, 'shouldContinue is closed once the signal aborts')
  assert.equal(doneReports, 0, 'a reaped job is never reported as done')
  assert.deepEqual(
    posts.map((body) => body.outcome),
    ['failed']
  )
  assert.match(posts[0].error, /backup lease lost/)
})
