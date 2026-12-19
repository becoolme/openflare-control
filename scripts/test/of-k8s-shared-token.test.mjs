import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cachePurgeFailures, trafficAnalyticsFailures } from '../of-k8s-check.mjs'

const cm = (toml) => `---
apiVersion: v1
kind: ConfigMap
metadata: {name: cell-config}
data:
  cell-controller.toml: |
${toml
  .split('\n')
  .map((l) => `    ${l}`)
  .join('\n')}
`
const dep = (hostEnv = [], ctlEnv = []) => `---
apiVersion: apps/v1
kind: Deployment
metadata: {name: of-host}
spec:
  template:
    spec:
      containers:
        - name: of-host
          image: x
          env: ${JSON.stringify(hostEnv)}
        - name: cell-controller
          image: x
          env: ${JSON.stringify(ctlEnv)}
`
const ref = (name, key) => ({
  name,
  valueFrom: { secretKeyRef: { name: 'of-secrets', key, optional: true } },
})
const TA = ref('OF_TRAFFIC_ANALYTICS_TOKEN', 'traffic-analytics-token')
const CP = ref('OF_CACHE_PURGE_TOKEN', 'cache-purge-token')

test('traffic_analytics: both containers wired passes', () => {
  const toml = '[traffic_analytics]\ntokenEnv = "OF_TRAFFIC_ANALYTICS_TOKEN"\nintervalSecs = 30'
  assert.deepEqual(trafficAnalyticsFailures(dep([TA], [TA]) + cm(toml)), [])
})

test('traffic_analytics: omitted tokenEnv uses the runtime default', () => {
  assert.deepEqual(trafficAnalyticsFailures(dep([TA], [TA]) + cm('[traffic_analytics]')), [])
})

test('traffic_analytics: one side missing is half-wired', () => {
  const out = trafficAnalyticsFailures(dep([TA], []) + cm('[traffic_analytics]')).join('\n')
  assert.match(out, /container cell-controller has no env OF_TRAFFIC_ANALYTICS_TOKEN/)
  assert.doesNotMatch(out, /container of-host has no env/)
})

test('traffic_analytics: a renamed tokenEnv is rejected', () => {
  const toml = '[traffic_analytics]\ntokenEnv = "OTHER"'
  assert.match(
    trafficAnalyticsFailures(dep([TA], [TA]) + cm(toml)).join('\n'),
    /tokenEnv must be OF_TRAFFIC_ANALYTICS_TOKEN/
  )
})

test('traffic_analytics: absent section asserts nothing', () => {
  assert.deepEqual(trafficAnalyticsFailures(dep() + cm('[cache_purge]\ntokenEnv = "X"')), [])
})

test('cache_purge: still pinned and still requires tokenEnv', () => {
  const ok = '[cache_purge]\ntokenEnv = "OF_CACHE_PURGE_TOKEN"'
  assert.deepEqual(cachePurgeFailures(dep([CP], [CP]) + cm(ok)), [])
  assert.match(
    cachePurgeFailures(dep([CP], [CP]) + cm('[cache_purge]\ntimeoutMs = 5000')).join('\n'),
    /tokenEnv must be OF_CACHE_PURGE_TOKEN/
  )
  assert.match(
    cachePurgeFailures(dep([], [CP]) + cm(ok)).join('\n'),
    /container of-host has no env OF_CACHE_PURGE_TOKEN — the purge channel is half-wired/
  )
})
