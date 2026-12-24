import assert from 'node:assert/strict'
import { request } from 'node:http'

/**
 * Worker invocation-metrics data-plane proof (issue #331, the #181 slice):
 * a known synthetic traffic mix against two tenant workers, then the plane's
 * metrics surfaces must reflect it — proving the whole chains
 *
 *   of-host ingress counters → Prometheus exposition → cell-controller scrape
 *     → report differencing → POST /of/metrics → plane metrics store → stats API
 *   of-host ingress counters → cell meter delta shipper → POST /of/meter/batch
 *     → plane_meter_batches → usage API
 *
 * are wired end-to-end, not just unit-tested at each boundary.
 *
 * CAPABILITY INVENTORY behind the slice shape (all verified live before
 * writing this test — see the PR for the evidence):
 *
 *  - per-worker request/error/exception counts, byte counters and the
 *    request-duration histogram exist in BOTH pipelines and are exact for
 *    traffic observed after the runtime's first scrape of each series.
 *  - CPU time is reported per TENANT (one workerd process may serve several
 *    workers of a team), never per worker: the per-worker metrics endpoint
 *    honestly reports cpuMs:null with an explanatory note, and the closest
 *    real surface is the per-team monthly cpu ledger. CPU assertions here
 *    are therefore bounded-range (never exact) and tenant-scoped.
 *  - binding subrequest counts ride the METER pipeline only: the series is
 *    incremented inside of-provider's own exposition
 *    (of_worker_subrequests_total{worker_id,binding_type}), which the cell's
 *    meter shipper scrapes as a loopback meter_sources target
 *    (deploy configs wire provider-0 = http://127.0.0.1:9493). Each KV put
 *    or get is exactly one provider dispatch, so one /kv invocation is
 *    exactly 2 kv subrequests — asserted exactly below, per worker, with
 *    the same two-read difference discipline as every other metered counter
 *    (the seed phase primes the series, so no counted-traffic series can be
 *    first-seen inside the counted window).
 *
 * EXACTNESS design — why the exact assertions are legitimate:
 *
 *  - The cell report carries per-window DELTAS. A series first seen after
 *    the runtime's initial pod scrape contributes 0 for its first window —
 *    whatever it already accumulated is that series' baseline, never a
 *    fake burst and never counted anywhere. Exact whole-lifetime totals are
 *    therefore impossible to assert for early traffic. This verifier does
 *    not try: it reads per-worker totals a first time only AFTER a scrape
 *    boundary newer than all seed traffic has been ingested, and asserts
 *    the DIFFERENCE between the two reads. Every request driven between
 *    the reads completes inside the window and must appear exactly once:
 *    the store accumulates window deltas losslessly, so any drop is an
 *    undershoot and any double count an overshoot — both fail fast.
 *  - The meter pipeline diffs newly-seen series against zero (no baseline
 *    loss) and dedupes pushes by (cell,pod,boot,seq); the same two-read
 *    difference is exact there as well, and cross-checking two independent
 *    pipelines against one ledger is the strongest non-vacuous shape.
 *  - The seed phase exercises every series shape the counted phase uses
 *    (2xx/4xx/5xx responses, exception reason, request/response byte
 *    counters, duration histogram), so no counted-traffic series can be
 *    first-seen — and baseline-swallowed — inside the counted window.
 *  - response byte expectations are not guessed: every counted response
 *    body is asserted for exact content and the ledger sums the byte
 *    lengths actually delivered.
 *  - Honest-null discipline: latency series slots before the first
 *    observation must be null (never fabricated zeros), per-worker cpuMs
 *    must be null (the tenant-granularity truth), and worker B — which
 *    receives ZERO counted traffic — must show an exact zero difference
 *    in both pipelines: correct attribution, never noise folded across.
 */

// ---------------- the probe worker ----------------
// Fixed response bodies per endpoint so the byte ledger is deterministic.
// /throw rejects uncaught: the runtime boundary turns it into a 5xx whose
// body is platform-generated — the harness measures it client-side instead
// of guessing. /burn spins a tight loop so wall time == CPU time; every
// response keeps a fixed size regardless of the work performed.
const WORKER_SOURCE = `export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    const path = url.pathname
    if (path === '/ready') return new Response('im-ready')
    if (path === '/ok-small') return new Response('ok')
    if (path === '/ok-large') return new Response('L'.repeat(512))
    if (path === '/echo') {
      await req.text()
      return new Response('echoed')
    }
    if (path === '/throw') throw new Error('ledger-exception')
    if (path === '/missing') return new Response('missing!', { status: 404 })
    if (path === '/burn') {
      const ms = Math.min(Number(url.searchParams.get('ms') ?? '150') || 150, 500)
      const end = Date.now() + ms
      let x = 0
      while (Date.now() < end) x += Math.sqrt(x + 1)
      if (x < 0) return new Response('impossible')
      return new Response('burned')
    }
    if (path === '/kv') {
      if (!env.KV) return new Response('no-kv', { status: 500 })
      await env.KV.put('ledger-key', 'v')
      await env.KV.get('ledger-key')
      return new Response('kv-done')
    }
    return new Response('unreachable', { status: 404 })
  },
}
`

// The counted traffic mix, driven exactly once each against worker A only.
// Endpoint groups are round-robin interleaved so a series-shape-specific
// bug cannot hide behind grouping (and burn CPU spreads across windows).
const GROUPS = [
  ...Array(7).fill({ path: '/ok-small', status: 200, body: 'ok' }),
  ...Array(5).fill({ path: '/ok-large', status: 200, body: 'L'.repeat(512) }),
  ...Array(4).fill({
    path: '/echo',
    method: 'POST',
    upload: 'x'.repeat(1000),
    status: 200,
    body: 'echoed',
  }),
  ...Array(3).fill({ path: '/throw', status: 500 }),
  ...Array(4).fill({ path: '/missing', status: 404, body: 'missing!' }),
  ...Array(3).fill({ path: '/kv', status: 200, body: 'kv-done' }),
  ...Array(6).fill({ path: '/burn?ms=150', status: 200, body: 'burned' }),
]
// Deterministic interleave: walk the flat list with coprime step 11.
const MIX = []
{
  const order = []
  for (let i = 0, idx = 0; i < GROUPS.length; i++, idx = (idx + 11) % GROUPS.length) {
    while (order.includes(idx)) idx = (idx + 1) % GROUPS.length
    order.push(idx)
  }
  for (const idx of order) MIX.push(GROUPS[idx])
}
const LEDGER = {
  requests: MIX.length, // 32
  exceptions: MIX.filter((s) => s.path === '/throw').length, // 3
  uploads: MIX.reduce((n, s) => n + (s.upload?.length ?? 0), 0), // 4000
  burns: MIX.filter((s) => s.path.startsWith('/burn')).length, // 6 × 150ms busy loop
}

const REPORT_ZERO = {
  requests: 0,
  errors: 0,
  serverErrors: 0,
  exceptions: 0,
  requestBytes: 0,
  responseBytes: 0,
  durationCount: 0,
}

const num = (v) => (v === null || v === undefined ? 0 : Number(v))

export async function verifyInvocationMetrics({ api, waitFor, ingressBase, cell, team, name }) {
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

  // POST-bearing traffic needs a raw client (the shared ingress helper
  // only issues GETs); same raw-Host discipline, same ingress.
  const rawHit = (host, spec) =>
    new Promise((resolve, reject) => {
      const req = request(
        new URL(spec.path, ingressBase),
        {
          method: spec.method ?? 'GET',
          headers: { host, connection: 'close' },
        },
        (res) => {
          let body = ''
          res.on('data', (c) => (body += c))
          res.on('end', () => resolve({ status: res.statusCode, body }))
        }
      )
      req.setTimeout(30_000, () => req.destroy(new Error('ingress request timed out')))
      req.on('error', reject)
      if (spec.upload) req.write(spec.upload)
      req.end()
    })

  const teamB = `${team}-mb`
  const workerA = name
  const workerB = `${name}b`

  await data('POST', '/api/v1/teams', { teamId: teamB, name: 'Metrics control' })
  const { namespace } = await data('POST', root + '/kv/namespaces', {
    teamId: team,
    title: 'im-' + name,
  })
  const kvId = namespace.namespaceId

  const deploy = async (teamId, workerName, withKv) => {
    await data('POST', root + '/workers', { teamId, name: workerName })
    const detail = await data('GET', root + '/teams/' + teamId + '/workers/' + workerName)
    const host = detail.hostnames.find((h) => h.kind === 'MANAGED').hostname
    const deployed = await data(
      'POST',
      root + '/teams/' + teamId + '/workers/' + workerName + '/deploy-source',
      {
        compatibilityDate: '2025-04-01',
        modules: [{ name: 'main.js', type: 'esModule', text: WORKER_SOURCE }],
        ...(withKv
          ? {
              bindings: [
                {
                  name: 'KV',
                  type: 'KV',
                  resourceId: kvId,
                  permissionRead: true,
                  permissionWrite: true,
                },
              ],
            }
          : {}),
      }
    )
    await applied(deployed.revision, workerName + ' deploy')
    return host
  }

  const hostA = await deploy(team, workerA, true)
  const hostB = await deploy(teamB, workerB, false)

  // ---- phase 1: seed traffic (uncounted). Both workers are verified
  // serving through their real hostnames; worker A additionally exercises
  // every series shape the counted phase will use (2xx small+large, POST
  // with a body, 5xx + exception reason, 4xx, duration samples, KV
  // subrequests). Failures here fail the verifier, never the ledger —
  // everything before the baseline read cancels out of the difference.
  const hitSeed = async (host, spec) => {
    const r = await rawHit(host, spec)
    assert.equal(r.status, spec.status, `seed ${spec.path}: HTTP ${r.status}`)
    return r
  }
  await waitFor(
    async () => (await rawHit(hostA, { path: '/ready' })).status === 200,
    'worker A ingress ready',
    120000
  )
  await hitSeed(hostA, { path: '/ok-small', status: 200 })
  await hitSeed(hostA, { path: '/ok-large', status: 200 })
  await hitSeed(hostA, { path: '/echo', method: 'POST', upload: 'seed', status: 200 })
  await hitSeed(hostA, { path: '/throw', status: 500 })
  await hitSeed(hostA, { path: '/missing', status: 404 })
  await hitSeed(hostA, { path: '/kv', status: 200 })

  await waitFor(
    async () => (await rawHit(hostB, { path: '/ready' })).status === 200,
    'worker B ingress ready',
    120000
  )
  await hitSeed(hostB, { path: '/ok-small', status: 200 })
  await hitSeed(hostB, { path: '/throw', status: 500 })

  // ---- phase 2: quiet settle. The report pipeline swallows first-seen
  // series values into baselines; exactness starts only after a scrape that
  // is provably newer than EVERY seed byte has been ingested. The newest
  // ingested report timestamp is the plane's own evidence of that boundary:
  // same-host clocks plus a generous margin make the ordering airtight.
  const seedEndMs = Date.now()
  const metricsPath = (teamId, workerName) =>
    root + '/teams/' + teamId + '/workers/' + workerName + '/metrics'
  const reportMetrics = async (teamId, workerName) => {
    const d = await data('GET', metricsPath(teamId, workerName) + '?windowMs=86400000')
    assert.equal(d.source, 'runtime', 'metrics must come from the runtime report pipeline')
    return d
  }
  await waitFor(
    async () => {
      const cellMetrics = await data('GET', root + '/metrics?windowMs=86400000')
      const newest = cellMetrics.lastEventAt ? Date.parse(cellMetrics.lastEventAt) : 0
      return newest > seedEndMs + 1500 && newest
    },
    'a report boundary newer than all seed traffic',
    180000,
    3000
  )

  // ---- phase 2b: prove every worker A series shape is baselined. A series
  // first seen by a scrape contributes 0 for that window, and the boundary
  // above is cell-level: it cannot show that each per-worker series (5xx,
  // exception, request bytes, ...) was already exposed when the boundary
  // scrape ran. Re-drive every shape once more (still uncounted, it cancels
  // in the difference); a series that was baselined now yields a positive
  // delta in the report totals. Wait until every shape shows up there and
  // the totals hold still, so nothing can be first-seen inside the counted
  // window. Positivity is judged against a pre-prime read, so seed traffic
  // already in the 24h totals cannot satisfy it.
  // A shape whose series is first seen inside a prime round still yields 0,
  // so the prime is driven in rounds: a round that does not show every shape
  // within PRIME_ROUND_MS is re-driven against a fresh pre-round read.
  const PRIME_KEYS = ['requests', 'errors', 'exceptions', 'requestBytes', 'responseBytes']
  const PRIME_ROUND_MS = 60000
  const drivePrime = async (round) => {
    await hitSeed(hostA, { path: '/ok-small', status: 200 })
    await hitSeed(hostA, { path: '/ok-large', status: 200 })
    await hitSeed(hostA, {
      path: '/echo',
      method: 'POST',
      upload: `seed-prime-${round}`,
      status: 200,
    })
    await hitSeed(hostA, { path: '/throw', status: 500 })
    await hitSeed(hostA, { path: '/missing', status: 404 })
    await hitSeed(hostA, { path: '/kv', status: 200 })
  }
  let primeRound = 0
  let primeBase = await reportMetrics(team, workerA)
  await drivePrime(primeRound)
  let primeRoundStarted = Date.now()
  let lastPrimeSnapshot = ''
  await waitFor(
    async () => {
      const d = await reportMetrics(team, workerA)
      const lagging = PRIME_KEYS.filter((k) => !(num(d[k]) > num(primeBase[k])))
      if (lagging.length > 0) {
        const detail = lagging.map((k) => `${k}=${num(d[k])}/${num(primeBase[k])}`).join(',')
        if (Date.now() - primeRoundStarted > PRIME_ROUND_MS) {
          primeRound += 1
          primeBase = d
          await drivePrime(primeRound)
          primeRoundStarted = Date.now()
          lastPrimeSnapshot = ''
        }
        throw new Error(`prime round ${primeRound} lagging: ${detail}`)
      }
      const snapshot = JSON.stringify(PRIME_KEYS.map((k) => d[k]))
      const stable = snapshot === lastPrimeSnapshot
      lastPrimeSnapshot = snapshot
      return stable
    },
    'worker A report series baselined for every counted shape',
    420000,
    5000
  )

  // ---- phase 3: baseline reads. Everything before these reads — readiness
  // probes, seed traffic, baseline swallows — cancels out of the two-read
  // difference, in BOTH pipelines.
  const readReportTotals = async (teamId, workerName) => {
    const d = await reportMetrics(teamId, workerName)
    const out = {}
    for (const k of Object.keys(REPORT_ZERO)) out[k] = d[k] ?? 0
    return out
  }
  const readMeterTotals = async (teamId, workerName) => {
    const d = await data(
      'GET',
      root + '/usage?teamId=' + encodeURIComponent(teamId) + '&windowMs=86400000'
    )
    const entry = (d.workers ?? []).find((w) => w.workerId === teamId + ':' + workerName)
    const out = {
      requests: num(entry?.requests),
      errors: num(entry?.errors),
      requestBytes: num(entry?.requestBytes),
      responseBytes: num(entry?.responseBytes),
      cronInvocations: num(entry?.cronInvocations),
    }
    // Subrequest counts are a per-kind map; flattening into scalar keys lets
    // the same diff/exact/overshoot machinery prove both the expected kv
    // count and the absence of any unexpected binding kind.
    for (const [kind, count] of Object.entries(entry?.subrequests ?? {})) {
      out['subrequests.' + kind] = num(count)
    }
    return out
  }
  const readTeamCpu = async (teamId) => {
    const d = await data('GET', '/api/v1/teams/' + teamId + '/usage')
    return d.cpuMs?.used === null || d.cpuMs?.used === undefined ? null : Number(d.cpuMs.used)
  }

  // The usage meter is a separate pipeline with its own batching cadence; the
  // report boundary above says nothing about it. Wait until the meter has
  // ingested the tail of the seed traffic (A's KV seed and POST body, B's
  // 5xx) and holds still across consecutive reads, otherwise late seed
  // batches land after the baseline and read as overshoot.
  let lastMeterSnapshot = ''
  await waitFor(
    async () => {
      const a = await readMeterTotals(team, workerA)
      const b = await readMeterTotals(teamB, workerB)
      const seeded = (a['subrequests.kv'] ?? 0) > 0 && a.requestBytes > 0 && b.errors > 0
      const snapshot = JSON.stringify([a, b])
      const stable = seeded && snapshot === lastMeterSnapshot
      lastMeterSnapshot = snapshot
      return stable
    },
    'usage meter settled on all seed traffic',
    180000,
    5000
  )

  const report0 = {
    a: await readReportTotals(team, workerA),
    b: await readReportTotals(teamB, workerB),
  }
  const meter0 = {
    a: await readMeterTotals(team, workerA),
    b: await readMeterTotals(teamB, workerB),
  }
  const cpu0 = { a: await readTeamCpu(team), b: await readTeamCpu(teamB) }

  // ---- phase 4: the counted traffic mix, exactly once each, worker A
  // only. No retries: a failure fails the verifier rather than silently
  // double counting. The byte ledger sums what was actually delivered.
  const ledger = { ...LEDGER, responseBytes: 0 }
  for (const spec of MIX) {
    const r = await rawHit(hostA, spec)
    assert.equal(
      r.status,
      spec.status,
      `counted ${spec.path}: HTTP ${r.status}: ${r.body.slice(0, 120)}`
    )
    if (spec.body !== undefined) {
      assert.equal(r.body, spec.body, `counted ${spec.path}: body mismatch`)
    }
    ledger.responseBytes += Buffer.byteLength(r.body)
  }
  assert.ok(ledger.responseBytes > 0 && ledger.requests === 32 && ledger.exceptions === 3)
  console.log(
    `invocation-metrics: counted ledger requests=${ledger.requests} exceptions=${ledger.exceptions} ` +
      `uploads=${ledger.uploads}B responses=${ledger.responseBytes}B burns=${ledger.burns}x150ms`
  )

  // ---- phase 5: convergence. Both pipelines must reach EXACTLY the
  // ledger difference; an overshoot can only mean double counting or
  // foreign traffic on workers this verifier owns — fail fast with the
  // evidence instead of burning the timeout on a condition that cannot
  // heal.
  const diff = (after, before) =>
    Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v - (before[k] ?? 0)]))
  const expectedReport = {
    requests: ledger.requests,
    errors: ledger.exceptions,
    serverErrors: ledger.exceptions,
    exceptions: ledger.exceptions,
    requestBytes: ledger.uploads,
    responseBytes: ledger.responseBytes,
    durationCount: ledger.requests,
  }
  // One /kv invocation is exactly one KV put plus one KV get, and each
  // binding operation is exactly one provider dispatch — so the counted mix
  // must produce exactly 2 kv subrequests per /kv hit and nothing else.
  const kvHits = MIX.filter((x) => x.path === '/kv').length
  const expectedMeter = {
    requests: ledger.requests,
    errors: ledger.exceptions,
    requestBytes: ledger.uploads,
    responseBytes: ledger.responseBytes,
    cronInvocations: 0,
    'subrequests.kv': kvHits * 2,
  }
  const overshoots = []
  const checkOvershoot = (label, actual, expected) => {
    for (const [k, want] of Object.entries(expected)) {
      if ((actual[k] ?? 0) > want) overshoots.push(`${label}.${k}=${actual[k]} > ${want}`)
    }
  }
  const exact = (actual, expected) =>
    Object.entries(expected).every(([k, want]) => (actual[k] ?? 0) === want)

  let converged
  try {
    converged = await waitFor(
      async () => {
        const ra = diff(await readReportTotals(team, workerA), report0.a)
        const rb = diff(await readReportTotals(teamB, workerB), report0.b)
        const ma = diff(await readMeterTotals(team, workerA), meter0.a)
        const mb = diff(await readMeterTotals(teamB, workerB), meter0.b)
        checkOvershoot('reportA', ra, expectedReport)
        checkOvershoot('meterA', ma, expectedMeter)
        // Any binding kind the ledger does not expect (worker A only ever
        // touches KV) is noise folded into the worker — fail fast.
        for (const [k, v] of Object.entries(ma)) {
          if (k.startsWith('subrequests.') && !(k in expectedMeter) && v > 0) {
            overshoots.push(`meterA.${k}=${v} > 0 (unexpected binding kind)`)
          }
        }
        // Attribution: worker B received ZERO counted traffic — any positive
        // diff at all is traffic folded across workers or double counting.
        for (const [k, v] of Object.entries(rb)) {
          if (v > 0) overshoots.push(`reportB.${k}=${v} > 0 (worker B received no counted traffic)`)
        }
        for (const [k, v] of Object.entries(mb)) {
          if (v > 0) overshoots.push(`meterB.${k}=${v} > 0 (worker B received no counted traffic)`)
        }
        if (overshoots.length > 0) return { overshot: true }
        if (exact(ra, expectedReport) && exact(ma, expectedMeter)) return { ra, rb, ma, mb }
        // Throwing (instead of returning false) keeps the latest shortfall as
        // waitFor's `last` error, so a timeout names the lagging counters.
        const lagging = [
          ...Object.entries(expectedReport)
            .filter(([k, want]) => (ra[k] ?? 0) !== want)
            .map(([k, want]) => `reportA.${k}=${ra[k] ?? 0}/${want}`),
          ...Object.entries(expectedMeter)
            .filter(([k, want]) => (ma[k] ?? 0) !== want)
            .map(([k, want]) => `meterA.${k}=${ma[k] ?? 0}/${want}`),
        ]
        throw new Error(`not converged: ${lagging.join(', ')}`)
      },
      'invocation metrics converging to the exact traffic ledger',
      300000,
      5000
    )
  } catch (error) {
    assert.equal(
      overshoots.length,
      0,
      'metric counters OVERSHOT the exact ledger: ' + overshoots.join(', ')
    )
    throw error
  }
  assert.equal(
    overshoots.length,
    0,
    'metric counters OVERSHOT the exact ledger — double counting or foreign traffic: ' +
      overshoots.join(', ')
  )
  assert.ok(converged.ra, 'both pipelines converged')
  console.log(
    'invocation-metrics: exact convergence — report ' +
      JSON.stringify(converged.ra) +
      ' meter ' +
      JSON.stringify(converged.ma)
  )
  assert.ok(
    exact(converged.rb, REPORT_ZERO) &&
      exact(converged.mb, {
        requests: 0,
        errors: 0,
        requestBytes: 0,
        responseBytes: 0,
        cronInvocations: 0,
      }),
    'worker B must show an exact zero difference everywhere'
  )

  // ---- exactness-adjacent surface assertions on the converged reads ----
  const finalA = await reportMetrics(team, workerA)
  // Duration honesty: every request observes exactly one wall-clock sample,
  // so the sum must be positive and the quantiles bucket upper bounds with
  // p99 >= p50. Wall time is inherently non-deterministic — bounded, never
  // exact. The burn endpoints keep most mass well above the fastest bucket.
  assert.ok(
    typeof finalA.durationSumSeconds === 'number' && finalA.durationSumSeconds > 0,
    'duration sum must be positive once requests complete'
  )
  assert.ok(finalA.latency.p50 !== null && finalA.latency.p50 >= 0, 'p50 must exist over samples')
  assert.ok(
    finalA.latency.p99 !== null && finalA.latency.p99 >= finalA.latency.p50,
    'p99 must be a bucket upper bound no smaller than p50'
  )
  assert.equal(finalA.inflight, 0, 'at rest no request may be in flight')
  // Honest null: the runtime reports CPU per tenant, never per worker —
  // the endpoint must say so instead of fabricating a number.
  assert.equal(finalA.cpuMs, null, 'per-worker cpuMs must be an honest null')
  assert.match(
    finalA.note ?? '',
    /per tenant.*per pod/,
    'the note must explain the tenant/pod granularity instead of inventing worker CPU'
  )

  // Series consistency: the per-minute latency slots are the same store
  // read a second way — their counts must sum exactly to the aggregate's
  // duration samples over the same window, and slots before the first
  // observation must be null (never fabricated zeros).
  const latencySeries = (
    await data(
      'GET',
      root +
        '/teams/' +
        team +
        '/workers/' +
        workerA +
        '/usage/series?metric=latency&windowMs=3600000'
    )
  ).points
  const countSum = latencySeries.reduce((n, p) => n + (p.count ?? 0), 0)
  const windowedA = await reportMetrics(team, workerA) // 24h window covers the same lifetime here
  assert.equal(
    countSum,
    windowedA.durationCount,
    'latency series counts must sum to the aggregate duration samples'
  )
  const firstSampled = latencySeries.findIndex((p) => p.count !== null)
  assert.ok(firstSampled >= 0, 'the latency series must contain the traffic window')
  assert.ok(firstSampled > 0, 'slots before the first observation must exist in a 1h window')
  for (const p of latencySeries.slice(0, firstSampled)) {
    assert.equal(p.count, null, 'unobserved slots must be null, never fabricated zeros')
    assert.equal(p.meanMs, null)
    assert.equal(p.p50Ms, null)
  }
  for (const p of latencySeries.slice(firstSampled)) {
    if (p.count !== null) {
      assert.ok(
        p.meanMs === null || p.meanMs > 0,
        'a sampled slot with traffic must carry a positive mean'
      )
      assert.ok(p.sampledAtMs !== null, 'a sampled slot must carry its observation time')
    }
  }

  // Same consistency inside the meter pipeline: per-minute traffic points
  // (sparse — slots without batches are absent, never zero-filled) must sum
  // to the usage totals over the covering window.
  const usageA = await data(
    'GET',
    root + '/usage?teamId=' + encodeURIComponent(team) + '&windowMs=3600000'
  )
  const entryA = usageA.workers.find((w) => w.workerId === team + ':' + workerA)
  const trafficPoints = (
    await data(
      'GET',
      root +
        '/teams/' +
        team +
        '/workers/' +
        workerA +
        '/usage/series?metric=traffic&windowMs=3600000'
    )
  ).points
  const sumPoints = (key) => trafficPoints.reduce((n, p) => n + (p[key] ?? 0), 0)
  assert.equal(
    sumPoints('requests'),
    entryA.requests,
    'traffic series requests must sum to the usage total'
  )
  assert.equal(
    sumPoints('errors'),
    entryA.errors,
    'traffic series errors must sum to the usage total'
  )
  assert.equal(
    sumPoints('responseBytes'),
    entryA.responseBytes,
    'traffic series bytes must sum to the usage total'
  )
  // A point exists only because some meter entry landed in its slot. Since
  // becoolme/openflare#1291 an entry can carry only CPU time or a cold start
  // (the counters move on different scrapes than the request that caused
  // them), so a real point may have zero requests. A fabricated slot is one
  // where nothing at all was measured.
  assert.ok(
    trafficPoints.every(
      (p) =>
        p.requests > 0 ||
        p.errors > 0 ||
        p.responseBytes > 0 ||
        p.cronInvocations > 0 ||
        p.cpuMs > 0 ||
        p.coldStarts > 0 ||
        Object.values(p.subrequests ?? {}).some((n) => n > 0)
    ),
    'sparse traffic series must never contain fabricated zero slots: ' +
      JSON.stringify(trafficPoints.filter((p) => !(p.requests > 0)))
  )
  // Binding subrequests are bucketed into the same traffic points: the
  // per-kind sums across points must reproduce the usage totals exactly
  // (same ledger read a second way), and kv must be present — the counted
  // mix drove 6 kv subrequests on top of the seeded ones.
  const seriesSub = {}
  for (const point of trafficPoints) {
    for (const [kind, count] of Object.entries(point.subrequests ?? {})) {
      seriesSub[kind] = (seriesSub[kind] ?? 0) + count
    }
  }
  const usageSub = Object.fromEntries(
    Object.entries(entryA.subrequests ?? {}).map(([kind, count]) => [kind, Number(count)])
  )
  assert.deepEqual(
    seriesSub,
    usageSub,
    'traffic series subrequests must sum per binding kind to the usage totals'
  )
  assert.ok(
    (seriesSub.kv ?? 0) >= kvHits * 2,
    'kv subrequests must be visible in the traffic series'
  )

  // CPU time, tenant-scoped and bounded — exactness is impossible here by
  // the nature of the measurement (process utime+stime includes isolate
  // startup, heartbeats and scheduling variance), NOT by aggregation
  // design: the burn traffic is ~900ms of tight-loop CPU on worker A's
  // tenant while worker B's tenant idled. The deltas must respect that
  // ordering by a wide margin; the loose upper bound only catches gross
  // double counting. CPU samples ride the 30s report cadence, so they can
  // lag the count convergence above by a window or two — the ordering
  // assertion is itself a convergence condition, never a one-shot read.
  assert.ok(cpu0.a !== null, 'tenant cpu samples must exist for team A')
  const cpuVerdict = await waitFor(
    async () => {
      const cpu1 = { a: await readTeamCpu(team), b: await readTeamCpu(teamB) }
      if (cpu1.a === null) return false
      const cpuDeltaA = cpu1.a - (cpu0.a ?? 0)
      const cpuDeltaB = (cpu1.b ?? 0) - (cpu0.b ?? 0)
      assert.ok(
        cpuDeltaA <= 15000,
        `tenant cpu delta ${cpuDeltaA}ms is beyond even a sloppy accounting of the burn — ` +
          'suspect double counting'
      )
      // The control tenant measures the noise floor directly over the same
      // window (background heartbeats, runtime bookkeeping — inflated
      // further under cpu emulation): subtracting it cancels noise instead
      // of guessing a ratio a busy CI host would flake. ~900ms of tight-loop
      // work must dominate the floor by a wide, honest margin.
      if (cpuDeltaA - cpuDeltaB >= 300) return { cpuDeltaA, cpuDeltaB }
      return false
    },
    'tenant cpu reflecting the burn traffic above the idle control floor',
    120000,
    5000
  )
  console.log(
    `invocation-metrics: tenant cpu deltas burn-team=${cpuVerdict.cpuDeltaA}ms ` +
      `idle-team=${cpuVerdict.cpuDeltaB}ms`
  )
}
