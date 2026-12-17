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

export const expectedControlRejections = new Map()
for (const producer of ['pinned', 'main']) {
  expectedControlRejections.set(`${producer}/release/ack`, releaseAckAdditions)
  expectedControlRejections.set(`${producer}/release/cell-report`, releaseCellReportAdditions)
  expectedControlRejections.set(`${producer}/pinned/cell-report`, [durableObjectUsageAddition])
}

export function issueIdentity(issue) {
  return JSON.stringify([issue?.code, issue?.path, issue?.message])
}

export function sameIssues(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false
  const actualKeys = actual.map(issueIdentity).sort()
  const expectedKeys = expected.map(issueIdentity).sort()
  return actualKeys.every((key, index) => key === expectedKeys[index])
}
