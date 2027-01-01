import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertMetricSomeGte,
  assertMetricSum,
  assertRecipe,
  resolveRecipe,
  runLiveRecipe,
  validateLiveRecipe,
  websocketExchange,
} from '../lib/live-recipes.mjs'
test('live recipe assertions reject wrong observations, missing rows and malformed numbers', () => {
  assertRecipe({ rows: [{ n: 42 }] }, [{ path: 'rows.0.n', value: 42 }])
  for (const body of [{ rows: [{ n: 41 }] }, { rows: [] }, {}])
    assert.throws(() => assertRecipe(body, [{ path: 'rows.0.n', value: 42 }]))
  for (const v of [NaN, '42', null, undefined])
    assert.throws(() => assertRecipe({ n: v }, [{ path: 'n', op: 'gte', value: 1 }]))
  assert.throws(() => assertRecipe({}, []))
  assert.throws(() => assertRecipe({}, [{ op: 'unknown' }]))
})
test('references preserve types and fail on missing provisioned resources', () => {
  assert.deepEqual(
    resolveRecipe(
      { id: { $ref: 'resource.id' }, name: '{{team}}-test' },
      { resource: { id: 42 }, team: 't' }
    ),
    { id: 42, name: 't-test' }
  )
  assert.throws(() => resolveRecipe({ $ref: 'resource.id' }, {}))
  assert.throws(() => resolveRecipe('{{missing}}', {}))
})

test('expanded array field paths do not invent rows for empty/missing series', async () => {
  const { recipeValues } = await import('../lib/live-recipes.mjs')
  assert.deepEqual(recipeValues({ instances: [] }, 'instances[].id'), [])
  assert.deepEqual(recipeValues({}, 'instances[].id'), [])
  assert.deepEqual(recipeValues({ instances: [{ id: 'a' }, { id: 'b' }] }, 'instances[].id'), [
    'a',
    'b',
  ])
})

test('recipe generation rejects empty, unknown, duplicate and mutating polling plans', async () => {
  const { validateLiveRecipe } = await import('../lib/live-recipes.mjs')
  for (const recipe of [
    [],
    [{ id: 'a', op: 'unknown' }],
    [
      { id: 'a', op: 'worker' },
      { id: 'a', op: 'worker' },
    ],
    [{ id: 'a', op: 'api', method: 'POST', wait: true }],
    [{ id: 'a', op: 'request' }],
  ])
    assert.throws(() => validateLiveRecipe({ recipe }))
})

test('SMTP assertion decodes the actual MIME wire and rejects wrong or invalid payloads', () => {
  const mime = (text) =>
    'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' +
    Buffer.from(text).toString('base64')
  assertRecipe({ body: mime('matrix 中文') }, [
    { path: 'body', op: 'mimeText', value: 'matrix 中文' },
  ])
  for (const body of [mime('different'), mime('matrix 中文') + '!', 'matrix 中文'])
    assert.throws(() =>
      assertRecipe({ body }, [{ path: 'body', op: 'mimeText', value: 'matrix 中文' }])
    )
})

test('all checked-in binding and metric recipes use registered operations and assertions', async () => {
  const { readFileSync } = await import('node:fs')
  const { validateLiveRecipe } = await import('../lib/live-recipes.mjs')
  for (const file of [
    '../../contract/definitions/extended-binding-smokes.v1.json',
    '../../contract/metric-scenarios.v1.json',
  ])
    for (const scenario of JSON.parse(readFileSync(new URL(file, import.meta.url))).scenarios)
      if (scenario.recipe) validateLiveRecipe(scenario)
})

test('checked-in recipe worker sources never spin on the clock', async () => {
  // workerd freezes Date.now()/performance.now() while JavaScript runs
  // (precise_timers is experimental and off), so `while (now() < until)`
  // never exits. At module scope that hangs the host's preflight
  // `workerd test` check until it times out, and the publication never
  // converges. CPU burners must use a bounded iteration count instead.
  // A clock-bounded loop that awaits inside its body is fine: each await
  // yields to the event loop and the clock advances.
  const { readFileSync } = await import('node:fs')
  const busyClockLoops = (source) => {
    const found = []
    const head = /while\s*\(([^)]*(?:performance|Date)\.now\(\)[^)]*)\)\s*/g
    for (let m; (m = head.exec(source));) {
      let body = ';'
      if (source[head.lastIndex] === '{') {
        let depth = 0
        let i = head.lastIndex
        for (; i < source.length; i++) {
          if (source[i] === '{') depth++
          else if (source[i] === '}' && --depth === 0) break
        }
        body = source.slice(head.lastIndex, i + 1)
      }
      if (!/\bawait\b/.test(body)) found.push(m[0] + body)
    }
    return found
  }
  assert.equal(busyClockLoops('while(performance.now()<u){}').length, 1)
  assert.equal(busyClockLoops('while (Date.now() < u) x++;').length, 1)
  assert.equal(busyClockLoops('while(Date.now()<u){f({a:1});await sleep(1)}').length, 0)
  for (const file of [
    '../../contract/definitions/extended-binding-smokes.v1.json',
    '../../contract/metric-scenarios.v1.json',
  ])
    for (const scenario of JSON.parse(readFileSync(new URL(file, import.meta.url))).scenarios)
      for (const step of scenario.recipe ?? [])
        if (typeof step.source === 'string')
          assert.deepEqual(
            busyClockLoops(step.source),
            [],
            `${scenario.id}.${step.id} spins on the clock`
          )
})

test('metric sum assertions require the exact total over observed bucket values', async () => {
  const a = { path: 'points[].subrequests.kv', op: 'sumEqual', value: 3 }
  assertMetricSum([1, 2], a)
  // A bucket without the key contributes zero; the total must still be exact.
  assertMetricSum([undefined, 3], a)
  for (const values of [[], [undefined], [1, 1], [4], [1, '2'], [1, null], [1, NaN], [1, Infinity]])
    assert.throws(() => assertMetricSum(values, a))
  assert.throws(() => assertMetricSum([3], { ...a, value: '3' }))
  assert.throws(() => assertMetricSum([3], { ...a, op: 'gte' }))
})

test('metric someGte assertions need a real finite value and skip missing buckets', () => {
  const a = { path: 'points[].cpuMs', op: 'someGte', value: 1 }
  assertMetricSomeGte([null, 0, 2], a)
  for (const values of [[], [null, undefined], [0, 0], ['2'], [2, NaN], [2, Infinity]])
    assert.throws(() => assertMetricSomeGte(values, a))
  assert.throws(() => assertMetricSomeGte([2], { ...a, value: '1' }))
  assert.throws(() => assertMetricSomeGte([2], { ...a, op: 'gte' }))
})

test('gteOrNull accepts an unreported measurement but not an absent or malformed one', () => {
  const a = { path: 'cpuMs', op: 'gteOrNull', value: 0 }
  for (const cpuMs of [null, 0, 3]) assertRecipe({ cpuMs }, [a])
  for (const body of [{}, { cpuMs: -1 }, { cpuMs: '3' }, { cpuMs: NaN }])
    assert.throws(() => assertRecipe(body, [a]), /nullable lower bound/)
  assert.throws(() =>
    validateLiveRecipe({
      recipe: [{ id: 'm', op: 'metric', assertions: [{ ...a, value: undefined }] }],
    })
  )
})

test('someGte is a metric-only assertion bounded to a finite measure', () => {
  const metric = (assertions) => ({ recipe: [{ id: 'm', op: 'metric', assertions }] })
  validateLiveRecipe(
    metric([{ path: 'points[].cpuMs', op: 'someGte', value: 1, proof: 'observation' }])
  )
  assert.throws(() =>
    validateLiveRecipe({
      recipe: [
        {
          id: 'r',
          op: 'request',
          assertions: [{ path: 'n', op: 'someGte', value: 1 }],
        },
      ],
    })
  )
  for (const value of [undefined, '1', NaN, Infinity])
    assert.throws(() =>
      validateLiveRecipe(
        metric([{ path: 'points[].cpuMs', op: 'someGte', value, proof: 'observation' }])
      )
    )
})

test('metric someGte assertions run end to end through a live recipe metric step', async () => {
  const scenario = () => ({
    id: 'metrics.worker.cpu-and-cold-starts',
    recipe: [
      {
        id: 'series',
        op: 'metric',
        endpoint: 'usageSeries',
        path: '/series',
        assertions: [
          {
            path: 'points[].cpuMs',
            op: 'someGte',
            value: 1,
            proof: 'observation',
          },
        ],
      },
    ],
  })
  const run = (points) =>
    runLiveRecipe({
      scenario: scenario(),
      api: async () => ({ status: 200, body: { data: { points } } }),
      waitFor: async (fn) => fn(),
      ingress: async () => {
        throw new Error('ingress unused')
      },
      cell: 'local',
      team: 'team-a',
      name: 'app',
      ingressUrl: 'http://127.0.0.1:8080',
    })
  const ok = await run([{ cpuMs: null }, { cpuMs: 0 }, { cpuMs: 2 }])
  assert.equal(ok.metricChecks[0].status, 'passed')
  assert.deepEqual(ok.metricChecks[0].observedValues, [null, 0, 2])
  await assert.rejects(() => run([{ cpuMs: null }, { cpuMs: 0 }]))
  await assert.rejects(() => run([]))
})

test('metric sum assertions run end to end through a live recipe metric step', async () => {
  const scenario = () => ({
    id: 'metrics.binding.subrequest-accounting',
    recipe: [
      {
        id: 'series-ledger',
        op: 'metric',
        endpoint: 'usageSeries',
        path: '/series',
        assertions: [
          {
            path: 'points[].subrequests.kv',
            op: 'sumEqual',
            value: 3,
            proof: 'event',
            inventoryPath: 'points[].subrequests',
          },
        ],
      },
    ],
  })
  const run = (points) =>
    runLiveRecipe({
      scenario: scenario(),
      api: async () => ({ status: 200, body: { data: { points } } }),
      waitFor: async (fn) => fn(),
      ingress: async () => {
        throw new Error('ingress unused')
      },
      cell: 'local',
      team: 'team-a',
      name: 'app',
      ingressUrl: 'http://127.0.0.1:8080',
    })
  const ok = await run([{ subrequests: { kv: 1 } }, { subrequests: { kv: 2 } }])
  assert.deepEqual(ok.metricChecks, [
    {
      endpoint: 'usageSeries',
      path: 'points[].subrequests.kv',
      proof: 'event',
      status: 'passed',
      sampledAt: null,
      observedValues: [1, 2],
    },
  ])
  const withEmptyBucket = await run([{ subrequests: {} }, { subrequests: { kv: 3 } }])
  assert.deepEqual(withEmptyBucket.metricChecks[0].observedValues, [3])
  // A series that only proves some traffic (>= 1) must not satisfy an exact
  // total, and a missing key must not be read as a passing zero-only series.
  await assert.rejects(() => run([{ subrequests: { kv: 1 } }]))
  await assert.rejects(() => run([{ subrequests: {} }]))
  await assert.rejects(() => run([]))
})

test('container cgroup scenario creates the container with a complete create body', async () => {
  // Regression guard for the defect that kept this scenario from ever
  // passing: the create body omitted the required `instance` field, so
  // the plane rejected the create before any cgroup sample existed.
  // The strict release lane proved the full body live; this keeps the
  // declared shape honest in fast local checks.
  const { readFileSync } = await import('node:fs')
  const scenarios = JSON.parse(
    readFileSync(new URL('../../contract/metric-scenarios.v1.json', import.meta.url), 'utf8')
  ).scenarios
  const scenario = scenarios.find((s) => s.id === 'metrics.container.real-cgroup-sample')
  assert.ok(scenario, 'container cgroup scenario must be declared')
  const create = scenario.recipe.find((s) => s.id === 'create-container')
  assert.equal(create.op, 'api')
  assert.equal(typeof create.body.instance, 'string')
  assert.ok(create.body.instance.length > 0, 'create body must name an instance preset')
  assert.equal(create.body.image, '{{containerImage}}')
  assert.deepEqual(create.body.ports, [{ name: 'http', containerPort: 80 }])
})

test('sumEqual is a metric-only assertion with a finite expected total', () => {
  const metric = (assertions) => ({ recipe: [{ id: 'm', op: 'metric', assertions }] })
  validateLiveRecipe(metric([{ path: 'points[].n', op: 'sumEqual', value: 3, proof: 'event' }]))
  assert.throws(() =>
    validateLiveRecipe({
      recipe: [
        {
          id: 'r',
          op: 'request',
          assertions: [{ path: 'n', op: 'sumEqual', value: 3 }],
        },
      ],
    })
  )
  for (const value of [undefined, '3', NaN, Infinity])
    assert.throws(() =>
      validateLiveRecipe(metric([{ path: 'points[].n', op: 'sumEqual', value, proof: 'event' }]))
    )
})

test('sample assertions require real finite values and never count chart null padding', async () => {
  const { observedMetricValues } = await import('../lib/live-recipes.mjs')
  const a = { path: 'series[].points[].v', samples: 'observed' }
  assert.deepEqual(observedMetricValues([null, 0, 42], a), [0, 42])
  for (const values of [[], [null, null]]) assert.throws(() => observedMetricValues(values, a))
  for (const v of observedMetricValues([undefined, NaN, '42'], a))
    assert.throws(() => assertRecipe({ v }, [{ path: 'v', op: 'gte', value: 0 }]))
  assert.throws(() => observedMetricValues([1], { path: 'unrelated', samples: 'observed' }))
})

test('restart recipes cannot target unrelated services or poll a mutation', async () => {
  const { validateLiveRecipe } = await import('../lib/live-recipes.mjs')
  validateLiveRecipe({ recipe: [{ id: 'restart-sql', op: 'restart', services: ['of-sql'] }] })
  for (const services of [[], ['plane'], ['of-host'], ['of-sql', 'plane'], ['of-sql', 'of-sql']])
    assert.throws(() =>
      validateLiveRecipe({ recipe: [{ id: 'restart', op: 'restart', services }] })
    )
  assert.throws(() =>
    validateLiveRecipe({
      recipe: [{ id: 'restart', op: 'restart', services: ['of-sql'], wait: true }],
    })
  )
})

test('post-restart evidence rejects cached, missing and invalid source timestamps', async () => {
  const { assertFreshMetric } = await import('../lib/live-recipes.mjs')
  const boundary = Date.parse('2026-12-07T01:00:00.000Z')
  assertFreshMetric({ sampledAt: '2026-12-07T01:00:00.001Z' }, boundary)
  for (const sampledAt of [
    undefined,
    null,
    0,
    'invalid',
    '2026-12-07T00:59:59Z',
    '2026-12-07T01:00:00.000Z',
  ])
    assert.throws(() => assertFreshMetric({ sampledAt }, boundary))
  for (const invalid of [undefined, null, '1', NaN, Infinity, 0, -1])
    assert.throws(() => assertFreshMetric({ sampledAt: '2026-12-07T01:00:00.001Z' }, invalid))
})

// WebSocket peer-budget contracts: the exchange drives a deterministic echo
// conversation, so extra or oversized peer traffic is misbehavior by
// definition and must be rejected and terminated rather than buffered
// without bound inside the 12-second timer window.
const wsServer = async (behave) => {
  const { WebSocketServer } = await import('ws')
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  server.on('connection', (socket) => behave(socket))
  await new Promise((resolve) => server.on('listening', resolve))
  return server
}

test('websocketExchange resolves a well-behaved echo conversation', async () => {
  const server = await wsServer((socket) => {
    socket.on('message', (data) => socket.send(`echo:${data}`))
  })
  try {
    const { port } = server.address()
    const result = await websocketExchange(`ws://127.0.0.1:${port}`, 'x.test', ['a', 'b'])
    assert.deepEqual(result.messages, ['echo:a', 'echo:b'])
    assert.equal(result.closeCode, 1000)
  } finally {
    server.close()
  }
})

test('websocketExchange rejects a peer that exceeds the byte budget', async () => {
  const server = await wsServer((socket) => {
    socket.on('message', () => {
      // One oversized blast instead of an echo: the observed-bytes budget
      // must trip well before this can accumulate in memory.
      socket.send('x'.repeat(2 * 1024 * 1024))
    })
  })
  try {
    const { port } = server.address()
    await assert.rejects(
      websocketExchange(`ws://127.0.0.1:${port}`, 'x.test', ['a']),
      /byte budget/
    )
  } finally {
    server.close()
  }
})

test('websocketExchange rejects a peer that floods more messages than the recipe expects', async () => {
  const server = await wsServer((socket) => {
    socket.on('message', () => {
      // Spam without ever following the echo protocol: count exceeds the
      // one-message recipe almost immediately.
      for (let i = 0; i < 50; i += 1) socket.send(`flood-${i}`)
    })
  })
  try {
    const { port } = server.address()
    await assert.rejects(
      websocketExchange(`ws://127.0.0.1:${port}`, 'x.test', ['a']),
      /more messages than the recipe expects/
    )
  } finally {
    server.close()
  }
})
