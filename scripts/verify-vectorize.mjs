import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

/**
 * Vectorize data-plane proof: control-plane index rows → signed VECTORIZE
 * bindings → the upstream workerd vectorize-api shim → facade-vectorize →
 * of-provider → per-index sqlite-vec files. Before this lane the all-in-one
 * provider config had no `[vectorize]` directory at all, so every operation
 * failed closed as backend unavailable.
 *
 * The mathematical core is not "some matches came back". The fixture is five
 * coplanar vectors whose cosine/euclidean/dot-product scores against
 * [1,0,0] are distinct and closed-form. The verifier asserts the exact id
 * ordering and each score within 2e-6 for all three supported metrics.
 * Mutation visibility is proven by an upsert that changes alpha's rank and a
 * delete that removes near; persistence is then proven across a real
 * of-provider container restart (new provider PID, same exact mutated rows).
 *
 * Negative controls are typed, never empty-success: dimension mismatches in
 * insert and query carry code 3010 through the shim, an unknown queryById
 * carries 3030, and a well-formed but undeclared index id is rejected at the
 * control plane with "Vectorize index is not declared". The last one is an
 * admission proof by design: versions referencing undeclared indexes can
 * never reach workerd, so there is no public API path that could fabricate
 * an empty index instead.
 *
 * `describe()` is deliberately outside the positive matrix on the pinned
 * runtime. The upstream shim correctly issues `GET /info`, but the runtime
 * provider's binding dispatcher currently rejects every non-POST before
 * family dispatch (live probe: 405 BINDING_PROTOCOL_ERROR). That is a
 * runtime-owned transport bug, not a control-plane wiring result, so this
 * verifier neither hides it nor enshrines it as expected behavior.
 */

const DIMENSIONS = 3
const QUERY = [1, 0, 0]
const TOLERANCE = 2e-6

const FIXTURE = [
  {
    id: 'alpha',
    values: [1, 0, 0],
    namespace: 'main',
    metadata: { tier: 'gold', ordinal: 1, tags: ['core', 'x'] },
  },
  {
    id: 'near',
    values: [0.9, 0.1, 0],
    namespace: 'main',
    metadata: { tier: 'gold', ordinal: 2, tags: ['x'] },
  },
  {
    id: 'mid',
    values: [0.8, 0.2, 0],
    namespace: 'main',
    metadata: { tier: 'silver', ordinal: 3, tags: ['x'] },
  },
  {
    id: 'orth',
    values: [0, 1, 0],
    namespace: 'main',
    metadata: { tier: 'gold', ordinal: 4, tags: ['side'] },
  },
  {
    id: 'neg',
    values: [-1, 0, 0],
    namespace: 'other',
    metadata: { tier: 'gold', ordinal: 5, tags: ['side'] },
  },
]

const INITIAL_IDS = ['alpha', 'near', 'mid', 'orth', 'neg']
const MUTATED_IDS = ['mid', 'alpha', 'orth', 'neg']

const INITIAL_SCORES = {
  cosine: {
    alpha: 1,
    near: 0.9938837346736191,
    mid: 0.9701425001453319,
    orth: 0,
    neg: -1,
  },
  euclidean: {
    alpha: 0,
    near: 0.1414213562373095,
    mid: 0.282842712474619,
    orth: 1.4142135623730951,
    neg: 2,
  },
  dot: {
    alpha: -1,
    near: -0.9,
    mid: -0.8,
    orth: 0,
    neg: 1,
  },
}

const MUTATED_COSINE_SCORES = {
  mid: 0.9701425001453319,
  alpha: 0.7071067811865476,
  orth: 0,
  neg: -1,
}

const WORKER_SOURCE = `export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/ready") {
      return Response.json({
        cosine: typeof env.VXC === "object",
        euclidean: typeof env.VXE === "object",
        dot: typeof env.VXD === "object",
      });
    }
    if (url.pathname !== "/op") return new Response("not found", { status: 404 });
    const key = url.searchParams.get("index");
    const binding = key === "cosine" ? env.VXC : key === "euclidean" ? env.VXE : env.VXD;
    let payload;
    try {
      payload = JSON.parse(url.searchParams.get("payload") || "{}");
    } catch (error) {
      return Response.json({ ok: false, error: "bad payload " + error.message });
    }
    try {
      let result;
      switch (payload.op) {
        case "insert":
          result = await binding.insert(payload.vectors);
          break;
        case "upsert":
          result = await binding.upsert(payload.vectors);
          break;
        case "query":
          result = await binding.query(payload.vector, payload.options || {});
          break;
        case "queryById":
          result = await binding.queryById(payload.vectorId, payload.options || {});
          break;
        case "getByIds":
          result = await binding.getByIds(payload.ids);
          break;
        case "deleteByIds":
          result = await binding.deleteByIds(payload.ids);
          break;
        case "describe":
          result = await binding.describe();
          break;
        default:
          throw new Error("unknown op");
      }
      return Response.json({ ok: true, result });
    } catch (error) {
      return Response.json({
        ok: false,
        error: String((error && error.message) || error),
        name: error && error.name,
        code: error && error.code,
      });
    }
  },
};
`

function closeTo(actual, expected, label, tolerance = TOLERANCE) {
  assert.equal(typeof actual, 'number', `${label}: not a number: ${actual}`)
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected} ± ${tolerance}, got ${actual}`
  )
}

function vectorClose(actual, expected, label) {
  assert.ok(Array.isArray(actual), `${label}: values missing: ${JSON.stringify(actual)}`)
  assert.equal(actual.length, expected.length, `${label}: wrong dimensions`)
  for (let i = 0; i < expected.length; i++) {
    closeTo(actual[i], expected[i], `${label}[${i}]`)
  }
}

function fixtureVector(id) {
  return FIXTURE.find((vector) => vector.id === id)?.values
}

function assertMatchSet(result, ids, scores, label) {
  assert.equal(result.count, ids.length, `${label}: count`)
  assert.ok(Array.isArray(result.matches), `${label}: matches missing`)
  assert.deepEqual(
    result.matches.map((match) => match.id),
    ids,
    `${label}: exact nearest-neighbor ordering`
  )
  for (const match of result.matches) {
    closeTo(match.score, scores[match.id], `${label}: score ${match.id}`)
    const original = fixtureVector(match.id)
    if (match.id === 'alpha' && scores.alpha === MUTATED_COSINE_SCORES.alpha) {
      vectorClose(match.values, [0.7, 0.7, 0], `${label}: alpha upsert values`)
    } else if (original) {
      vectorClose(match.values, original, `${label}: values ${match.id}`)
    }
    assert.equal(typeof match.metadata, 'object', `${label}: metadata ${match.id}`)
  }
}

function parseComposeStates(output) {
  const trimmed = output.trim()
  if (!trimmed) return []
  return trimmed.startsWith('[')
    ? JSON.parse(trimmed)
    : trimmed
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
}

export async function verifyVectorize({ api, waitFor, ingress, composeArgs, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  const path = root + '/teams/' + team + '/workers/' + name

  async function data(method, url, body) {
    const response = await api(method, url, body)
    assert.ok(
      [200, 201, 202].includes(response.status),
      method + ' ' + url + ': ' + JSON.stringify(response.body?.error ?? response.body)
    )
    return response.body.data
  }

  async function applied(revision) {
    await waitFor(
      async () =>
        (await data('GET', root + '/publications/' + revision)).publication.ackStatus === 'APPLIED',
      'vectorize revision ' + revision,
      180000
    )
  }

  function compose(args) {
    return execFileSync('docker', ['compose', ...composeArgs, ...args], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    })
  }

  function providerProcess() {
    const container = compose(['ps', '-q', 'of-provider']).trim()
    assert.ok(container, 'of-provider container id missing')
    const inspect = execFileSync(
      'docker',
      ['inspect', '-f', '{{.State.Pid}} {{.State.StartedAt}}', container],
      { encoding: 'utf8' }
    ).trim()
    const [pid, ...started] = inspect.split(' ')
    return { container, pid: Number(pid), startedAt: started.join(' ') }
  }

  async function waitProviderHealthy(label) {
    await waitFor(
      () => {
        const state = parseComposeStates(compose(['ps', '-a', '--format', 'json'])).find(
          (service) => service.Service === 'of-provider'
        )
        if (!state) throw new Error('of-provider container missing')
        if (state.State !== 'running' || state.Health !== 'healthy') {
          throw new Error(`${state.Service}(${state.State}/${state.Health},exit=${state.ExitCode})`)
        }
        return true
      },
      label,
      120000,
      1000
    )
  }

  async function invoke(index, payload) {
    const query = new URLSearchParams({ index, payload: JSON.stringify(payload) })
    const response = await ingress(host, '/op?' + query.toString())
    assert.equal(
      response.status,
      200,
      payload.op + ' HTTP ' + response.status + ': ' + response.body.slice(0, 240)
    )
    return JSON.parse(response.body)
  }

  async function ok(index, payload, label) {
    const out = await invoke(index, payload)
    assert.equal(out.ok, true, `${label}: ${out.error ?? JSON.stringify(out)}`)
    return out.result
  }

  async function typedFailure(index, payload, code, label) {
    const out = await invoke(index, payload)
    assert.equal(out.ok, false, `${label}: unexpectedly succeeded`)
    assert.match(
      out.error ?? '',
      new RegExp('code = ' + code),
      `${label}: typed code ${code} missing from ${out.error}`
    )
    return out
  }

  const cellInfo = await data('GET', root)
  assert.equal(
    cellInfo.capabilities?.vectorize,
    true,
    'all-in-one cell must report vectorize render capability'
  )
  assert.equal(
    cellInfo.capabilities?.vectorizePurge,
    true,
    'all-in-one cell must report the wired vectorize purge backend'
  )

  const indexes = {}
  for (const [key, metric] of [
    ['cosine', 'cosine'],
    ['euclidean', 'euclidean'],
    ['dot', 'dot-product'],
  ]) {
    const created = await data('POST', root + '/vectorize/indexes', {
      teamId: team,
      name: key + '-' + name,
      dimensions: DIMENSIONS,
      metric,
    })
    assert.equal(created.index.dimensions, DIMENSIONS)
    assert.equal(created.index.metric, metric)
    assert.match(created.index.index_id, /^[0-9a-z]{26}$/)
    indexes[key] = created.index
    // The deploy below consumes exactly this control-plane binding view —
    // never a verifier-side re-serialization of index fields.
    const bound = await data(
      'GET',
      root + '/vectorize/indexes/' + created.index.index_id + '/binding'
    )
    assert.deepEqual(bound.binding, {
      type: 'VECTORIZE',
      resourceId: created.index.index_id,
      indexName: created.index.name,
      dimensions: DIMENSIONS,
      metric,
      permissionRead: true,
      permissionWrite: true,
    })
    indexes[key].binding = bound.binding
  }

  await data('POST', root + '/workers', { teamId: team, name })
  const detail = await data('GET', path)
  const host = detail.hostnames.find((candidate) => candidate.kind === 'MANAGED').hostname

  const bindings = [
    ['VXC', 'cosine'],
    ['VXE', 'euclidean'],
    ['VXD', 'dot'],
  ].map(([binding, key]) => ({
    name: binding,
    ...indexes[key].binding,
  }))

  const deployed = await data('POST', path + '/deploy-source', {
    compatibilityDate: '2025-04-01',
    modules: [{ name: 'main.js', type: 'esModule', text: WORKER_SOURCE }],
    bindings,
  })
  await applied(deployed.revision)

  await waitFor(
    async () => {
      const response = await ingress(host, '/ready').catch(() => null)
      if (!response || response.status !== 200) return false
      const ready = JSON.parse(response.body)
      return ready.cosine === true && ready.euclidean === true && ready.dot === true
    },
    'vectorize worker ingress ready',
    120000,
    500
  )

  // Undeclared indexes are stopped at admission. There is intentionally no
  // workerd-visible "query a nonexistent index" state to manufacture: the
  // signed spec can only reference rows that exist in this team/cell.
  const missingIndexId = 'e'.repeat(26)
  const missingBinding = await api('GET', `${root}/vectorize/indexes/${missingIndexId}/binding`)
  assert.equal(missingBinding.status, 404, JSON.stringify(missingBinding.body))
  assert.match(missingBinding.body?.error?.message ?? '', /Vectorize index not found/)
  const rejectedDeploy = await api('POST', path + '/deploy-source', {
    compatibilityDate: '2025-04-01',
    modules: [{ name: 'main.js', type: 'esModule', text: WORKER_SOURCE }],
    bindings: [
      {
        name: 'VXMISSING',
        type: 'VECTORIZE',
        resourceId: missingIndexId,
        indexName: 'missing-index',
        dimensions: DIMENSIONS,
        metric: 'cosine',
        permissionRead: true,
        permissionWrite: true,
      },
    ],
  })
  assert.equal(rejectedDeploy.status, 400, JSON.stringify(rejectedDeploy.body))
  assert.match(
    rejectedDeploy.body?.error?.message ?? '',
    /Vectorize index is not declared/,
    'a well-formed undeclared index id must be a typed admission error'
  )

  async function queryMetric(index, extraOptions = {}) {
    return await ok(
      index,
      {
        op: 'query',
        vector: QUERY,
        options: {
          topK: 5,
          returnValues: true,
          returnMetadata: 'all',
          ...extraOptions,
        },
      },
      index + ' query'
    )
  }

  // Synchronous mutation visibility begins at the insert reply itself: no
  // eventually consistent polling is part of the positive assertions below.
  for (const key of ['cosine', 'euclidean', 'dot']) {
    const inserted = await ok(key, { op: 'insert', vectors: FIXTURE }, key + ' initial insert')
    assert.equal(typeof inserted.mutationId, 'string', key + ' insert mutationId')
    assert.ok(inserted.mutationId.length > 0, key + ' insert mutationId nonempty')
  }

  for (const key of ['cosine', 'euclidean', 'dot']) {
    assertMatchSet(
      await queryMetric(key),
      INITIAL_IDS,
      INITIAL_SCORES[key],
      key + ' initial exact-KNN ranking'
    )
  }

  // Namespace and scalar metadata filters are exact scans over the stored
  // rows: main+gold selects alpha/near/orth and excludes both silver mid and
  // other-namespace neg, while preserving score order.
  const filtered = await queryMetric('cosine', {
    namespace: 'main',
    filter: { tier: { $eq: 'gold' } },
  })
  assertMatchSet(
    filtered,
    ['alpha', 'near', 'orth'],
    {
      alpha: INITIAL_SCORES.cosine.alpha,
      near: INITIAL_SCORES.cosine.near,
      orth: INITIAL_SCORES.cosine.orth,
    },
    'cosine namespace+metadata filtered ranking'
  )
  assert.equal(filtered.matches[0].metadata.tier, 'gold')
  assert.equal(filtered.matches[0].metadata.ordinal, 1)
  assert.deepEqual(filtered.matches[0].metadata.tags, ['core', 'x'])

  const byId = await ok(
    'cosine',
    {
      op: 'queryById',
      vectorId: 'alpha',
      options: { topK: 2, returnValues: true, returnMetadata: 'all' },
    },
    'queryById alpha'
  )
  assertMatchSet(
    byId,
    ['alpha', 'near'],
    {
      alpha: INITIAL_SCORES.cosine.alpha,
      near: INITIAL_SCORES.cosine.near,
    },
    'queryById positive ranking'
  )

  // Backend-dir proof complementing the data-plane assertions: the signed
  // index id materialized as exactly the documented sqlite file shape on the
  // dedicated provider volume before the restart test below.
  const tenantStore = '/vectorize-data/store/' + team
  const listed = compose([
    'exec',
    '-T',
    'of-provider',
    '/bin/sh',
    '-c',
    'ls "$1"',
    'sh',
    tenantStore,
  ])
  for (const key of ['cosine', 'euclidean', 'dot']) {
    assert.ok(
      listed.split('\n').includes(indexes[key].index_id + '.vec.db'),
      key + ' index sqlite file missing in ' + tenantStore + ': ' + listed
    )
  }

  // Typed runtime negatives: malformed dimensionality is 3010 in both write
  // and read paths, and an unknown query vector id is 3030. None may become
  // an empty successful match set.
  const badInsert = await typedFailure(
    'cosine',
    { op: 'insert', vectors: [{ id: 'bad-dims', values: [1, 0] }] },
    3010,
    'insert dimension mismatch'
  )
  assert.match(badInsert.error, /VECTOR_INSERT_ERROR/)
  const duplicateInsert = await typedFailure(
    'cosine',
    { op: 'insert', vectors: [{ id: 'alpha', values: [1, 0, 0] }] },
    3020,
    'duplicate insert id'
  )
  assert.match(duplicateInsert.error, /VECTOR_INSERT_ERROR/)
  const badQuery = await typedFailure(
    'cosine',
    { op: 'query', vector: [1, 0], options: { topK: 1 } },
    3010,
    'query dimension mismatch'
  )
  assert.match(badQuery.error, /VECTOR_QUERY_ERROR/)
  const missingVector = await typedFailure(
    'cosine',
    { op: 'queryById', vectorId: 'no-such-vector', options: { topK: 1 } },
    3030,
    'queryById unknown vector'
  )
  assert.match(missingVector.error, /VECTOR_QUERY_ERROR/)

  // Upsert-overwrite is immediately visible: alpha leaves rank 1 and lands
  // between mid and orth at cosine 1/sqrt(2); its metadata replacement is
  // exact, not merged with the old gold/core metadata.
  const upserted = await ok(
    'cosine',
    {
      op: 'upsert',
      vectors: [
        {
          id: 'alpha',
          values: [0.7, 0.7, 0],
          namespace: 'main',
          metadata: { tier: 'bronze', ordinal: 10, tags: ['replacement'] },
        },
      ],
    },
    'alpha upsert overwrite'
  )
  assert.equal(typeof upserted.mutationId, 'string')
  const afterUpsert = await queryMetric('cosine')
  assertMatchSet(
    afterUpsert,
    ['near', 'mid', 'alpha', 'orth', 'neg'],
    {
      near: INITIAL_SCORES.cosine.near,
      mid: INITIAL_SCORES.cosine.mid,
      alpha: MUTATED_COSINE_SCORES.alpha,
      orth: INITIAL_SCORES.cosine.orth,
      neg: INITIAL_SCORES.cosine.neg,
    },
    'post-upsert immediate ranking'
  )
  const alphaAfterUpsert = afterUpsert.matches.find((match) => match.id === 'alpha')
  assert.equal(alphaAfterUpsert.metadata.tier, 'bronze')
  assert.equal(alphaAfterUpsert.metadata.ordinal, 10)
  assert.deepEqual(alphaAfterUpsert.metadata.tags, ['replacement'])

  const gotBeforeDelete = await ok(
    'cosine',
    { op: 'getByIds', ids: ['alpha', 'near', 'missing'] },
    'getByIds before delete'
  )
  assert.deepEqual(
    gotBeforeDelete.map((row) => row.id),
    ['alpha', 'near']
  )
  vectorClose(gotBeforeDelete[0].values, [0.7, 0.7, 0], 'getByIds alpha values')
  assert.equal(gotBeforeDelete[0].metadata.tier, 'bronze')

  const deleted = await ok('cosine', { op: 'deleteByIds', ids: ['near'] }, 'delete near mutation')
  assert.equal(typeof deleted.mutationId, 'string')
  const afterDelete = await queryMetric('cosine')
  assertMatchSet(afterDelete, MUTATED_IDS, MUTATED_COSINE_SCORES, 'post-delete immediate ranking')
  const gotAfterDelete = await ok(
    'cosine',
    { op: 'getByIds', ids: ['near', 'mid'] },
    'getByIds after delete'
  )
  assert.deepEqual(
    gotAfterDelete.map((row) => row.id),
    ['mid'],
    'deleteByIds must remove the row from point lookups as well as scans'
  )

  // Persistence proof: restart the backend process itself. The container id
  // may survive docker restart, so the proof key is the provider PID/start
  // time; the in-memory connection cache cannot survive either way. The same
  // mutated ranking (alpha upserted, near deleted) must come back from the
  // sqlite files.
  const beforeRestart = providerProcess()
  compose(['restart', 'of-provider'])
  await waitProviderHealthy('of-provider healthy after vectorize persistence restart')
  const afterRestart = providerProcess()
  assert.ok(
    afterRestart.pid !== beforeRestart.pid || afterRestart.startedAt !== beforeRestart.startedAt,
    `of-provider did not restart: before ${JSON.stringify(beforeRestart)} after ${JSON.stringify(afterRestart)}`
  )

  const persisted = await waitFor(
    async () => {
      try {
        const current = await queryMetric('cosine')
        assertMatchSet(
          current,
          MUTATED_IDS,
          MUTATED_COSINE_SCORES,
          'post-restart persisted ranking'
        )
        return current
      } catch {
        return false
      }
    },
    'vectorize sqlite state serving after of-provider restart',
    60000,
    1000
  )
  assertMatchSet(persisted, MUTATED_IDS, MUTATED_COSINE_SCORES, 'persisted exact ranking')

  // Index lifecycle is part of the topology wiring: deletion must refuse a
  // referenced index, then — once the owning worker and its cascaded versions
  // are gone — the cell's STORAGE_PURGE executor must physically remove the
  // sqlite files from the same dedicated volume. This is what makes the
  // vectorizePurge capability bit asserted at the start honest.
  const referencedDelete = await api(
    'DELETE',
    root + '/vectorize/indexes/' + indexes.cosine.index_id
  )
  assert.equal(referencedDelete.status, 409, JSON.stringify(referencedDelete.body))
  assert.match(
    referencedDelete.body?.error?.message ?? '',
    /Vectorize index is referenced by a version/
  )

  const deletedWorker = await data('DELETE', path)
  assert.equal(deletedWorker.deleted, true)
  await applied(deletedWorker.revision)

  const purgeStarted = await data('DELETE', root + '/vectorize/indexes/' + indexes.cosine.index_id)
  assert.equal(purgeStarted.status, 'PURGE_PENDING')
  assert.equal(purgeStarted.channel, 'cell')
  assert.equal(typeof purgeStarted.opId, 'string')
  const purgeOp = await waitFor(
    async () => {
      const found = await data('GET', root + '/ops/' + purgeStarted.opId)
      if (found.op.status === 'FAILED') {
        throw new Error('vectorize purge failed: ' + (found.op.error ?? 'no error'))
      }
      return found.op.status !== 'PENDING' && found.op
    },
    'vectorize storage purge terminal',
    120000,
    1000
  )
  assert.equal(purgeOp.status, 'DONE')
  assert.equal(purgeOp.result?.complete, true)
  assert.ok(
    Number(purgeOp.result?.deletedKeys) >= 1,
    'vectorize purge must delete at least the index db file: ' + JSON.stringify(purgeOp.result)
  )
  const purgedBinding = await api(
    'GET',
    root + '/vectorize/indexes/' + indexes.cosine.index_id + '/binding'
  )
  assert.equal(purgedBinding.status, 404, JSON.stringify(purgedBinding.body))
  const afterPurgeListing = compose([
    'exec',
    '-T',
    'of-provider',
    '/bin/sh',
    '-c',
    'ls "$1"',
    'sh',
    tenantStore,
  ])
  assert.ok(
    !afterPurgeListing.split('\n').some((file) => file.startsWith(indexes.cosine.index_id)),
    'purged vectorize index files must be gone from the provider volume: ' + afterPurgeListing
  )
}
