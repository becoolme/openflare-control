import test from 'node:test'
import assert from 'node:assert/strict'
import { BuildCacheMetrics } from 'openflare-build-cache'
import { startBuildCacheMetricsServer } from '../lib/cacheMetricsServer.mjs'

test('metrics endpoint serves Prometheus text on loopback only', async () => {
  const metrics = new BuildCacheMetrics({ maxOwnerLabelSets: 1 })
  metrics.recordBuild({ outcome: 'cold', hitSteps: 0, missSteps: 2 })
  metrics.recordBuild({ outcome: 'hit', hitSteps: 2, missSteps: 0 })
  metrics.setSnapshot({
    entries: [
      {
        owner: { teamId: 'team-a', projectId: 'prj_1', containerId: 'ctr_1' },
        sizeBytes: 10,
      },
      {
        owner: { teamId: 'team-b', projectId: 'prj_2', containerId: 'ctr_2' },
        sizeBytes: 20,
      },
    ],
    protectedEntries: 1,
  })
  const started = await startBuildCacheMetricsServer({ metrics, port: 0 })
  try {
    assert.equal(started.host, '127.0.0.1')
    assert.ok(started.port > 0)
    const base = `http://127.0.0.1:${started.port}`

    const res = await fetch(`${base}/metrics`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/)
    const body = await res.text()
    assert.match(body, /openflare_build_cache_steps_total\{result="hit"\} 2/)
    assert.match(body, /openflare_build_cache_steps_total\{result="miss"\} 2/)
    assert.match(body, /openflare_build_cache_builds_total\{cache="cold"\} 1/)
    assert.match(body, /openflare_build_cache_builds_total\{cache="hit"\} 1/)
    // Cardinality cap of one: the larger owner keeps its labels, the other
    // aggregates into `other`.
    assert.match(
      body,
      /openflare_build_cache_size_bytes\{team_id="team-b",project_id="prj_2",container_id="ctr_2"\} 20/
    )
    assert.match(
      body,
      /openflare_build_cache_size_bytes\{team_id="other",project_id="other",container_id="other"\} 10/
    )
    assert.match(body, /openflare_build_cache_entries 2/)
    assert.match(body, /openflare_build_cache_protected_entries 1/)

    const missing = await fetch(`${base}/healthz`)
    assert.equal(missing.status, 404)
    await missing.text()

    const posted = await fetch(`${base}/metrics`, { method: 'POST' })
    assert.equal(posted.status, 405)
    assert.equal(posted.headers.get('allow'), 'GET')
    await posted.text()
  } finally {
    await started.close()
  }
  // After close the loopback listener is gone.
  await assert.rejects(() => fetch(`http://127.0.0.1:${started.port}/metrics`))
})

test('metrics server rejects an out-of-range port', async () => {
  const metrics = new BuildCacheMetrics()
  await assert.rejects(
    () => startBuildCacheMetricsServer({ metrics, port: 65_536 }),
    /between 0 and 65535/
  )
})
