const freezeIssue = (issue) => Object.freeze({ ...issue })

export const releaseAckAdditions = Object.freeze([
  freezeIssue({
    code: 'unrecognized_keys',
    path: 'capabilities',
    message: 'Unrecognized keys: "ai", "queueMessageRetention", "versionTrafficSplits"',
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

// The runtime also advertises `capabilities.versionTrafficSplits` (runtime
// #1238) and `capabilities.queueMessageRetention` (runtime #1222), which both
// immutable control generations predate. Zod reports every unknown key of one
// object in a single issue, so the release consumer sees them merged with the
// older `ai` addition.
export const pinnedAckAdditions = Object.freeze([
  freezeIssue({
    code: 'unrecognized_keys',
    path: 'capabilities',
    message: 'Unrecognized keys: "queueMessageRetention", "versionTrafficSplits"',
  }),
])

export const expectedControlRejections = new Map()
for (const producer of ['pinned', 'main']) {
  expectedControlRejections.set(`${producer}/release/ack`, releaseAckAdditions)
  expectedControlRejections.set(`${producer}/pinned/ack`, pinnedAckAdditions)
  expectedControlRejections.set(`${producer}/release/cell-report`, releaseCellReportAdditions)
  expectedControlRejections.set(`${producer}/pinned/cell-report`, [durableObjectUsageAddition])
}

/**
 * Capability bits the runtime main fixture advertises that the pinned one does
 * not. Runtime main may gain such a bit at any time, and the immutable control
 * generations reject every bit they predate, so those rejections follow from
 * the two fixtures and need no entry above. The bit has to be classified when a
 * pin bump brings it into the pinned fixture.
 */
export function addedCapabilities(mainAck, pinnedAck) {
  const pinned = new Set(Object.keys(pinnedAck?.capabilities ?? {}))
  return Object.keys(mainAck?.capabilities ?? {}).filter((key) => !pinned.has(key))
}

/**
 * Drop the given bits from the unknown-capability issue of an ACK rejection.
 * Every other issue, and every other key of that issue, stays as reported.
 */
export function withoutCapabilities(issues, capabilities) {
  if (!Array.isArray(issues)) return issues
  const ignored = new Set(capabilities)
  return issues.flatMap((issue) => {
    if (issue?.code !== 'unrecognized_keys' || issue.path !== 'capabilities') return [issue]
    const reported = [...String(issue.message).matchAll(/"([^"]+)"/g)].map((match) => match[1])
    const kept = reported.filter((key) => !ignored.has(key))
    if (kept.length === reported.length) return [issue]
    if (kept.length === 0) return []
    const label = kept.length === 1 ? 'Unrecognized key' : 'Unrecognized keys'
    return [{ ...issue, message: `${label}: ${kept.map((key) => `"${key}"`).join(', ')}` }]
  })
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
