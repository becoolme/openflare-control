import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { metricField } from './metric-delta.mjs'
import { probePublicationConverged } from './publication-convergence.mjs'
export function valueAt(value, path = '') {
  return path ? path.split('.').reduce((v, k) => v?.[k], value) : value
}
export function resolveRecipe(value, vars) {
  if (Array.isArray(value)) return value.map((v) => resolveRecipe(v, vars))
  if (value && typeof value === 'object') {
    if (Object.keys(value).length === 1 && value.$ref) {
      const v = valueAt(vars, value.$ref)
      assert.notEqual(v, undefined, `missing recipe ref ${value.$ref}`)
      return v
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRecipe(v, vars)]))
  }
  return typeof value === 'string'
    ? value.replace(/\{\{([\w.]+)\}\}/g, (_, key) => {
        const v = valueAt(vars, key)
        assert.notEqual(v, undefined, `missing recipe ref ${key}`)
        return String(v)
      })
    : value
}
export function recipeValues(body, path) {
  if (!path) return [body]
  let values = [body]
  for (const part of path.split('.')) {
    const array = part.endsWith('[]'),
      key = array ? part.slice(0, -2) : part
    values = values.flatMap((value) =>
      array ? (Array.isArray(value?.[key]) ? value[key] : []) : [value?.[key]]
    )
  }
  return values
}
export function assertFreshMetric(body, afterMs) {
  assert.ok(Number.isSafeInteger(afterMs) && afterMs > 0, 'metric freshness boundary invalid')
  assert.equal(typeof body.sampledAt, 'string', 'metric source timestamp missing')
  const sampledAtMs = Date.parse(body.sampledAt)
  assert.ok(
    Number.isFinite(sampledAtMs) && sampledAtMs > afterMs,
    'metric sample predates completed action'
  )
}
/**
 * Exact total over a per-bucket series (e.g. points[].subrequests.kv). A
 * bucket without the key contributes zero, but at least one observed finite
 * value is required and every observed value must be a finite number, so a
 * missing or malformed series can never sum to the expected total by
 * accident. The caller polls (wait) until the preceding exact ledger
 * assertions have landed in the same rollups this series reads.
 */
export function assertMetricSum(values, assertion) {
  assert.equal(assertion.op, 'sumEqual', 'metric sum requires the sumEqual op')
  assert.ok(
    typeof assertion.value === 'number' && Number.isFinite(assertion.value),
    `metric sum ${assertion.path} requires a finite expected total`
  )
  const observed = values.filter((value) => value !== undefined)
  assert.ok(observed.length > 0, `metric sum ${assertion.path} has no observed values`)
  for (const value of observed)
    assert.ok(
      typeof value === 'number' && Number.isFinite(value),
      `metric sum ${assertion.path} observed a non-numeric value`
    )
  assert.equal(
    observed.reduce((sum, value) => sum + value, 0),
    assertion.value,
    `metric sum ${assertion.path}`
  )
}
/**
 * At least one observed value reaches the bound. Missing series buckets
 * (null/undefined) are skipped, but every present value must be a finite
 * number, and an all-missing or all-below series fails.
 */
export function assertMetricSomeGte(values, assertion) {
  assert.equal(assertion.op, 'someGte', 'metric any-value bound requires the someGte op')
  assert.ok(
    typeof assertion.value === 'number' && Number.isFinite(assertion.value),
    `metric bound ${assertion.path} requires a finite expected minimum`
  )
  let matched = false
  for (const value of values) {
    if (value === null || value === undefined) continue
    assert.ok(
      typeof value === 'number' && Number.isFinite(value),
      `metric ${assertion.path} observed a non-numeric value`
    )
    if (value >= assertion.value) matched = true
  }
  assert.ok(matched, `metric ${assertion.path} has no observed value >= ${assertion.value}`)
}
export function observedMetricValues(values, assertion) {
  if (assertion.samples === undefined) return values
  assert.equal(assertion.samples, 'observed', 'unknown metric sample selection')
  assert.ok(assertion.path.endsWith('.points[].v'), 'sample selection requires a series value')
  const observed = values.filter((value) => value !== null)
  assert.ok(observed.length > 0, 'metric series contains no observed samples')
  return observed
}
export function assertRecipe(body, assertions) {
  assert.ok(assertions?.length, 'recipe requires assertions')
  for (const a of assertions) {
    const v = valueAt(body, a.path)
    switch (a.op ?? 'equal') {
      case 'equal':
        assert.deepEqual(v, a.value, `recipe field ${a.path ?? '<root>'}`)
        break
      case 'mimeText': {
        assert.ok(typeof v === 'string', 'MIME message required')
        const split = v.indexOf('\r\n\r\n')
        assert.ok(split >= 0, 'MIME header/body separator required')
        const headers = v.slice(0, split),
          encoded = v.slice(split + 4).replace(/\s/g, '')
        assert.match(headers, /^Content-Type:\s*text\/plain[;\r\n]/im)
        assert.match(headers, /^Content-Transfer-Encoding:\s*base64\s*$/im)
        const bytes = Buffer.from(encoded, 'base64')
        assert.equal(bytes.toString('base64'), encoded, 'invalid MIME base64')
        assert.equal(bytes.toString('utf8'), a.value, 'SMTP plaintext mismatch')
        break
      }
      case 'type':
        assert.ok(
          a.value === 'array'
            ? Array.isArray(v)
            : a.value === 'object'
              ? v !== null && typeof v === 'object' && !Array.isArray(v)
              : typeof v === a.value,
          `recipe type ${a.path}`
        )
        break
      case 'iso':
        assert.ok(
          typeof v === 'string' && Number.isFinite(Date.parse(v)),
          `recipe timestamp ${a.path}`
        )
        break
      case 'gte':
        assert.ok(
          typeof v === 'number' && Number.isFinite(v) && v >= a.value,
          `recipe lower bound ${a.path}`
        )
        break
      // For a measurement the runtime may not report: null is a valid reading,
      // but an absent field or a malformed value is not.
      case 'gteOrNull':
        assert.ok(
          v === null || (typeof v === 'number' && Number.isFinite(v) && v >= a.value),
          `recipe nullable lower bound ${a.path}`
        )
        break
      case 'match':
        assert.ok(typeof v === 'string' && new RegExp(a.value).test(v), `recipe pattern ${a.path}`)
        break
      case 'includes':
        assert.ok(
          (typeof v === 'string' || Array.isArray(v)) && v.includes(a.value),
          `recipe includes ${a.path}`
        )
        break
      case 'absentText':
        assert.ok(!JSON.stringify(body).includes(a.value), 'recipe leaked protected value')
        break
      default:
        throw new Error(`unknown recipe assertion ${a.op}`)
    }
  }
}
// Echo payloads in live recipes are small recipe-controlled strings. A peer
// that floods or balloons messages is misbehaving by definition, so observed
// traffic is bounded in both count and bytes instead of only by the timer.
const MAX_WS_OBSERVED_BYTES = 1024 * 1024

export function websocketExchange(url, host, messages) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { host }, handshakeTimeout: 10000 })
    const observed = []
    let observedBytes = 0
    const timer = setTimeout(() => ws.terminate(), 12000)
    ws.on('open', () => ws.send(messages[0]))
    ws.on('message', (v) => {
      observedBytes += v.length
      if (observedBytes > MAX_WS_OBSERVED_BYTES) {
        // Reject before terminating so the close handler cannot mask the
        // real cause behind an abnormal close-code assertion.
        reject(new Error(`websocket peer exceeded the ${MAX_WS_OBSERVED_BYTES}-byte budget`))
        ws.terminate()
        return
      }
      if (observed.length >= messages.length) {
        reject(new Error('websocket peer sent more messages than the recipe expects'))
        ws.terminate()
        return
      }
      observed.push(v.toString())
      if (observed.length === messages.length) ws.close(1000, 'done')
      else ws.send(messages[observed.length])
    })
    ws.on('error', reject)
    ws.on('close', (code) => {
      clearTimeout(timer)
      try {
        assert.equal(code, 1000)
        assert.deepEqual(
          observed,
          messages.map((x) => `echo:${x}`)
        )
        resolve({ messages: observed, closeCode: code })
      } catch (e) {
        reject(e)
      }
    })
  })
}
export function validateLiveRecipe(scenario) {
  assert.ok(
    Array.isArray(scenario.recipe) && scenario.recipe.length > 0,
    'live recipe must contain steps'
  )
  const allowed = new Set([
    'worker',
    'api',
    'fixture',
    'deploy',
    'publish',
    'request',
    'websocket',
    'analyticsQuery',
    'metric',
    'requireCapability',
    'restart',
  ])
  const seen = new Set()
  for (const step of scenario.recipe) {
    assert.ok(
      typeof step.id === 'string' && step.id && !seen.has(step.id),
      'live recipe step id missing or duplicate'
    )
    seen.add(step.id)
    assert.ok(allowed.has(step.op), `unknown live recipe operation ${step.op}`)
    if (step.op === 'restart') {
      assert.deepEqual(
        step.services,
        ['of-sql'],
        'only the declared disposable SQL service may restart'
      )
      assert.ok(!step.wait, 'restart cannot be polled')
    }
    if (step.wait && step.op === 'api')
      assert.equal(step.method ?? 'GET', 'GET', 'cannot poll a mutating API')
    if (['request', 'websocket', 'analyticsQuery', 'metric'].includes(step.op))
      assert.ok(step.assertions?.length, 'live observation requires assertions')
    for (const a of step.assertions ?? []) {
      assert.ok(
        [
          'equal',
          'type',
          'iso',
          'gte',
          'gteOrNull',
          'match',
          'includes',
          'absentText',
          'mimeText',
          'sumEqual',
          'someGte',
        ].includes(a.op ?? 'equal'),
        'unknown recipe assertion'
      )
      // A sum or any-value bound is only defined over the expanded values of
      // a metric step; anywhere else it would silently read a single raw field.
      assert.ok(
        !['sumEqual', 'someGte'].includes(a.op ?? 'equal') || step.op === 'metric',
        `${a.op} assertion requires a metric step`
      )
      if ((a.op ?? 'equal') === 'sumEqual')
        assert.ok(
          typeof a.value === 'number' && Number.isFinite(a.value),
          'sumEqual requires a finite expected total'
        )
      if (a.op === 'someGte' || a.op === 'gteOrNull')
        assert.ok(
          typeof a.value === 'number' && Number.isFinite(a.value),
          `${a.op} requires a finite expected minimum`
        )
    }
    if (step.op === 'metric')
      for (const a of step.assertions)
        assert.ok(['event', 'observation'].includes(a.proof), 'metric proof must be declared')
  }
}
export async function runLiveRecipe({
  scenario,
  api,
  waitFor,
  ingress,
  cell,
  team,
  name,
  ingressUrl,
}) {
  validateLiveRecipe(scenario)
  const vars = {
    teamHex: Buffer.from(team).toString('hex'),
    containerImage: process.env.CONTRACT_CONTAINER_IMAGE,
    root: `/api/v1/cells/${cell}`,
    team,
    name,
    base: `/api/v1/cells/${cell}/teams/${team}/workers/${name}`,
    fixtureUrl: process.env.CONTRACT_UPSTREAM_URL ?? 'http://127.0.0.1:18889',
  }
  const checks = []
  const metricChecks = []
  const data = async (method, path, body) => {
    const r = await api(method, path, body)
    assert.ok(
      [200, 201, 202].includes(r.status),
      `recipe API ${method} ${path}: ${r.status} ${JSON.stringify(r.body?.error)}`
    )
    return r.body.data
  }
  for (const raw of scenario.recipe) {
    const step = resolveRecipe(raw, vars)
    let value
    const execute = async () => {
      if (step.op === 'requireCapability') {
        const info = await data('GET', vars.root)
        if (info.capabilities?.[step.capability] !== true) {
          throw Object.assign(
            new Error(
              `required cell capability ${step.capability} unavailable; ${scenario.prerequisites?.join('; ') ?? 'enable the real backend'}`
            ),
            { code: 'MATRIX_PREREQUISITE_UNAVAILABLE' }
          )
        }
        return { capability: step.capability, available: true }
      }
      if (step.op === 'restart') {
        const project = process.env.CONTRACT_MATRIX_COMPOSE_PROJECT
        assert.match(
          project ?? '',
          /^[a-z0-9][a-z0-9_-]{0,62}$/,
          'explicit disposable Compose project required'
        )
        const run = promisify(execFile)
        await run('docker', ['compose', '-p', project, 'restart', '--no-deps', ...step.services], {
          timeout: 180000,
          maxBuffer: 1024 * 1024,
        })
        // Inspect the restarted containers; `compose up` can reconcile unrelated
        // network/config changes and is outside a single-service restart.
        const { stdout } = await run('docker', [
          'compose',
          '-p',
          project,
          'ps',
          '-q',
          ...step.services,
        ])
        const ids = stdout.trim().split(/\s+/).filter(Boolean)
        assert.equal(ids.length, step.services.length, 'restarted service container missing')
        await waitFor(
          async () => {
            const { stdout } = await run('docker', [
              'inspect',
              '--format',
              '{{json .State}}',
              ...ids,
            ])
            return stdout
              .trim()
              .split('\n')
              .every((line) => {
                const state = JSON.parse(line)
                return state.Status === 'running' && state.Health?.Status === 'healthy'
              })
          },
          'restarted SQL service health',
          120000
        )
        return { project, services: step.services, restarted: true, completedAtMs: Date.now() }
      }
      if (step.op === 'worker')
        return data('POST', `${vars.root}/workers`, { teamId: team, name: step.name ?? name })
      if (step.op === 'api') {
        const r = await api(step.method ?? 'GET', step.path, step.body)
        assert.equal(
          r.status,
          step.status ?? 200,
          `recipe API status ${step.path}: ${JSON.stringify(r.body?.error)}`
        )
        return r.body?.data
      }
      if (step.op === 'metric') {
        let body = await data('GET', step.path)
        if (step.freshAfter !== undefined) assertFreshMetric(body, step.freshAfter)
        if (step.select) {
          const rows = valueAt(body, step.select.path)
          assert.ok(Array.isArray(rows))
          body = {
            ...body,
            [step.select.path]: rows.filter(
              (row) => valueAt(row, step.select.key) === step.select.value
            ),
          }
        }
        for (const assertion of step.assertions) {
          const values = assertion.path.startsWith('workers[].')
            ? [metricField(body, assertion.path, `${team}:${name}`)]
            : recipeValues(body, assertion.path)
          assert.ok(values.length > 0, `missing metric rows ${assertion.path}`)
          if (assertion.op === 'sumEqual') {
            assertMetricSum(values, assertion)
            continue
          }
          if (assertion.op === 'someGte') {
            assertMetricSomeGte(values, assertion)
            continue
          }
          for (const value of observedMetricValues(values, assertion))
            assertRecipe({ value }, [{ ...assertion, path: 'value' }])
        }
        return body
      }
      if (step.op === 'fixture') {
        const r = await fetch(vars.fixtureUrl + step.path, {
          method: step.method ?? 'GET',
          headers: { 'content-type': 'application/json' },
          body: step.body ? JSON.stringify(step.body) : undefined,
          signal: AbortSignal.timeout(10000),
        })
        assert.equal(r.status, 200)
        return r.json()
      }
      if (step.op === 'deploy') {
        const base = `${vars.root}/teams/${team}/workers/${step.name ?? name}`
        const d = await data('POST', `${base}/deploy-source`, {
          compatibilityDate: '2025-04-01',
          modules: [{ name: 'main.js', type: 'esModule', text: step.source }],
          bindings: step.bindings ?? [],
          ...step.extra,
        })
        await waitFor(
          () => probePublicationConverged({ data, root: vars.root, revision: d.revision }),
          'recipe publication',
          180000
        )
        const detail = await data('GET', base)
        const host = detail.hostnames.find((x) => x.kind === 'MANAGED')?.hostname
        assert.ok(host)
        return { host, workerId: `${team}:${step.name ?? name}`, completedAtMs: Date.now() }
      }
      if (step.op === 'publish') {
        const d = await data('POST', `${vars.root}/publish`, {})
        await waitFor(
          () => probePublicationConverged({ data, root: vars.root, revision: d.revision }),
          'recipe publication',
          180000
        )
        return d
      }
      if (step.op === 'request') {
        const r = await ingress(step.host ?? vars.deployed.host, step.path ?? '/', step.options)
        assert.equal(r.status, step.status ?? 200)
        return step.text ? r.body : JSON.parse(r.body)
      }
      if (step.op === 'websocket')
        return websocketExchange(
          ingressUrl.replace(/^http/, 'ws') + (step.path ?? '/'),
          vars.deployed.host,
          step.messages
        )
      if (step.op === 'analyticsQuery') {
        const d = await data('POST', `${vars.root}/analytics/query`, {
          teamId: team,
          dataset: step.dataset,
          sql: step.sql,
        })
        return waitFor(
          async () => {
            const { op } = await data('GET', `${vars.root}/analytics/ops/${d.opId}`)
            if (op.status === 'FAILED')
              throw new Error(`AE query failed: ${JSON.stringify(op.error)}`)
            return op.status === 'DONE'
              ? { ...op.result, data: JSON.parse(op.result.rows_json) }
              : false
          },
          'AE query completion',
          45000
        )
      }
      throw new Error(`unknown live recipe operation ${step.op}`)
    }
    const check = async () => {
      const v = await execute()
      if (step.assertions && step.op !== 'metric') assertRecipe(v, step.assertions)
      return v
    }
    value = step.wait
      ? await waitFor(check, `recipe ${scenario.id} ${step.id}`, step.timeoutMs ?? 180000, 3000)
      : await check()
    if (step.save) vars[step.save] = value
    if (step.op === 'metric')
      for (const a of step.assertions)
        metricChecks.push({
          endpoint: step.endpoint,
          path: a.path,
          proof: a.proof,
          status: 'passed',
          sampledAt: value.sampledAt ?? null,
          ...(step.freshAfter === undefined ? {} : { requiredAfterMs: step.freshAfter }),
          observedValues: (a.path.startsWith('workers[].')
            ? [metricField(value, a.path, `${team}:${name}`)]
            : recipeValues(value, a.path)
          )
            .filter((v) => v !== undefined && (a.samples !== 'observed' || v !== null))
            .slice(0, 8),
        })
    checks.push({
      id: step.id,
      op: step.op,
      status: 'passed',
      assertions: step.assertions?.length ?? 0,
    })
  }
  return { checks, metricChecks }
}
