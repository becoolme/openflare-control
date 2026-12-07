import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

const METHODS = [
  ['log', 'log'],
  ['warn', 'warn'],
  ['error', 'error'],
]

/**
 * Real worker-console log pipeline proof:
 *
 * tenant workerd console.{log,warn,error}
 *   -> platform per-worker tail worker
 *   -> of-host authenticated bounded log hub
 *   -> cell-controller drain/push
 *   -> plane_logs ingest
 *   -> management log retrieval API.
 *
 * The pipeline is deliberately best-effort under pressure: the host ring is
 * bounded, per-worker rate limits can drop records, and a long control-plane
 * outage can evict old records before they ship. None of those loss modes
 * applies to this low-volume smoke, so the honest convergence assertion is
 * strict: three distinct exact nonce lines from each worker must ALL arrive.
 * Retrying a read cannot make a missing line pass vacuously.
 *
 * Ordering is asserted only where the pipeline defines it: records emitted
 * by one invocation enter the host as one ordered batch, so their per-pod
 * sequence numbers must strictly increase in console call order. Cross-worker
 * ordering is intentionally not asserted (tail delivery is asynchronous).
 */
export async function verifyWorkerLogs({ api, waitFor, ingress, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  async function data(method, url, body) {
    const response = await api(method, url, body)
    assert.ok([200, 201, 202].includes(response.status), JSON.stringify(response.body?.error))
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

  const nonce = randomBytes(8).toString('hex')
  const teamB = team + '-lg'
  await data('POST', '/api/v1/teams', { teamId: teamB, name: 'E2E logs isolation' })

  const fixtures = [
    { teamId: team, workerName: name + '-a', tag: 'A' },
    { teamId: teamB, workerName: name + '-b', tag: 'B' },
  ].map((fixture) => ({
    ...fixture,
    workerId: fixture.teamId + ':' + fixture.workerName,
    lines: METHODS.map(([method, level]) => ({
      method,
      level,
      message: 'OFLOG_' + nonce + '_' + fixture.tag + '_' + method.toUpperCase(),
    })),
  }))

  async function deployFixture(fixture) {
    const path = root + '/teams/' + fixture.teamId + '/workers/' + fixture.workerName
    await data('POST', root + '/workers', { teamId: fixture.teamId, name: fixture.workerName })
    const detail = await data('GET', path)
    const host = detail.hostnames.find((h) => h.kind === 'MANAGED')?.hostname
    assert.ok(host, 'managed hostname missing for ' + fixture.workerId)

    const messages = fixture.lines.map((line) => line.message)
    const source = `const LINES = ${JSON.stringify(messages)}
export default {
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/emit') {
      console.log(LINES[0])
      console.warn(LINES[1])
      console.error(LINES[2])
      return new Response('emitted:' + LINES[0])
    }
    return new Response('logs-ready')
  },
}
`
    const deployed = await data('POST', path + '/deploy-source', {
      compatibilityDate: '2025-04-01',
      modules: [{ name: 'main.js', type: 'esModule', text: source }],
      observability: {
        enabled: true,
        logsEnabled: true,
        invocationLogs: true,
        headSamplingRatePpm: 1000000,
      },
    })
    await applied(deployed.revision, fixture.workerId)
    return { ...fixture, host }
  }

  const deployed = []
  for (const fixture of fixtures) deployed.push(await deployFixture(fixture))

  for (const fixture of deployed) {
    await waitFor(
      async () => {
        const ready = await ingress(fixture.host)
        return ready.status === 200 && ready.body === 'logs-ready'
      },
      fixture.workerId + ' ingress ready',
      120000
    )
    const emitted = await ingress(fixture.host, '/emit')
    assert.equal(emitted.status, 200, fixture.workerId + ' emit status')
    assert.equal(emitted.body, 'emitted:' + fixture.lines[0].message)
  }

  async function stream(workerId) {
    const page = await data(
      'GET',
      root + '/logs?workerId=' + encodeURIComponent(workerId) + '&limit=1000&afterId=0'
    )
    return page.logs
  }
  const exactSet = (records, fixture) =>
    fixture.lines.map((line) =>
      records.filter(
        (record) =>
          record.workerId === fixture.workerId &&
          record.kind === 'log' &&
          record.level === line.level &&
          record.message === line.message
      )
    )

  const converged = await waitFor(
    async () => {
      const streams = await Promise.all(deployed.map((fixture) => stream(fixture.workerId)))
      const matches = streams.map((records, index) => exactSet(records, deployed[index]))
      return matches.every((byLine) => byLine.every((records) => records.length > 0))
        ? { streams, matches }
        : false
    },
    'exact console log/warn/error nonce convergence',
    90000,
    1000
  )

  for (const [index, fixture] of deployed.entries()) {
    const firsts = converged.matches[index].map((records) => records[0])
    for (const [lineIndex, line] of fixture.lines.entries()) {
      const record = firsts[lineIndex]
      assert.equal(record.message, line.message, 'exact log message must survive unchanged')
      assert.equal(record.truncated, false, 'short nonce lines must not be truncated')
    }
    assert.ok(
      firsts[0].seq < firsts[1].seq && firsts[1].seq < firsts[2].seq,
      fixture.workerId +
        ' console call order must be preserved by sequence: ' +
        firsts.map((record) => record.seq).join(',')
    )
  }

  // Absence assertions need a settling window too: the shipper ticks every
  // two seconds, so one extra window after positive convergence keeps the
  // negative control from passing merely because a misattributed copy was
  // still in flight. Absence can never be proven for all future time; this
  // window covers the pipeline's normal asynchronous delivery boundary.
  await new Promise((resolve) => setTimeout(resolve, 4500))
  const isolatedStreams = await Promise.all(deployed.map((fixture) => stream(fixture.workerId)))
  const [a, b] = deployed
  const aMessages = new Set(a.lines.map((line) => line.message))
  const bMessages = new Set(b.lines.map((line) => line.message))
  assert.ok(
    !isolatedStreams[1].some((record) => aMessages.has(record.message)),
    'tenant isolation negative control: worker A lines appeared in worker B stream'
  )
  assert.ok(
    !isolatedStreams[0].some((record) => bMessages.has(record.message)),
    'tenant isolation negative control: worker B lines appeared in worker A stream'
  )

  console.log(
    'ok logs: nonce ' +
      nonce +
      ' exact console.log/warn/error lines reached the plane API in order; isolated tenant streams clean'
  )
}
