import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cacheUpperFailures } from '../vrt-k8s-check.mjs'

const cm = (toml) => `---
apiVersion: v1
kind: ConfigMap
metadata: {name: cell-config}
data:
  vrt-host.toml: |
${toml
  .split('\n')
  .map((l) => `    ${l}`)
  .join('\n')}
`
const dep = (env = []) => `---
apiVersion: apps/v1
kind: Deployment
metadata: {name: vrt-host}
spec:
  template:
    spec:
      containers:
        - name: vrt-host
          image: x
          env: ${JSON.stringify(env)}
`
const CU = '[cache]\nmaxEntryBytes = 1\n[cacheUpper]\ntimeoutMs = 500'

test('cacheUpper: enabled + literal URL passes', () => {
  assert.deepEqual(
    cacheUpperFailures(dep([{ name: 'VRT_CACHE_UPPER_URL', value: 'redis://r:6379/0' }]) + cm(CU)),
    []
  )
})

test('cacheUpper: enabled + secret ref passes', () => {
  assert.deepEqual(
    cacheUpperFailures(
      dep([
        {
          name: 'VRT_CACHE_UPPER_URL',
          valueFrom: { secretKeyRef: { name: 's', key: 'u' } },
        },
      ]) + cm(CU)
    ),
    []
  )
})

test('cacheUpper: enabled without env fails', () => {
  assert.match(cacheUpperFailures(dep([]) + cm(CU)).join('\n'), /no env VRT_CACHE_UPPER_URL/)
})

test('cacheUpper: enabled with empty literal fails', () => {
  assert.match(
    cacheUpperFailures(dep([{ name: 'VRT_CACHE_UPPER_URL', value: '' }]) + cm(CU)).join('\n'),
    /non-empty URL literal/
  )
})

test('cacheUpper: custom urlEnv is honored', () => {
  const toml = '[cacheUpper]\nurlEnv = "MY_CACHE_URL"\n'
  assert.deepEqual(
    cacheUpperFailures(dep([{ name: 'MY_CACHE_URL', value: 'redis://x' }]) + cm(toml)),
    []
  )
  assert.match(
    cacheUpperFailures(dep([{ name: 'VRT_CACHE_UPPER_URL', value: 'redis://x' }]) + cm(toml)).join(
      '\n'
    ),
    /no env MY_CACHE_URL/
  )
})

test('cacheUpper: non-empty env without the section is inert', () => {
  assert.match(
    cacheUpperFailures(
      dep([{ name: 'VRT_CACHE_UPPER_URL', value: 'redis://x' }]) + cm('[assets]\ndir = "/d"')
    ).join('\n'),
    /inert/
  )
})

test('cacheUpper: empty env without the section passes', () => {
  assert.deepEqual(
    cacheUpperFailures(
      dep([{ name: 'VRT_CACHE_UPPER_URL', value: '' }]) + cm('[assets]\ndir = "/d"')
    ),
    []
  )
})
