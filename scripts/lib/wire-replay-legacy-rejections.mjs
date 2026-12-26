const freezeIssue = (issue) => Object.freeze({ ...issue })

export const releaseAckAdditions = Object.freeze([
  freezeIssue({
    code: 'unrecognized_keys',
    path: 'capabilities',
    message:
      'Unrecognized keys: "ai", "doExport", "doPreDeployRestore", "mtlsCertificates", "placementGeneration", "queueMessageRetention", "versionTrafficSplits", "workflowsQueueAdmission"',
  }),
])
export const durableObjectUsageAddition = freezeIssue({
  code: 'unrecognized_keys',
  path: 'resources.durableObjects.team-001:api.Counter',
  message: 'Unrecognized key: "usage"',
})
// Cell reports carry `messageRetentionMs` per queue (runtime #1297), which both
// immutable control generations predate.
export const queueMessageRetentionAddition = freezeIssue({
  code: 'unrecognized_keys',
  path: 'resources.queues.qqqqqqqqqqqqqqqqqqqqqqqqqq',
  message: 'Unrecognized key: "messageRetentionMs"',
})
export const releaseCellReportAdditions = Object.freeze([
  freezeIssue({
    code: 'unrecognized_keys',
    path: 'resources.d1.01jqqm3b4y6zq8f0v2w5x7k9ae',
    message: 'Unrecognized key: "queries"',
  }),
  queueMessageRetentionAddition,
  durableObjectUsageAddition,
])

// The runtime also advertises `capabilities.versionTrafficSplits` (runtime
// #1238), `capabilities.queueMessageRetention` (runtime #1222),
// `capabilities.mtlsCertificates` (runtime #1293),
// `capabilities.workflowsQueueAdmission` (runtime #1296),
// `capabilities.doPreDeployRestore` (runtime #1318),
// `capabilities.doExport` (runtime #1338) and
// `capabilities.placementGeneration` (runtime #1402), which both immutable
// control generations predate. Zod reports every unknown key of one
// object in a single issue, so the release consumer sees them merged with the
// older `ai` addition.
export const pinnedAckAdditions = Object.freeze([
  freezeIssue({
    code: 'unrecognized_keys',
    path: 'capabilities',
    message:
      'Unrecognized keys: "doExport", "doPreDeployRestore", "mtlsCertificates", "placementGeneration", "queueMessageRetention", "versionTrafficSplits", "workflowsQueueAdmission"',
  }),
])

export const expectedControlRejections = new Map()
for (const producer of ['pinned', 'main']) {
  expectedControlRejections.set(`${producer}/release/ack`, releaseAckAdditions)
  expectedControlRejections.set(`${producer}/pinned/ack`, pinnedAckAdditions)
  expectedControlRejections.set(`${producer}/release/cell-report`, releaseCellReportAdditions)
  expectedControlRejections.set(`${producer}/pinned/cell-report`, [
    queueMessageRetentionAddition,
    durableObjectUsageAddition,
  ])
}

const isObject = (value) => value !== null && typeof value === 'object'

/**
 * Object keys the runtime main fixture carries that the pinned one does not, as
 * a map from the parent path (dot-joined, like the reported issues) to the keys.
 * Runtime main may gain such a key at any time, and the immutable control
 * generations reject every key they predate, so those rejections follow from
 * the two fixtures and need no entry above. The key has to be classified when a
 * pin bump brings it into the pinned fixture.
 */
export function addedKeys(mainFixture, pinnedFixture, path = [], found = new Map()) {
  if (!isObject(mainFixture) || !isObject(pinnedFixture)) return found
  if (Array.isArray(mainFixture) !== Array.isArray(pinnedFixture)) return found
  for (const key of Object.keys(mainFixture)) {
    if (Object.hasOwn(pinnedFixture, key)) {
      addedKeys(mainFixture[key], pinnedFixture[key], [...path, key], found)
    } else if (!Array.isArray(mainFixture)) {
      const parent = path.join('.')
      found.set(parent, [...(found.get(parent) ?? []), key])
    }
  }
  return found
}

/**
 * Drop the given keys from the unknown-key issues reported at their exact path.
 * Every other issue, and every other key of the same issue, stays as reported.
 */
export function withoutAddedKeys(issues, added) {
  if (!Array.isArray(issues)) return issues
  return issues.flatMap((issue) => {
    if (issue?.code !== 'unrecognized_keys' || !added.has(issue.path)) return [issue]
    const ignored = new Set(added.get(issue.path))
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
