import test from 'node:test'
import assert from 'node:assert/strict'
import {
  payloadContainsWorkerVersion,
  probePublicationConverged,
} from '../lib/publication-convergence.mjs'

const workerId = 'team:worker'
const versionId = 'v-target'
const envelope = {
  payload: {
    tenants: [
      {
        tenantId: 'team',
        workers: [{ workerId, activeVersion: { versionId } }],
      },
    ],
  },
}

function fakeData({ originalStatus, candidates = [] }) {
  const original = {
    revision: 10,
    ackStatus: originalStatus,
    workerId,
    versionId,
    envelope: { payload: { tenants: [] } },
  }
  const details = new Map([[10, original]])
  for (const candidate of candidates) details.set(candidate.revision, candidate)
  return async (method, url) => {
    assert.equal(method, 'GET')
    if (url.includes('/publications?')) {
      return {
        publications: candidates.map(({ revision, ackStatus }) => ({ revision, ackStatus })),
      }
    }
    const revision = Number(url.split('/').at(-1))
    return { publication: details.get(revision) }
  }
}

test('exact APPLIED publication converges without a superseding proof', async () => {
  const got = await probePublicationConverged({
    data: fakeData({ originalStatus: 'APPLIED' }),
    root: '/api/v1/cells/local',
    revision: 10,
  })
  assert.deepEqual(got, { revision: 10, exact: true, ackStatus: 'APPLIED' })
})

test('later APPLIED full-cell publication converges older PARTIAL only when exact worker version is present', async () => {
  const data = fakeData({
    originalStatus: 'PARTIAL',
    candidates: [
      {
        revision: 11,
        ackStatus: 'APPLIED',
        envelope: { payload: { tenants: [] } },
      },
      { revision: 12, ackStatus: 'APPLIED', envelope },
    ],
  })
  const got = await probePublicationConverged({ data, root: '/api/v1/cells/local', revision: 10 })
  assert.equal(got.supersedingRevision, 12)
  assert.equal(got.exact, false)
})

test('negative control: newer APPLIED with a different version is not convergence evidence', async () => {
  const data = fakeData({
    originalStatus: 'PARTIAL',
    candidates: [
      {
        revision: 11,
        ackStatus: 'APPLIED',
        envelope: {
          payload: {
            tenants: [
              { tenantId: 'team', workers: [{ workerId, activeVersion: { versionId: 'other' } }] },
            ],
          },
        },
      },
    ],
  })
  assert.equal(
    await probePublicationConverged({ data, root: '/api/v1/cells/local', revision: 10 }),
    false
  )
  assert.equal(payloadContainsWorkerVersion(envelope, workerId, 'other'), false)
})

test('negative control: REJECTED original revision fails closed', async () => {
  await assert.rejects(
    probePublicationConverged({
      data: fakeData({ originalStatus: 'REJECTED' }),
      root: '/api/v1/cells/local',
      revision: 10,
    }),
    /rejected/
  )
})
