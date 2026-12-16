import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

const CONFIGURED_SCHEDULE_ID = 'feb31'
const CONFIGURED_EXPRESSION = '0 0 31 2 *'
const ADHOC_EXPRESSION = '30 0 31 2 *'

/**
 * Manual cron "Run now" end-to-end proof. The plane API only enqueues a
 * CRON_RUN cell op, so the assertions deliberately continue through the real
 * runtime chain instead of stopping at the op row:
 *
 *   Run now API -> plane_cell_ops -> cell-controller CRON_RUN executor ->
 *   of-host /v1/cron/trigger -> facade-cron -> tenant scheduled() -> KV proof
 *   and kind=cron tail records -> plane log retrieval API.
 *
 * The ad hoc expression run happens on the first active version, which has
 * zero configured triggers. That is the regression boundary of the runtime
 * facade: sock-cron-<workerId> must exist for every active worker, not only
 * for workers whose desired state already carries crons. The worker is then
 * redeployed with one valid-but-impossible automatic schedule (Feb 31)
 * and the same proof runs through its scheduleId selector. Neither expression
 * can ever fire automatically, so every observed invocation is caused by
 * exactly one manual request.
 */
export async function verifyCronRun({ api, waitFor, ingress, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  const path = root + '/teams/' + team + '/workers/' + name
  const workerId = team + ':' + name
  const nonce = randomBytes(8).toString('hex')

  async function data(method, url, body) {
    const response = await api(method, url, body)
    assert.ok(
      [200, 201, 202].includes(response.status),
      method + ' ' + url + ': ' + JSON.stringify(response.body?.error ?? response.body)
    )
    return response.body.data
  }
  async function applied(revision, label) {
    await waitFor(
      async () =>
        (await data('GET', root + '/publications/' + revision)).publication.ackStatus === 'APPLIED',
      label + ' revision ' + revision,
      180000
    )
  }

  const cellInfo = await data('GET', root)
  for (const capability of ['cron', 'kv']) {
    assert.equal(
      cellInfo.capabilities?.[capability],
      true,
      `all-in-one cell must report ${capability} capability`
    )
  }

  await data('POST', root + '/workers', { teamId: team, name })
  const detail = await data('GET', path)
  const host = detail.hostnames.find((h) => h.kind === 'MANAGED')?.hostname
  assert.ok(host, 'managed hostname missing for ' + workerId)
  const { namespace } = await data('POST', root + '/kv/namespaces', {
    teamId: team,
    title: 'cronrun-' + name,
  })

  // Each scheduled() execution writes a unique key before logging. A duplicated
  // execution therefore cannot hide behind a last-write-wins counter, even if
  // the two attempts race. The fetch side only lists keys; the value is not
  // needed for the count proof.
  const source = `const NONCE = ${JSON.stringify(nonce)}
export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    if (url.pathname === '/events') {
      const cron = url.searchParams.get('cron') || ''
      const listed = await env.CRON_OUT.list({ prefix: 'run|' + cron + '|' })
      return Response.json({ keys: listed.keys.map((entry) => entry.name) })
    }
    return new Response('cron-run-ready')
  },
  async scheduled(event, env) {
    const key = 'run|' + event.cron + '|' + String(event.scheduledTime) + '|' + crypto.randomUUID()
    await env.CRON_OUT.put(key, '1')
    console.log('manual-cron-invoked', NONCE, event.cron, event.scheduledTime)
  },
}
`

  async function deploy(crons, label) {
    const deployed = await data('POST', path + '/deploy-source', {
      compatibilityDate: '2025-04-01',
      modules: [{ name: 'main.js', type: 'esModule', text: source }],
      bindings: [
        {
          name: 'CRON_OUT',
          type: 'KV',
          resourceId: namespace.namespace_id,
          permissionRead: true,
          permissionWrite: true,
        },
      ],
      crons,
      observability: {
        enabled: true,
        logsEnabled: true,
        invocationLogs: true,
        headSamplingRatePpm: 1000000,
      },
    })
    await applied(deployed.revision, label)
  }

  async function eventKeys(cron) {
    const response = await ingress(host, '/events?cron=' + encodeURIComponent(cron))
    if (response.status !== 200) return null
    try {
      return JSON.parse(response.body).keys
    } catch {
      return null
    }
  }

  async function cronLogs() {
    const page = await data(
      'GET',
      root + '/logs?workerId=' + encodeURIComponent(workerId) + '&kind=cron&limit=1000&afterId=0'
    )
    return page.logs
  }

  async function terminalCronRun(body, expectedCron, label) {
    const started = await data('POST', path + '/cron/run', body)
    assert.equal(started.channel, 'cell')
    assert.equal(typeof started.opId, 'string')

    const op = await waitFor(
      async () => {
        const current = await data('GET', root + '/ops/' + started.opId + '?waitMs=30000')
        return current.op.status === 'PENDING' ? false : current.op
      },
      label + ' CRON_RUN terminal state',
      120000,
      1000
    )
    assert.equal(op.kind, 'CRON_RUN')
    assert.equal(op.workerId, workerId)
    assert.equal(op.status, 'DONE', label + ': ' + (op.error ?? 'op did not finish DONE'))
    assert.equal(op.result?.delivered, true)
    assert.equal(op.result?.outcome, 'ok')
    assert.equal(op.result?.cron, expectedCron)
    assert.equal(typeof op.result?.scheduledTime, 'string')
    const scheduledMs = Date.parse(op.result.scheduledTime)
    assert.ok(Number.isFinite(scheduledMs), label + ' scheduledTime must be an RFC3339 timestamp')

    const expectedMessage = 'cron ' + expectedCron + ' scheduled ' + op.result.scheduledTime
    const invocationMessage =
      'manual-cron-invoked ' + nonce + ' ' + expectedCron + ' ' + scheduledMs
    const keyPrefix = 'run|' + expectedCron + '|' + String(scheduledMs) + '|'

    const events = await waitFor(
      async () => {
        const keys = await eventKeys(expectedCron)
        if (!Array.isArray(keys)) return false
        const exact = keys.filter((key) => key.startsWith(keyPrefix))
        return exact.length > 0 ? { keys, exact } : false
      },
      label + ' scheduled() KV evidence',
      90000,
      1000
    )
    assert.equal(events.exact.length, 1, label + ' must invoke scheduled() exactly once')
    assert.equal(
      events.keys.length,
      1,
      label + ' must not observe any sibling invocation for its expression'
    )

    const logs = await waitFor(
      async () => {
        const records = await cronLogs()
        const closing = records.filter(
          (record) =>
            record.kind === 'cron' && record.message === expectedMessage && record.outcome === 'ok'
        )
        const invocation = records.filter(
          (record) => record.kind === 'cron' && record.message === invocationMessage
        )
        return closing.length > 0 && invocation.length > 0
          ? { records, closing, invocation }
          : false
      },
      label + ' kind=cron log evidence',
      90000,
      1000
    )
    assert.equal(logs.closing.length, 1, label + ' cron events API row must appear exactly once')
    assert.equal(logs.invocation.length, 1, label + ' handler log must appear exactly once')

    return {
      cron: expectedCron,
      keyPrefix,
      closingMessage: expectedMessage,
      invocationMessage,
    }
  }

  async function exactOnceAfterSettling(proofs) {
    // The log shipper ticks asynchronously. Positive convergence alone cannot
    // distinguish exactly-once from a duplicate still in flight, so re-read
    // both evidence surfaces after one normal shipping window.
    await new Promise((resolve) => setTimeout(resolve, 4500))
    for (const proof of proofs) {
      const keys = await eventKeys(proof.cron)
      assert.ok(Array.isArray(keys), 'events endpoint must stay readable for ' + proof.cron)
      assert.equal(
        keys.filter((key) => key.startsWith(proof.keyPrefix)).length,
        1,
        proof.cron + ' duplicate scheduled() execution appeared after settling'
      )
      assert.equal(keys.length, 1, proof.cron + ' sibling cron execution appeared after settling')

      const records = await cronLogs()
      assert.equal(
        records.filter(
          (record) => record.kind === 'cron' && record.message === proof.closingMessage
        ).length,
        1,
        proof.cron + ' duplicate cron-events row appeared after settling'
      )
      assert.equal(
        records.filter(
          (record) => record.kind === 'cron' && record.message === proof.invocationMessage
        ).length,
        1,
        proof.cron + ' duplicate handler log appeared after settling'
      )
    }
  }

  // Version 1 deliberately has no configured triggers: the ad hoc manual run
  // proves the unconditional cron facade on a zero-cron active version.
  await deploy([], 'zero-cron manual-run version')
  await waitFor(
    async () => {
      const ready = await ingress(host)
      return ready.status === 200 && ready.body === 'cron-run-ready'
    },
    'cron-run worker ingress ready',
    120000
  )
  const proofs = []
  proofs.push(
    await terminalCronRun({ expression: ADHOC_EXPRESSION }, ADHOC_EXPRESSION, 'adhoc expression')
  )

  // Version 2 adds a configured trigger whose valid-but-impossible date can
  // never fire automatically. The scheduleId selector must resolve that exact active
  // version trigger, while unknown ids stay a plane-side 404 and never mint an
  // op.
  await deploy(
    [{ scheduleId: CONFIGURED_SCHEDULE_ID, expression: CONFIGURED_EXPRESSION }],
    'configured-schedule manual-run version'
  )
  const unknown = await api('POST', path + '/cron/run', { scheduleId: 'not-configured' })
  assert.equal(
    unknown.status,
    404,
    'unknown scheduleId must be rejected: ' + JSON.stringify(unknown.body)
  )
  proofs.push(
    await terminalCronRun(
      { scheduleId: CONFIGURED_SCHEDULE_ID },
      CONFIGURED_EXPRESSION,
      'configured scheduleId'
    )
  )

  await exactOnceAfterSettling(proofs)

  console.log(
    'ok cron-run: adhoc expression on a zero-cron version and configured scheduleId each executed scheduled() exactly once; kind=cron events/logs exact; unknown scheduleId rejected'
  )
}
