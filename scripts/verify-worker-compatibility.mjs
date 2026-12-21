import assert from 'node:assert/strict'
import { activateVersion } from './lib/activate-version.mjs'

/** Change a single workerd flag while keeping the source and compatibility date identical. */
export async function verifyWorkerCompatibility({ api, waitFor, ingress, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  const path = root + '/teams/' + team + '/workers/' + name
  async function data(method, url, body) {
    const response = await api(method, url, body)
    assert.ok(
      [200, 201].includes(response.status),
      `${method} ${url} -> ${response.status}: ${JSON.stringify(response.body?.error ?? response.body)}`
    )
    return response.body.data
  }
  const policy = await data('GET', '/api/v1/worker-compatibility')
  await data('POST', root + '/workers', { teamId: team, name })
  const { hostnames } = await data('GET', path)
  const host = hostnames.find((h) => h.kind === 'MANAGED').hostname
  const modules = [
    {
      name: 'main.js',
      type: 'esModule',
      text: 'export default { fetch() { return new Response(typeof globalThis.navigator) } }',
    },
  ]
  async function serves(revision, expected) {
    await waitFor(
      async () =>
        (await data('GET', root + '/publications/' + revision)).publication.ackStatus === 'APPLIED',
      'compatibility revision ' + revision,
      180000
    )
    await waitFor(
      async () => {
        const response = await ingress(host)
        return response.status === 200 && response.body === expected
      },
      'navigator is ' + expected,
      120000
    )
  }
  const first = await data('POST', path + '/deploy-source', {
    modules,
    compatibilityDate: policy.maxDate,
    compatibilityFlags: [],
  })
  await serves(first.revision, 'object')
  const stage = {
    baseVersionId: first.version.versionId,
    modules,
    activate: false,
    publish: false,
  }
  const invalid = await api('POST', path + '/deploy-source', {
    ...stage,
    compatibilityFlags: ['global_navigator', 'no_global_navigator'],
  })
  assert.equal(invalid.status, 422)
  assert.equal(invalid.body.error.code, 'COMPAT_FLAG_CONFLICT')
  const next = await data('POST', path + '/deploy-source', {
    ...stage,
    compatibilityFlags: ['no_global_navigator'],
  })
  assert.equal(next.revision, null)
  await serves(first.revision, 'object')
  async function activate(versionId) {
    return (await activateVersion(api, path, versionId)).revision
  }
  await serves(await activate(next.version.versionId), 'undefined')
  await serves(await activate(first.version.versionId), 'object')
}
