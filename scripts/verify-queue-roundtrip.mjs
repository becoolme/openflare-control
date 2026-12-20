import assert from 'node:assert/strict'

/**
 * Smallest honest queue data-plane roundtrip: the same worker produces into
 * its QUEUE binding and consumes the queue; the consumer records each message
 * into KV, which is read back through ordinary ingress. A second message is
 * produced through the admin API so the QUEUE_SEND cell-op path is covered too.
 * When the caller supplies `queueStorageExists`, an undelivered admin message
 * is followed by DELETE and the queue's removal is checked in the cell's own
 * local store, not only in the op result.
 */
export async function verifyQueueRoundtrip({
  api,
  waitFor,
  ingress,
  cell,
  team,
  name,
  queueStorageExists,
}) {
  const root = '/api/v1/cells/' + cell
  const path = root + '/teams/' + team + '/workers/' + name
  async function data(method, url, body) {
    const response = await api(method, url, body)
    assert.ok([200, 201, 202].includes(response.status), JSON.stringify(response.body?.error))
    return response.body.data
  }
  async function applied(revision) {
    await waitFor(
      async () =>
        (await data('GET', root + '/publications/' + revision)).publication.ackStatus === 'APPLIED',
      'queue revision ' + revision,
      180000
    )
  }
  async function opDone(opId, label) {
    const { op } = await data('GET', root + '/ops/' + opId + '?waitMs=30000')
    assert.equal(op.status, 'DONE', `${label}: ${op.error ?? 'not done'}`)
    return op.result
  }

  // The all-in-one cell wires [d1sql], the queue dispatcher and kvrocks.
  // Assert the reported bits before deployment so a wiring regression fails
  // here with the capability name instead of as an opaque publish rejection.
  const cellInfo = await data('GET', root)
  for (const capability of ['queue', 'd1', 'kv']) {
    assert.equal(
      cellInfo.capabilities?.[capability],
      true,
      `all-in-one cell must report ${capability} capability`
    )
  }

  const queueName = 'jobs-' + name
  const { queue } = await data('POST', root + '/queues', { teamId: team, name: queueName })
  const { namespace } = await data('POST', root + '/kv/namespaces', {
    teamId: team,
    title: 'out-' + name,
  })
  await data('POST', root + '/workers', { teamId: team, name })
  const detail = await data('GET', path)
  const host = detail.hostnames.find((h) => h.kind === 'MANAGED').hostname

  const source = `const textOf = (value) => typeof value === 'string' ? value : JSON.stringify(value)
export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    if (url.pathname.startsWith('/produce/')) {
      const body = decodeURIComponent(url.pathname.slice('/produce/'.length))
      await env.Q.send(body)
      return new Response('sent:' + body)
    }
    if (url.pathname.startsWith('/consumed/')) {
      const body = decodeURIComponent(url.pathname.slice('/consumed/'.length))
      const seen = await env.OUT.get('consumed:' + body)
      return new Response(seen ?? 'missing', { status: seen ? 200 : 404 })
    }
    return new Response('queue-worker-ready')
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
      const body = textOf(message.body)
      await env.OUT.put('consumed:' + body, JSON.stringify({
        id: message.id,
        attempts: message.attempts,
        body,
      }))
    }
    batch.ackAll()
  },
}
`

  const deployed = await data('POST', path + '/deploy-source', {
    compatibilityDate: '2025-04-01',
    modules: [{ name: 'main.js', type: 'esModule', text: source }],
    bindings: [
      {
        name: 'OUT',
        type: 'KV',
        resourceId: namespace.namespaceId,
        permissionRead: true,
        permissionWrite: true,
      },
      {
        name: 'Q',
        type: 'QUEUE',
        resourceId: queue.queue_id,
        permissionRead: true,
        permissionWrite: true,
      },
    ],
    queueConsumers: [
      {
        queueId: queue.queue_id,
        queueName,
        maxBatchSize: 1,
        maxBatchTimeoutMs: 0,
        maxRetries: 2,
        retryDelaySeconds: 0,
        maxConcurrency: 1,
      },
    ],
  })
  await applied(deployed.revision)

  await waitFor(
    async () => {
      const r = await ingress(host)
      return r.status === 200 && r.body === 'queue-worker-ready'
    },
    'queue worker ingress ready',
    120000
  )

  const expectConsumed = async (body) =>
    waitFor(
      async () => {
        const r = await ingress(host, '/consumed/' + encodeURIComponent(body))
        if (r.status !== 200) return false
        const seen = JSON.parse(r.body)
        return seen.body === body && typeof seen.id === 'string' && seen.id.length > 0
      },
      'queue consumed ' + body,
      120000
    )

  // Producer binding: workerd -> facade-queue -> of-provider -> of-sql,
  // then dispatcher -> facade-qconsumer -> the same worker's queue handler.
  const workerBody = 'worker-produced-' + name
  const produced = await ingress(host, '/produce/' + encodeURIComponent(workerBody))
  assert.equal(produced.status, 200)
  assert.equal(produced.body, 'sent:' + workerBody)
  await expectConsumed(workerBody)

  // Admin publication: plane row -> QUEUE_SEND op -> cell executor -> of-sql,
  // consumed by the same live worker. Deterministic op/message ids make this
  // safe if the op channel re-delivers.
  const adminBody = 'admin-produced-' + name
  const publish = await data('POST', root + '/queues/' + queue.queue_id + '/messages', {
    messages: [{ body: adminBody, contentType: 'text' }],
  })
  assert.equal(publish.channel, 'cell')
  assert.equal(publish.messages, 1)
  assert.deepEqual(await opDone(publish.opId, 'QUEUE_SEND'), { sent: 1 })
  await expectConsumed(adminBody)

  const stats = await data('GET', root + '/queues/' + queue.queue_id + '/stats')
  assert.equal(stats.consumers, 1, 'active consumer must be visible in queue stats')

  if (queueStorageExists) {
    // A queue with an undelivered admin-published message, but no binding or
    // consumer, so DELETE is allowed. The cell's own local store is checked:
    // a DONE op is not accepted as proof that the queue directory went away.
    const doomed = await data('POST', root + '/queues', {
      teamId: team,
      name: 'drop-' + name,
    })
    const doomedId = doomed.queue.queue_id
    const pending = await data('POST', root + '/queues/' + doomedId + '/messages', {
      messages: [{ body: 'undelivered-' + name, contentType: 'text' }],
    })
    assert.deepEqual(await opDone(pending.opId, 'QUEUE_SEND before DROP'), { sent: 1 })
    assert.equal(
      await queueStorageExists(doomedId),
      true,
      'queue storage must exist after enqueueing a message'
    )

    const drop = await data('DELETE', root + '/queues/' + doomedId)
    assert.equal(drop.status, 'PURGE_PENDING')
    assert.deepEqual(await opDone(drop.opId, 'queue DROP'), {
      success: true,
      dropped: true,
    })
    await waitFor(
      async () => !(await queueStorageExists(doomedId)),
      'queue storage removed after DROP',
      30000
    )
  }
}
