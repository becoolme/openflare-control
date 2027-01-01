import assert from 'node:assert/strict'
import test from 'node:test'

import {
  addedKeys,
  durableObjectUsageAddition,
  expectedControlRejections,
  pinnedAckAdditions,
  queueMessageRetentionAddition,
  releaseAckAdditions,
  releaseCellReportAdditions,
  sameIssues,
  withoutAddedKeys,
} from '../lib/wire-replay-legacy-rejections.mjs'

test('reviewed legacy rejection inventory covers release and pinned consumers exactly', () => {
  assert.deepEqual(
    [...expectedControlRejections.keys()].sort(),
    [
      'main/pinned/ack',
      'main/pinned/cell-report',
      'main/release/ack',
      'main/release/cell-report',
      'pinned/pinned/ack',
      'pinned/pinned/cell-report',
      'pinned/release/ack',
      'pinned/release/cell-report',
    ].sort()
  )
  for (const producer of ['pinned', 'main']) {
    assert.deepEqual(expectedControlRejections.get(`${producer}/release/ack`), releaseAckAdditions)
    assert.deepEqual(expectedControlRejections.get(`${producer}/pinned/ack`), pinnedAckAdditions)
    assert.deepEqual(
      expectedControlRejections.get(`${producer}/release/cell-report`),
      releaseCellReportAdditions
    )
    assert.deepEqual(expectedControlRejections.get(`${producer}/pinned/cell-report`), [
      queueMessageRetentionAddition,
      durableObjectUsageAddition,
    ])
  }
})

test('legacy rejection comparison is issue-order independent', () => {
  assert.equal(
    sameIssues([...releaseCellReportAdditions].reverse(), releaseCellReportAdditions),
    true
  )
})

test('legacy rejection comparison rejects missing, extra, and changed issues', () => {
  assert.equal(sameIssues(releaseCellReportAdditions.slice(1), releaseCellReportAdditions), false)
  assert.equal(
    sameIssues(
      [...releaseCellReportAdditions, durableObjectUsageAddition],
      releaseCellReportAdditions
    ),
    false
  )
  assert.equal(
    sameIssues(
      releaseCellReportAdditions.map((issue, index) =>
        index === 0 ? { ...issue, message: 'Unrecognized key: "query"' } : issue
      ),
      releaseCellReportAdditions
    ),
    false
  )
  assert.equal(sameIssues(null, releaseCellReportAdditions), false)
})

test('keys added on runtime main are derived from the two fixtures', () => {
  const pinned = {
    capabilities: { cron: true, removedBit: true },
    queues: { 'team:api.q': { backlog: 1 }, gone: { backlog: 2 } },
    pods: [{ id: 'a' }],
    note: null,
  }
  const main = {
    capabilities: { cron: false, newBit: true, otherBit: true },
    queues: { 'team:api.q': { backlog: 3, retentionMs: 4 } },
    pods: [{ id: 'b', zone: 'z' }, { id: 'c' }],
    note: { text: 'n' },
    region: 'r',
  }
  assert.deepEqual(Object.fromEntries(addedKeys(main, pinned)), {
    '': ['region'],
    capabilities: ['newBit', 'otherBit'],
    'queues.team:api.q': ['retentionMs'],
    'pods.0': ['zone'],
  })
  assert.equal(addedKeys(pinned, pinned).size, 0)
  assert.equal(addedKeys(null, null).size, 0)
})

test('only the added keys are dropped from a legacy rejection', () => {
  const issue = (message, path = 'capabilities') => ({ code: 'unrecognized_keys', path, message })
  const added = new Map([['capabilities', ['newBit']]])
  const reported = [
    issue(
      'Unrecognized keys: "ai", "doExport", "doPreDeployRestore", "mtlsCertificates", "newBit", "placementGeneration", "queueMessageRetention", "versionTrafficSplits", "workflowsQueueAdmission"'
    ),
  ]
  assert.equal(sameIssues(reported, releaseAckAdditions), false)
  assert.equal(sameIssues(withoutAddedKeys(reported, added), releaseAckAdditions), true)
  // A key the pinned runtime already reports still has to be in the inventory.
  assert.equal(sameIssues(withoutAddedKeys(reported, new Map()), releaseAckAdditions), false)

  assert.deepEqual(withoutAddedKeys([issue('Unrecognized keys: "ai", "newBit"')], added), [
    issue('Unrecognized key: "ai"'),
  ])
  assert.deepEqual(withoutAddedKeys([issue('Unrecognized key: "newBit"')], added), [])

  // The same key at another path, and any other kind of issue, stay.
  const elsewhere = [issue('Unrecognized key: "newBit"', 'resources')]
  assert.deepEqual(withoutAddedKeys(elsewhere, added), elsewhere)
  const wrongType = [{ code: 'invalid_type', path: 'capabilities', message: 'expected "newBit"' }]
  assert.deepEqual(withoutAddedKeys(wrongType, added), wrongType)
  assert.equal(withoutAddedKeys(undefined, added), undefined)
})

test('a field added to the cell report leaves the reviewed rejections unchanged', () => {
  const queue = 'resources.queues.01jqqm3b4y6zq8f0v2w5x7k9ae'
  const added = new Map([[queue, ['messageRetentionMs']]])
  const reported = [
    ...releaseCellReportAdditions,
    {
      code: 'unrecognized_keys',
      path: queue,
      message: 'Unrecognized key: "messageRetentionMs"',
    },
  ]
  assert.equal(sameIssues(reported, releaseCellReportAdditions), false)
  assert.equal(sameIssues(withoutAddedKeys(reported, added), releaseCellReportAdditions), true)
})
