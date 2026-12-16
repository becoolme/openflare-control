import assert from 'node:assert/strict'

/**
 * R2 public-bucket data-plane proof.
 *
 * Public access is served by a plane-synthesized system Worker with a
 * read-only R2 binding and a managed hostname, so the proof must cross the
 * whole chain: bucket row + public toggle -> system Worker/version +
 * hostname claim -> signed desired -> workerd ingress -> R2 binding ->
 * bundled object store. A control-plane-only test cannot distinguish a
 * working public route from a worker row that never became active.
 *
 * One exact object is enough. The assertions are:
 *  - enabling public access assigns a managed hostname and the object is
 *    served byte-exact with its content type;
 *  - GET/HEAD are allowed, POST is a typed 405 with an Allow header;
 *  - a missing key is a 404, not an empty 200;
 *  - disabling public access stops serving the object (no stale active
 *    version keeps the route alive).
 */
export async function verifyR2Public({ api, waitFor, ingress, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  async function data(method, url, body) {
    const response = await api(method, url, body)
    assert.ok([200, 201, 202, 204].includes(response.status), JSON.stringify(response.body?.error))
    return response.body?.data
  }
  async function op(bucket, kind, payload) {
    const created = await data('POST', `${root}/r2/buckets/${bucket}/ops`, { kind, payload })
    const result = await waitFor(
      async () => {
        const current = await data('GET', `${root}/ops/${created.opId}?waitMs=30000`)
        return current.op.status === 'DONE' ? current.op : false
      },
      `${bucket} ${kind}`,
      60000
    )
    return result.result
  }
  const bucket = `pub-${name}`.toLowerCase()
  const objectKey = 'public-proof.txt'
  const objectBody = `public-r2-${name}-${Date.now()}`

  await data('POST', `${root}/r2/buckets`, { teamId: team, bucketName: bucket })
  await op(bucket, 'R2_PUT', {
    key: objectKey,
    body: objectBody,
    contentType: 'text/plain',
  })
  const stored = await op(bucket, 'R2_GET', { key: objectKey })
  assert.equal(stored.found, true, 'object must be stored before public access is enabled')

  await data('PUT', `${root}/r2/buckets/${bucket}/public-access`, { enabled: true })
  const mount = await waitFor(
    async () => {
      const list = await data('GET', `${root}/r2/buckets?teamId=${encodeURIComponent(team)}`)
      const found = list.buckets.find((item) => item.bucket_name === bucket)
      return found?.public_access && found.domains?.length ? found : false
    },
    `${bucket} public hostname`,
    120000
  )
  const host = mount.domains[0]
  assert.ok(host, 'public bucket must receive a managed hostname')

  const served = await waitFor(
    async () => {
      const response = await ingress(host, '/' + encodeURIComponent(objectKey))
      return response.status === 200 && response.body === objectBody ? response : false
    },
    `${host} serving the object`,
    120000
  )
  assert.equal(served.headers['content-type'], 'text/plain', 'content type must survive the route')

  const head = await ingress(host, '/' + encodeURIComponent(objectKey), { method: 'HEAD' })
  assert.equal(head.status, 200, 'HEAD must be served')

  const blocked = await ingress(host, '/' + encodeURIComponent(objectKey), { method: 'POST' })
  assert.equal(blocked.status, 405, 'public R2 is GET/HEAD only')
  assert.match(blocked.headers.allow ?? '', /GET/, '405 must advertise the allowed methods')

  const missing = await ingress(host, '/no-such-key')
  assert.equal(missing.status, 404, 'missing key must be 404, never an empty 200')

  await data('PUT', `${root}/r2/buckets/${bucket}/public-access`, { enabled: false })
  await waitFor(
    async () => {
      const response = await ingress(host, '/' + encodeURIComponent(objectKey))
      return response.status !== 200 ? response : false
    },
    `${host} stops serving after disable`,
    120000
  )
  console.log(
    'ok r2-public: ' + bucket + ' served ' + objectBody.length + ' bytes only while enabled'
  )
}
