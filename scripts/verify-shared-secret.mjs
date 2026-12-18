import assert from 'node:assert/strict'

/** Rotate one team secret used by two independently deployed Workers. */
export async function verifySharedSecret({ api, waitFor, ingress, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  const group = root + '/teams/' + team
  const secretPath = group + '/secrets-store/default/' + name
  async function data(method, path, body) {
    const r = await api(method, path, body)
    assert.ok([200, 201].includes(r.status), JSON.stringify(r.body?.error))
    return r.body.data
  }
  /** @type {{ name: string, local: string, path: string, host: string, versionId?: string }[]} */
  const readers = []
  for (const suffix of ['a', 'b']) {
    const worker = name + '-' + suffix
    await data('POST', root + '/workers', { teamId: team, name: worker })
    const path = group + '/workers/' + worker
    const { hostnames } = await data('GET', path)
    readers.push({
      name: worker,
      local: suffix,
      path,
      host: hostnames.find((h) => h.kind === 'MANAGED').hostname,
    })
  }
  await data('PUT', secretPath, { value: 'synthetic-before' })
  const binding = {
    type: 'SECRETS_STORE',
    name: 'KEY',
    storeId: 'default',
    secretName: name,
    resourceId: 'default:' + name,
    permissionRead: true,
    permissionWrite: false,
  }
  const source = `export default {async fetch(req,env){
    const value=await env.KEY.get()
    if (env.PRIVATE_KEY !== 'fixture-' + env.ALIAS || env.ALIAS !== env.LABEL) return new Response('inconsistent local settings', {status:500})
    return new Response(env.LABEL + '/' + (value==='synthetic-before'?'original':value==='synthetic-after'?'rotated':'unexpected'))
  }}`
  for (const reader of readers) {
    await data('PUT', reader.path + '/secrets/PRIVATE_KEY', { value: 'fixture-' + reader.local })
    const deployment = await data('POST', reader.path + '/deploy-source', {
      modules: [{ name: 'main.js', type: 'esModule', text: source }],
      vars: { LABEL: reader.local },
      bindings: [
        binding,
        {
          name: 'ALIAS',
          type: 'VAR',
          resourceId: 'LABEL',
          permissionRead: true,
          permissionWrite: false,
        },
      ],
    })
    reader.versionId = deployment.version.versionId
    await waitFor(
      async () =>
        (await data('GET', root + '/publications/' + deployment.revision)).publication.ackStatus ===
        'APPLIED',
      'shared secret deployment',
      180000
    )
  }
  async function serves(expected) {
    await waitFor(
      async () => {
        const results = await Promise.all(readers.map((reader) => ingress(reader.host)))
        return results.every(
          (r, i) => r.status === 200 && r.body === readers[i].local + '/' + expected
        )
      },
      'shared secret readers: ' + expected,
      120000
    )
  }
  await serves('original')
  const before = await data('GET', secretPath + '/references')
  assert.deepEqual(
    before.workers.map((w) => [w.name, w.cellId, w.selected]),
    readers.map((r) => [r.name, cell, true])
  )
  const after = await data('PUT', secretPath, { value: 'synthetic-after' })
  assert.notEqual(after.etag, before.etag)
  await serves('rotated')
  const changed = readers[0]
  changed.local = 'edited'
  await data('PUT', changed.path + '/vars/LABEL', { value: changed.local })
  await data('PUT', changed.path + '/secrets/PRIVATE_KEY', { value: 'fixture-' + changed.local })
  await serves('rotated')
  for (const reader of readers) {
    assert.equal((await data('GET', reader.path)).worker.activeVersionId, reader.versionId)
  }
}
