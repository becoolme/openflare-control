import assert from 'node:assert/strict'
import { probePublicationConverged } from './lib/publication-convergence.mjs'

/** Check the actual binding values across a staged edit, publication, and rollback. */
export async function verifyJsonBindings({ api, waitFor, ingress, cell, team, name }) {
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
  // Activation waits a bounded time for the cell ACK. 202 means the
  // publication is signed but not yet acknowledged; `applied` then proves
  // convergence of that exact revision. A rejected ACK is still a 409.
  async function activate(versionId) {
    const response = await api('POST', path + '/versions/' + versionId + '/activate', {})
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
  async function applied(revision) {
    await waitFor(
      () => probePublicationConverged({ data, root, revision }),
      'JSON binding revision ' + revision + ' converged',
      180000
    )
  }
  await data('POST', root + '/workers', { teamId: team, name })
  const { hostnames } = await data('GET', path)
  const host = hostnames.find((h) => h.kind === 'MANAGED').hostname
  const source = `import {Buffer} from 'node:buffer'
export default {fetch(_req,env) {
  return Response.json({metadata:env.META,value:env.OPTIONS, types:[typeof env.OPTIONS,typeof env.OFF,typeof env.ZERO],
    isNull:env.EMPTY===null, flag:env.OFF, number:env.ZERO, text:Buffer.from(env.TEXT).toString('utf8')})
}}`
  const first = await data('POST', path + '/deploy-source', {
    compatibilityDate: '2025-04-01',
    compatibilityFlags: ['nodejs_compat'],
    modules: [{ name: 'main.js', type: 'esModule', text: source }],
    versionMetadata: 'META',
    tag: 'typed-vars',
    vars: { TEXT: 'unchanged' },
  })
  await applied(first.revision)
  async function serves(value) {
    await waitFor(
      async () => {
        const r = await ingress(host)
        if (r.status !== 200) return false
        assert.deepEqual(JSON.parse(r.body), value)
        return true
      },
      'served JSON ' + JSON.stringify(value),
      120000
    )
  }
  const original = {
    metadata: {
      id: first.version.versionId,
      tag: 'typed-vars',
      timestamp: first.version.createdAt,
    },
    types: ['undefined', 'undefined', 'undefined'],
    isNull: false,
    text: 'unchanged',
  }
  await serves(original)
  const request = {
    baseVersionId: first.version.versionId,
    jsonVars: { OPTIONS: { levels: [true, 0, null, '雪'] }, OFF: false, ZERO: 0, EMPTY: null },
  }
  const candidate = await data('POST', path + '/json-vars', { ...request, activate: false })
  assert.equal(candidate.revision, null)
  await serves(original)
  const cellInfo = await data('GET', root)
  if (cellInfo.capabilities?.jsonBindings !== true) {
    for (const [url, body] of [
      [path + '/json-vars', request],
      [path + '/versions/' + candidate.versionId + '/activate', {}],
    ]) {
      const blocked = await api('POST', url, body)
      assert.equal(blocked.status, 409)
      assert.equal(blocked.body.error.code, 'OF_CELL_CAPABILITY_MISSING')
    }
    const current = await data('GET', path)
    assert.equal(current.worker.activeVersionId, first.version.versionId)
    await serves(original)
    const next = await data('POST', path + '/deploy-source', {
      baseVersionId: first.version.versionId,
      modules: [{ name: 'main.js', type: 'esModule', text: source }],
      tag: 'second-release',
    })
    await applied(next.revision)
    await serves({
      ...original,
      metadata: {
        id: next.version.versionId,
        tag: 'second-release',
        timestamp: next.version.createdAt,
      },
    })
    const restored = await activate(first.version.versionId)
    await applied(restored.revision)
    await serves(original)
    return
  }
  const published = await data('POST', path + '/json-vars', request)
  assert.equal(published.versionId, candidate.versionId)
  await applied(published.revision)
  await serves({
    metadata: {
      id: candidate.versionId,
      tag: 'typed-vars',
      timestamp: (await data('GET', path)).versions.find((v) => v.versionId === candidate.versionId)
        .createdAt,
    },
    value: request.jsonVars.OPTIONS,
    types: ['object', 'boolean', 'number'],
    isNull: true,
    flag: false,
    number: 0,
    text: 'unchanged',
  })
  const rollback = await activate(first.version.versionId)
  await applied(rollback.revision)
  await serves(original)
}
