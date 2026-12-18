const freezeIssue = (issue) => Object.freeze({ ...issue })

export const releaseAckAdditions = Object.freeze([
  freezeIssue({
    code: 'unrecognized_keys',
    path: 'capabilities',
    message: 'Unrecognized key: "ai"',
  }),
])
export const durableObjectUsageAddition = freezeIssue({
  code: 'unrecognized_keys',
  path: 'resources.durableObjects.team-001:api.Counter',
  message: 'Unrecognized key: "usage"',
})
export const releaseCellReportAdditions = Object.freeze([
  freezeIssue({
    code: 'unrecognized_keys',
    path: 'resources.d1.01jqqm3b4y6zq8f0v2w5x7k9ae',
    message: 'Unrecognized key: "queries"',
  }),
  durableObjectUsageAddition,
])

// Runtime main advertises `capabilities.versionTrafficSplits` (runtime #1238).
// The pinned runtime contract revision predates it, so only the main producer
// carries this addition until OPENFLARE_CONTRACT_REV moves past that change.
// Zod reports every unknown key of one object in a single issue, so the release
// consumer sees it merged with the older `ai` addition.
export const pinnedAckTrafficSplitsAddition = freezeIssue({
  code: 'unrecognized_keys',
  path: 'capabilities',
  message: 'Unrecognized key: "versionTrafficSplits"',
})
export const mainReleaseAckAdditions = Object.freeze([
  freezeIssue({
    code: 'unrecognized_keys',
    path: 'capabilities',
    message: 'Unrecognized keys: "ai", "versionTrafficSplits"',
  }),
])

export const expectedControlRejections = new Map()
for (const producer of ['pinned', 'main']) {
  expectedControlRejections.set(
    `${producer}/release/ack`,
    producer === 'main' ? mainReleaseAckAdditions : releaseAckAdditions
  )
  expectedControlRejections.set(`${producer}/release/cell-report`, releaseCellReportAdditions)
  expectedControlRejections.set(`${producer}/pinned/cell-report`, [durableObjectUsageAddition])
}
expectedControlRejections.set('main/pinned/ack', [pinnedAckTrafficSplitsAddition])

export function issueIdentity(issue) {
  return JSON.stringify([issue?.code, issue?.path, issue?.message])
}

export function sameIssues(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false
  const actualKeys = actual.map(issueIdentity).sort()
  const expectedKeys = expected.map(issueIdentity).sort()
  return actualKeys.every((key, index) => key === expectedKeys[index])
}
