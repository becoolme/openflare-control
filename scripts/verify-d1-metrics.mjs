import assert from 'node:assert/strict'

/**
 * D1 query-metrics data-plane proof (issue #258's documented verification
 * gap): real synthetic traffic through a tenant worker binding plus the
 * console ops channel, then the plane's stats API must reflect EXACTLY the
 * executed statement mix — proving the whole chain
 * of-sql counters → cell /internal/stats collection → window diffing →
 * cell report → plane ingestion → metrics store → stats API
 * is wired, not just unit-tested at each boundary.
 *
 * Exactness is legitimate here (never ballpark):
 *  - the database is created by this verifier, so every statement ever
 *    executed against it is part of the verifier's own ledger — there is no
 *    background writer on a fresh D1 database (engine-internal pragmas and
 *    the dedup ledger bypass the statement observation path by construction);
 *  - rowsRead counts rows materialized into result sets, which is
 *    deterministic for fixed queries (count(*) always materializes exactly
 *    one row);
 *  - the pipeline carries window deltas the store accumulates losslessly,
 *    so whole-lifetime totals converge to the exact ledger — convergence is
 *    awaited, never assumed, and any OVERSHOOT fails fast because it can
 *    only mean double counting.
 *
 * Negative controls that keep the test non-vacuous:
 *  - before any traffic the stats API must report queries24h === null (the
 *    runtime never observed a statement) — a pipeline that fabricates zeros
 *    or counts control-plane noise fails here;
 *  - the 1h series must carry honest null slots before the first
 *    observation, never fabricated zeros;
 *  - errored statements must appear ONLY in their error class (never in
 *    reads/writes/latency) with the exact split constraint/syntax.
 */

// The traffic ledger, in execution order. Every entry is one statement
// executed exactly once. `reads`/`writes` follow SQLite's readonly verdict
// (DDL is a write); rowsRead is result rows materialized; rowsWritten is
// total_changes. Errors carry no latency sample and no read/write count.
const LEDGER = {
  writes: 1 + 5 + 1 + 1, // CREATE TABLE + 5 INSERTs + 1 UPDATE + 1 DELETE
  reads: 3 + 1 + 1 + 1, // 3 count(*) + 1 point select + 1 verify count + 1 console count
  rowsWritten: 5 + 2 + 1, // 5 inserted + 2 updated + 1 deleted (DDL counts 0)
  rowsRead: 3 + 1 + 1 + 1,
  syntaxErrors: 2,
  constraintErrors: 2,
}
LEDGER.statements = LEDGER.reads + LEDGER.writes
LEDGER.latencyCount = LEDGER.statements

const WORKER_SOURCE = `export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    if (url.pathname === '/ready') return new Response('d1m-worker-ready')
    const db = env.DB
    const step = url.pathname
    const fail = (e) => Response.json({ error: String((e && e.message) || e) }, { status: 500 })
    try {
      if (step === '/t/ddl') {
        await db.prepare('CREATE TABLE met_items (k TEXT PRIMARY KEY, v INTEGER)').run()
        return Response.json({ ok: true })
      }
      if (step === '/t/insert') {
        for (let i = 1; i <= 5; i++) {
          await db.prepare('INSERT INTO met_items VALUES (?, ?)').bind('k' + i, i).run()
        }
        return Response.json({ ok: true })
      }
      if (step === '/t/counts') {
        const vals = []
        for (let i = 0; i < 3; i++) {
          const r = await db.prepare('SELECT count(*) AS c FROM met_items').all()
          vals.push(r.results[0].c)
        }
        return Response.json({ vals })
      }
      if (step === '/t/point') {
        const r = await db.prepare("SELECT v FROM met_items WHERE k = 'k1'").all()
        return Response.json({ rows: r.results })
      }
      if (step === '/t/update') {
        await db.prepare("UPDATE met_items SET v = v + 100 WHERE k IN ('k1', 'k2')").run()
        return Response.json({ ok: true })
      }
      if (step === '/t/delete') {
        await db.prepare("DELETE FROM met_items WHERE k = 'k5'").run()
        return Response.json({ ok: true })
      }
      if (step === '/t/verify') {
        const r = await db.prepare('SELECT count(*) AS c FROM met_items').all()
        return Response.json({ count: r.results[0].c })
      }
      if (step === '/t/errsyntax') {
        let thrown = 0
        for (let i = 0; i < 2; i++) {
          try {
            await db.prepare('SELEC nothing sincere').run()
          } catch {
            thrown++
          }
        }
        return Response.json({ thrown })
      }
      if (step === '/t/errconstraint') {
        let thrown = 0
        for (let i = 0; i < 2; i++) {
          try {
            await db.prepare("INSERT INTO met_items VALUES ('k1', 999)").run()
          } catch {
            thrown++
          }
        }
        return Response.json({ thrown })
      }
      return new Response('not found', { status: 404 })
    } catch (e) {
      return fail(e)
    }
  },
}
`

export async function verifyD1Metrics({ api, waitFor, ingress, cell, team, name }) {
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

  const { database } = await data('POST', root + '/d1/databases', {
    teamId: team,
    name: 'met-' + name,
  })
  const dbId = database.database_id
  await data('POST', root + '/workers', { teamId: team, name })
  const detail = await data('GET', root + '/teams/' + team + '/workers/' + name)
  const host = detail.hostnames.find((h) => h.kind === 'MANAGED').hostname

  const deployed = await data(
    'POST',
    root + '/teams/' + team + '/workers/' + name + '/deploy-source',
    {
      compatibilityDate: '2025-04-01',
      modules: [{ name: 'main.js', type: 'esModule', text: WORKER_SOURCE }],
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
  await applied(deployed.revision, 'd1 metrics worker deploy')
  await waitFor(
    async () => {
      const r = await ingress(host, '/ready')
      return r.status === 200 && r.body === 'd1m-worker-ready'
    },
    'd1 metrics worker ingress ready',
    120000
  )

  const statsPath = root + '/d1/databases/' + dbId + '/stats'
  const readTotals = async () => (await data('GET', statsPath)).queries24h

  // Negative control 1: the database exists and is bound (so it IS inside
  // the cell's stats collection plan), yet no statement ever executed — the
  // honest answer is null, never a fabricated zeroed counters block.
  const before = await readTotals()
  assert.equal(
    before,
    null,
    'before any traffic the stats API must report no query counters (null), got: ' +
      JSON.stringify(before)
  )

  // Drive the exact ledger traffic. Traffic endpoints are hit exactly once
  // each and never retried: a failure here fails the verifier rather than
  // silently double-counting.
  const hit = async (path, label) => {
    const r = await ingress(host, path)
    assert.equal(r.status, 200, `${label}: HTTP ${r.status}: ${r.body.slice(0, 200)}`)
    return JSON.parse(r.body)
  }

  await hit('/t/ddl', 'ddl')
  await hit('/t/insert', 'inserts')

  // Data-plane proof interleaved with the counted reads: count(*) is 5 after
  // the inserts — if the write path were broken these counted reads would
  // return different values, failing here rather than in the metrics.
  const counts = await hit('/t/counts', 'count queries')
  assert.deepEqual(counts.vals, [5, 5, 5], 'count(*) must observe the five inserted rows')

  const point = await hit('/t/point', 'point select')
  assert.deepEqual(point.rows, [{ v: 1 }], 'point select must return exactly the k1 row')

  await hit('/t/update', 'update')
  await hit('/t/delete', 'delete')
  const verify = await hit('/t/verify', 'post-delete count')
  assert.equal(verify.count, 4, 'after deleting k5 exactly four rows remain')

  // Errored statements: the worker catches every throw so a rejection proves
  // the statement really executed and failed server-side.
  const syn = await hit('/t/errsyntax', 'syntax errors')
  assert.equal(syn.thrown, 2, 'both malformed statements must reject')
  const con = await hit('/t/errconstraint', 'constraint errors')
  assert.equal(con.thrown, 2, 'both duplicate-key inserts must reject')

  // The console ops channel rides the same engine funnel — one counted read.
  const enq = await data('POST', root + '/d1/databases/' + dbId + '/query', {
    sql: 'SELECT count(*) AS c FROM met_items',
  })
  const consoleResult = await opDone(enq.opId, 'console count query')
  assert.equal(
    consoleResult?.results?.[0]?.results?.[0]?.c,
    4,
    'console query must read the post-delete row count: ' + JSON.stringify(consoleResult)
  )

  // Convergence: the report cadence is ~30s, so totals cannot be correct
  // before the next collection+ingestion cycle — but they must converge to
  // EXACTLY the ledger. An overshoot can only be double counting or foreign
  // traffic on a database this verifier owns: fail fast with the evidence.
  const expectTotals = {
    reads: LEDGER.reads,
    writes: LEDGER.writes,
    rowsRead: LEDGER.rowsRead,
    rowsWritten: LEDGER.rowsWritten,
    latencyCount: LEDGER.latencyCount,
  }
  const overshot = (t) => {
    const bad = []
    for (const [key, want] of Object.entries(expectTotals)) {
      if ((t?.[key] ?? 0) > want) bad.push(`${key}=${t[key]} > ${want}`)
    }
    for (const cls of ['constraint', 'syntax', 'timeout', 'busy', 'other']) {
      const want =
        cls === 'constraint' ? LEDGER.constraintErrors : cls === 'syntax' ? LEDGER.syntaxErrors : 0
      if ((t?.errors?.[cls] ?? 0) > want) bad.push(`errors.${cls}=${t.errors[cls]} > ${want}`)
    }
    return bad.length ? bad.join(', ') : null
  }
  let overshotEvidence = null
  const converged = await waitFor(
    async () => {
      const t = await readTotals()
      if (!t) return false
      const over = overshot(t)
      // Fail fast through the closure: waitFor catches in-poll throws and
      // would burn the whole timeout on a condition that cannot heal.
      if (over) {
        overshotEvidence = over
        return { overshot: true }
      }
      return (
        t.reads === LEDGER.reads &&
        t.writes === LEDGER.writes &&
        t.rowsRead === LEDGER.rowsRead &&
        t.rowsWritten === LEDGER.rowsWritten &&
        t.latencyCount === LEDGER.latencyCount &&
        t.errors?.constraint === LEDGER.constraintErrors &&
        t.errors?.syntax === LEDGER.syntaxErrors &&
        t.errors?.timeout === 0 &&
        t.errors?.busy === 0 &&
        t.errors?.other === 0 &&
        t
      )
    },
    'd1 query metrics converging to the exact traffic ledger',
    300000,
    5000
  )

  assert.equal(
    overshotEvidence,
    null,
    'query counters OVERSHOT the exact ledger — double counting or foreign traffic: ' +
      overshotEvidence
  )

  // The split and latency honesty fields of the converged totals.
  assert.equal(converged.reads + converged.writes, converged.latencyCount)
  assert.ok(
    typeof converged.meanMs === 'number' && converged.meanMs > 0,
    'mean latency must be a positive number over completed statements'
  )
  assert.ok(
    typeof converged.p50Ms === 'number' && converged.p50Ms > 0,
    'p50 must be a bucket upper bound once statements complete'
  )
  assert.ok(
    typeof converged.p99Ms === 'number' && converged.p99Ms >= converged.p50Ms,
    'p99 must be a bucket upper bound no smaller than p50'
  )
  assert.ok(
    converged.largestBoundMs === null || converged.p99Ms <= converged.largestBoundMs,
    'a quantile is never later than the largest observed bucket bound'
  )

  // Series consistency: the 1h slot series must sum to the same totals —
  // the slots are the store's lossless accumulation, so dropping or
  // duplicating a report window would desynchronize the two reads. Honest
  // nulls: slots before the first observation carry null, never zero.
  const series = await data('GET', statsPath + '?queryHistory=1h')
  assert.equal(series.source, 'runtime')
  const sum = (key) => series.points.reduce((n, p) => n + (p[key] ?? 0), 0)
  assert.equal(sum('reads'), LEDGER.reads, 'series reads must sum to the ledger')
  assert.equal(sum('writes'), LEDGER.writes, 'series writes must sum to the ledger')
  assert.equal(sum('rowsRead'), LEDGER.rowsRead, 'series rowsRead must sum to the ledger')
  assert.equal(sum('rowsWritten'), LEDGER.rowsWritten, 'series rowsWritten must sum to the ledger')
  assert.equal(
    sum('latencyCount'),
    LEDGER.latencyCount,
    'series latency samples must sum to the ledger'
  )
  const firstSampled = series.points.findIndex((p) => p.reads !== null || p.writes !== null)
  assert.ok(firstSampled >= 0, 'the series must contain the traffic window')
  assert.ok(
    series.points.slice(0, firstSampled).length > 0,
    'slots before the first observation must exist in a 1h window'
  )
  for (const p of series.points.slice(0, firstSampled)) {
    assert.equal(p.reads, null, 'unobserved slots must be null, never fabricated zeros')
    assert.equal(p.writes, null)
    assert.equal(p.errors, null)
  }
  // Errors are per-class exact in the series as well.
  const errSum = (cls) => series.points.reduce((n, p) => n + (p.errors?.[cls] ?? 0), 0)
  assert.equal(errSum('constraint'), LEDGER.constraintErrors)
  assert.equal(errSum('syntax'), LEDGER.syntaxErrors)
  assert.equal(errSum('timeout'), 0)
  assert.equal(errSum('busy'), 0)
  assert.equal(errSum('other'), 0)
}
