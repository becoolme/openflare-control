import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reportBackupDone } from '../lib/completionReport.mjs'

const artifact = { file: 'openflare-backup-x.tar.gz', bytes: 1, sha256: 'a'.repeat(64) }
const noSleep = async () => {}

test('a done report retries a transient failure and reports done only', async () => {
  const calls = []
  const api = async (method, path, body) => {
    calls.push({ method, path, body })
    if (calls.length < 3) throw new Error('plane timeout')
    return { completed: true }
  }
  const result = await reportBackupDone({
    api,
    jobId: 'job1',
    artifact,
    uploads: [],
    sleep: noSleep,
  })
  assert.deepEqual(result, { reported: true, attempts: 3 })
  assert.equal(calls.length, 3)
  for (const call of calls) assert.equal(call.body.outcome, 'done')
})

test('a done report is bounded instead of wedging the runner', async () => {
  let calls = 0
  const api = async () => {
    calls += 1
    throw new Error('plane timeout')
  }
  await assert.rejects(
    reportBackupDone({ api, jobId: 'job1', artifact, uploads: [], sleep: noSleep }),
    /done report failed after 3 attempt/
  )
  assert.equal(calls, 3)
})

test('a 404 done report stops because the plane status fence makes retries useless', async () => {
  let calls = 0
  const api = async () => {
    calls += 1
    throw Object.assign(new Error('not running'), { status: 404 })
  }
  const result = await reportBackupDone({
    api,
    jobId: 'job1',
    artifact,
    uploads: [],
    sleep: noSleep,
  })
  assert.equal(result.reported, false)
  assert.equal(result.notRunning, true)
  assert.equal(calls, 1)
})
