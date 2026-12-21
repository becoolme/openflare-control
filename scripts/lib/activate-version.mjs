import assert from 'node:assert/strict'

/**
 * Activate a stored worker version through the management API.
 *
 * Activation waits a bounded time for the cell's publication ACK (#2158).
 * 200 means the cell applied it. 202 means the wait expired first: the
 * publication is signed but not yet acknowledged, so `activated` is false.
 * A rejected ACK is a 409 and fails here like every other status.
 *
 * Accepting 202 is only safe because callers then wait for the returned
 * revision to reach APPLIED and check what ingress serves.
 */
export async function activateVersion(api, workerPath, versionId) {
  const response = await api('POST', workerPath + '/versions/' + versionId + '/activate', {})
  assert.ok(
    [200, 202].includes(response.status),
    `activate ${versionId} -> ${response.status}: ${JSON.stringify(response.body?.error ?? response.body)}`
  )
  const result = response.body.data
  assert.equal(result.versionId, versionId)
  assert.ok(Number.isInteger(result.revision), 'activation must sign a publication')
  if (response.status === 202) assert.equal(result.activated, false)
  return result
}
