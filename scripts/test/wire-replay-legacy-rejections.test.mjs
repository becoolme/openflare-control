import assert from 'node:assert/strict'
import test from 'node:test'

import {
  addedCapabilities,
  durableObjectUsageAddition,
  expectedControlRejections,
  pinnedAckAdditions,
  releaseAckAdditions,
  releaseCellReportAdditions,
  sameIssues,
  withoutCapabilities,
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

test('capabilities added on runtime main are derived from the two fixtures', () => {
  assert.deepEqual(
    addedCapabilities(
      { capabilities: { cron: true, newBit: true } },
      { capabilities: { cron: true, removedBit: true } }
    ),
    ['newBit']
  )
  assert.deepEqual(addedCapabilities(null, null), [])
})

test('only the added capabilities are dropped from a legacy rejection', () => {
  const issue = (message, path = 'capabilities') => ({ code: 'unrecognized_keys', path, message })
  const reported = [
    issue('Unrecognized keys: "ai", "newBit", "queueMessageRetention", "versionTrafficSplits"'),
  ]
  assert.equal(sameIssues(reported, releaseAckAdditions), false)
  assert.equal(sameIssues(withoutCapabilities(reported, ['newBit']), releaseAckAdditions), true)
  // A key the pinned runtime already reports still has to be in the inventory.
  assert.equal(sameIssues(withoutCapabilities(reported, []), releaseAckAdditions), false)

  assert.deepEqual(withoutCapabilities([issue('Unrecognized keys: "ai", "newBit"')], ['newBit']), [
    issue('Unrecognized key: "ai"'),
  ])
  assert.deepEqual(withoutCapabilities([issue('Unrecognized key: "newBit"')], ['newBit']), [])

  const elsewhere = [issue('Unrecognized key: "newBit"', 'resources')]
  assert.deepEqual(withoutCapabilities(elsewhere, ['newBit']), elsewhere)
  assert.equal(withoutCapabilities(undefined, ['newBit']), undefined)
})
