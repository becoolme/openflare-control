import assert from 'node:assert/strict'
import test from 'node:test'

import {
  durableObjectUsageAddition,
  expectedControlRejections,
  mainReleaseAckAdditions,
  pinnedAckTrafficSplitsAddition,
  releaseAckAdditions,
  releaseCellReportAdditions,
  sameIssues,
} from '../lib/wire-replay-legacy-rejections.mjs'

test('reviewed legacy rejection inventory covers release and pinned consumers exactly', () => {
  assert.deepEqual(
    [...expectedControlRejections.keys()].sort(),
    [
      'main/pinned/ack',
      'main/pinned/cell-report',
      'main/release/ack',
      'main/release/cell-report',
      'pinned/pinned/cell-report',
      'pinned/release/ack',
      'pinned/release/cell-report',
    ].sort()
  )
  assert.deepEqual(expectedControlRejections.get('pinned/release/ack'), releaseAckAdditions)
  assert.deepEqual(expectedControlRejections.get('main/release/ack'), mainReleaseAckAdditions)
  assert.deepEqual(expectedControlRejections.get('main/pinned/ack'), [
    pinnedAckTrafficSplitsAddition,
  ])
  for (const producer of ['pinned', 'main']) {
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
