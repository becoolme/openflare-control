import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

/** Verify the complete public catalog → Worker binding → cell op path. */
export async function verifyTemplateRouting({ api, waitFor, ingress, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  const path = root + '/teams/' + team + '/workers/' + name
  async function data(method, url, body) {
    const res = await api(method, url, body)
    assert.ok([200, 201, 202].includes(res.status), JSON.stringify(res.body?.error))
    return res.body.data
  }
  async function applied(revision) {
    await waitFor(
      async () =>
        (await data('GET', root + '/publications/' + revision)).publication.ackStatus === 'APPLIED',
      'template revision ' + revision,
      180000
    )
  }
  const created = await data('POST', root + '/workers', {
    teamId: team,
    name,
    creationKey: randomUUID(),
    template: 'kv-d1',
  })
  const attempt = { attemptId: created.worker.pendingTemplate.attemptId }
  const receipt = await data('POST', path + '/template-deployment', attempt)
  assert.deepEqual(await data('POST', path + '/template-deployment', attempt), receipt)
  await applied(receipt.revision)
  const detail = await data('GET', path)
  const host = detail.hostnames.find((h) => h.kind === 'MANAGED').hostname
  const kv = detail.versions
    .find((v) => v.versionId === receipt.versionId)
    .bindings.find((b) => b.name === 'KV')
  async function kvOp(kind, payload) {
    const { opId } = await data('POST', root + '/kv/namespaces/' + kv.resourceId + '/ops', {
      kind,
      payload,
    })
    const { op } = await data('GET', root + '/ops/' + opId + '?waitMs=30000')
    assert.equal(op.status, 'DONE', op.error)
    return op.result
  }
  await waitFor(
    async () => (await ingress(host, '/notes')).status === 200,
    'template D1 notes',
    120000
  )
  await kvOp('KV_PUT', { key: 'visits', value: '40' })
  const visit = await ingress(host, '/visits')
  assert.equal(visit.status, 200)
  assert.deepEqual(JSON.parse(visit.body), { visits: 41 })
  assert.equal((await kvOp('KV_GET', { key: 'visits' })).value, '41')
  const toggle = async (enabled) => {
    const route = await data('PUT', path + '/default-hostname', { hostname: host, enabled })
    await applied(route.revision)
  }
  await toggle(false)
  await waitFor(
    async () => [404, 421].includes((await ingress(host, '/visits')).status),
    'disabled default route',
    120000
  )
  await toggle(true)
  await waitFor(
    async () => (await ingress(host, '/notes')).status === 200,
    'restored default route',
    120000
  )
  assert.deepEqual(JSON.parse((await ingress(host, '/visits')).body), { visits: 42 })
}
