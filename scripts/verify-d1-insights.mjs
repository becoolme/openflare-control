import assert from 'node:assert/strict'

/**
 * D1 Query Insights end-to-end — the only coverage of the full chain:
 * signed desired state (`queryInsights` on the binding) -> cell report
 * renewal -> of-sql shape capture -> stats collection -> cell report ->
 * plane ingestion -> insights API. The unit tests on both sides inject
 * synthetic payloads at their own boundary, so they cannot catch a wire
 * join regression (key rename, nesting drift, renewal never requested);
 * a failure anywhere in the chain silently disables the feature, which is
 * exactly what this lane exists to notice.
 *
 * Capture renewal propagates only through bindings in active desired
 * state, so the database is bound to a live worker. Two attribution paths
 * are exercised: worker binding traffic (`worker` source) and the console
 * query op channel (`console` source).
 *
 * The privacy invariant is asserted end-to-end: a canary literal embedded
 * inline in executed SQL must never appear anywhere in the insights
 * response — only its literal-free shape may.
 */
export async function verifyD1Insights({ api, waitFor, ingress, cell, team, name }) {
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
      label + ' publication ' + revision,
      180000
    )
  }
  async function opDone(opId, label) {
    const { op } = await data('GET', root + '/ops/' + opId + '?waitMs=30000')
    assert.equal(op.status, 'DONE', `${label}: ${op.error ?? 'not done'}`)
    return op.result
  }
  async function consoleQuery(databaseId, sql, params) {
    const enq = await data('POST', root + '/d1/databases/' + databaseId + '/query', {
      sql,
      ...(params ? { params } : {}),
    })
    await opDone(enq.opId, 'd1 console query')
  }

  const { database } = await data('POST', root + '/d1/databases', {
    teamId: team,
    name: 'ins-' + name,
  })
  const dbId = database.database_id
  await data('POST', root + '/workers', { teamId: team, name })
  const detail = await data('GET', root + '/teams/' + team + '/workers/' + name)
  const host = detail.hostnames.find((h) => h.kind === 'MANAGED').hostname

  // The binding exists only so capture renewal propagates; the worker's own
  // insert traffic additionally covers the 'worker' attribution path.
  const source = `export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    if (url.pathname === '/insert') {
      await env.DB.prepare('INSERT INTO of_e2e_insights (v) VALUES (?)').bind('worker-row').run()
      return new Response('inserted')
    }
    return new Response('insights-worker-ready')
  },
}
`
  const deployed = await data(
    'POST',
    root + '/teams/' + team + '/workers/' + name + '/deploy-source',
    {
      compatibilityDate: '2025-04-01',
      modules: [{ name: 'main.js', type: 'esModule', text: source }],
      bindings: [
        {
          name: 'DB',
          type: 'D1',
          resourceId: dbId,
          permissionRead: true,
          permissionWrite: true,
        },
      ],
    }
  )
  await applied(deployed.revision, 'insights worker deploy')

  // Enable capture; the response revision is the signed desired publication
  // carrying queryInsights on the binding — await its application before
  // expecting any renewal.
  const toggle = await data('PUT', root + '/d1/databases/' + dbId + '/insights/settings', {
    enabled: true,
  })
  assert.equal(toggle.enabled, true)
  assert.equal(toggle.propagation, 'signed-desired', 'all-in-one signing must be configured')
  await applied(toggle.revision, 'insights enable')

  await waitFor(
    async () => {
      const r = await ingress(host)
      return r.status === 200 && r.body === 'insights-worker-ready'
    },
    'insights worker ingress ready',
    120000
  )

  await consoleQuery(dbId, 'CREATE TABLE IF NOT EXISTS of_e2e_insights (v TEXT)')

  // The literal never rides a bound parameter: it sits inline in the
  // statement text, so only correct fingerprinting keeps it out of the
  // control plane.
  const canary = 'canary-' + name + '-' + Math.random().toString(36).slice(2, 8)

  // Capture is armed only once a report tick has renewed it inside the
  // signed window (desired pull <= 10s + report interval <= 30s), and the
  // first non-empty export rides the following tick. Rather than guessing
  // the arming instant, execute both query paths every iteration and check
  // the API — early rounds may legitimately land before the first renewal.
  const insightsPath = root + '/d1/databases/' + dbId + '/insights?window=1h'
  const found = await waitFor(
    async () => {
      await ingress(host, '/insert').catch(() => ({ status: 0 }))
      await consoleQuery(dbId, `INSERT INTO of_e2e_insights (v) VALUES ('${canary}')`).catch(
        () => {}
      )
      const insights = await data('GET', insightsPath)
      const rows = (insights.queries ?? []).filter((row) =>
        /insert into of_e2e_insights/i.test(row.shape)
      )
      const sources = new Set(rows.map((row) => row.source))
      return sources.has('worker') && sources.has('console') && { insights, rows }
    },
    'query insights visible with worker+console attribution',
    300000,
    12000
  )

  const { insights, rows } = found
  assert.equal(insights.enabled, true)

  // Literal-free privacy, end-to-end: the canary exists nowhere in the
  // response — not in shape text, not in metadata — while every captured
  // insert shape carries the `?` redaction.
  const serialized = JSON.stringify(insights)
  assert.ok(!serialized.includes(canary), 'insights response must never contain the inline literal')
  for (const row of rows) {
    assert.match(row.shape, /values \(\?\)/i, `shape must redact literals: ${row.shape}`)
    assert.ok(row.count >= 1, 'shape must carry a positive execution count')
    assert.ok(typeof row.queryHash === 'string' && row.queryHash.length > 0)
  }

  // The settings read-model agrees with the toggle and reporting is fresh.
  assert.ok(insights.lastIngestedAt !== null, 'freshness metadata must accompany ingested buckets')
}
