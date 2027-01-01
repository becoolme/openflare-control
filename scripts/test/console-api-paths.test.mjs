// Console API path drift gate: extraction, segment-wise parameter matching,
// negative detection and updater-proxy exemptions.
//
//   node --test scripts/test/console-api-paths.test.mjs

import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  NON_REQUEST_PATH_EXEMPTIONS,
  PATH_PARAMETER,
  UPDATER_PROXY_EXEMPTIONS,
  findOpenApiMatches,
  findOpenApiSuffixMatches,
  scanConsoleApiPaths,
} from '../lib/console-api-paths.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const openApi = JSON.parse(readFileSync(path.join(root, 'docs/openapi.json'), 'utf8'))

function fixture(t, source, files = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'console-api-paths-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  mkdirSync(path.join(directory, 'docs'), { recursive: true })
  mkdirSync(path.join(directory, 'apps/console/server'), { recursive: true })
  mkdirSync(path.join(directory, 'apps/console/app/pages'), { recursive: true })
  copyFileSync(path.join(root, 'docs/openapi.json'), path.join(directory, 'docs/openapi.json'))
  copyFileSync(
    path.join(root, 'apps/console/server/updatePath.mjs'),
    path.join(directory, 'apps/console/server/updatePath.mjs')
  )
  writeFileSync(path.join(directory, 'apps/console/app/pages/index.vue'), source)
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(directory, 'apps/console/app', name)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return directory
}

const updaterCalls = `
consoleApi('/api/update/status')
consoleApi('/api/update/check', { method: 'POST' })
consoleApi('/api/update/start', { method: 'POST' })
consoleApi('/api/update/edge-mode', { method: 'POST' })
consoleApi('/api/update/scale-zero', { method: 'POST' })
consoleApi('/api/update/channel', { method: 'POST' })
consoleApi('/api/update/extensions')
consoleApi('/api/update/extensions/install', { method: 'POST' })
consoleApi('/api/update/extensions/upgrade', { method: 'POST' })
consoleApi('/api/update/extensions/remove', { method: 'POST' })
consoleApi(\`/api/update/jobs/\${encodeURIComponent('job_1')}\`)
const displayedApiRow = { endpoint: '/api/v1/me' }
`

test('matches template parameters against OpenAPI parameters segment-wise', () => {
  const pattern = `/api/v1/cells/${PATH_PARAMETER}/teams/${PATH_PARAMETER}/workers/${PATH_PARAMETER}`
  const matches = findOpenApiMatches(pattern, openApi, 'GET')
  assert.deepEqual(matches.operationMatches, [
    '/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}',
  ])
})

test('rejects a deliberately broken literal path', () => {
  const pattern = `/api/v1/cells/${PATH_PARAMETER}/definitely-not-a-console-endpoint`
  const matches = findOpenApiMatches(pattern, openApi, 'GET')
  assert.equal(matches.pathMatches.length, 0)
  assert.equal(matches.operationMatches.length, 0)
})

test('rejects a known path for a method the spec does not publish', () => {
  const matches = findOpenApiMatches('/api/v1/cells', openApi, 'DELETE')
  assert.deepEqual(matches.pathMatches, ['/api/v1/cells'])
  assert.equal(matches.operationMatches.length, 0)
})

test('extracts Vue script paths and validates them end to end', (t) => {
  const directory = fixture(
    t,
    `<script setup lang="ts">
const cell = 'cell-1'
consoleApi(\`/api/v1/cells/\${encodeURIComponent(cell)}/workers\`)
${updaterCalls}
</script>
<template><div /></template>
`
  )
  const report = scanConsoleApiPaths(directory)
  assert.equal(report.errors.length, 0)
  assert.ok(
    report.references.some(
      (reference) => reference.display === '/api/v1/cells/{}/workers' && reference.method === 'GET'
    ),
    JSON.stringify(report.references)
  )
})

test('the scanner fails on a broken path inside a Vue template literal', (t) => {
  const directory = fixture(
    t,
    `<script setup lang="ts">
const cell = 'cell-1'
consoleApi(\`/api/v1/cells/\${encodeURIComponent(cell)}/renamed-without-console-update\`)
${updaterCalls}
</script>
`
  )
  const report = scanConsoleApiPaths(directory)
  assert.equal(report.ok, false)
  assert.ok(
    report.errors.some(
      (error) =>
        error.kind === 'no-openapi-path' &&
        error.path === '/api/v1/cells/{}/renamed-without-console-update'
    ),
    JSON.stringify(report.errors)
  )
})

test('rejects adjacent dynamic values with an unknown segment count', (t) => {
  const directory = fixture(
    t,
    `<script setup lang="ts">
const props = defineProps<{ cell: string; bucket: string; suffix: string }>()
consoleApi(
  \`/api/v1/cells/\${encodeURIComponent(props.cell)}/r2/buckets/\${encodeURIComponent(props.bucket)}\${props.suffix}\`,
  { method: 'PUT' }
)
${updaterCalls}
</script>
`
  )
  const report = scanConsoleApiPaths(directory)
  assert.equal(report.ok, false)
  assert.ok(
    report.errors.some(
      (error) =>
        error.kind === 'ambiguous-dynamic-segment' &&
        error.path === '/api/v1/cells/{}/r2/buckets/{}{}'
    ),
    JSON.stringify(report.errors)
  )
})

test('matches an opaque component-prefix suffix against OpenAPI path tails', () => {
  const pattern = `${PATH_PARAMETER}/vars/${PATH_PARAMETER}`
  const matches = findOpenApiSuffixMatches(pattern, openApi, 'PUT')
  assert.deepEqual(matches.operationMatches, [
    '/api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/vars/{key}',
    '/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/vars/{key}',
  ])
})

test('fails a deliberately broken opaque-prefix suffix', (t) => {
  const directory = fixture(
    t,
    `<script setup lang="ts">
const props = defineProps<{ path: string }>()
const key = 'name'
consoleApi(\`\${props.path}/renamed-suffix/\${encodeURIComponent(key)}\`, { method: 'PUT' })
${updaterCalls}
</script>
`
  )
  const report = scanConsoleApiPaths(directory)
  assert.equal(report.ok, false)
  assert.ok(
    report.errors.some(
      (error) => error.kind === 'no-openapi-path' && error.path === '{}/renamed-suffix/{}'
    ),
    JSON.stringify(report.errors)
  )
})

test('propagates literal path and method arguments through a local helper', (t) => {
  const directory = fixture(
    t,
    `<script setup lang="ts">
const props = defineProps<{ path: string }>()
async function writeEnv(path: string, method: 'PUT' | 'DELETE') {
  return consoleApi(path, { method })
}
const key = 'name'
writeEnv(\`\${props.path}/vars/\${encodeURIComponent(key)}\`, 'PUT')
${updaterCalls}
</script>
`
  )
  const report = scanConsoleApiPaths(directory)
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors))
  assert.ok(
    report.references.some(
      (reference) => reference.display === '{}/vars/{}' && reference.method === 'PUT'
    ),
    JSON.stringify(report.references)
  )
})

test('enumerates string-literal unions held in refs', (t) => {
  const directory = fixture(
    t,
    `<script setup lang="ts">
const props = defineProps<{ path: string }>()
const kind = ref<'vars' | 'secrets'>('vars')
consoleApi(\`\${props.path}/\${kind.value}\`, { method: 'PUT' })
${updaterCalls}
</script>
`
  )
  const report = scanConsoleApiPaths(directory)
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors))
  const paths = report.references
    .filter((reference) => reference.method === 'PUT')
    .map((reference) => reference.display)
    .sort()
  assert.deepEqual(paths, ['{}/secrets', '{}/vars'])
})

test('checks every method in conditional request options', (t) => {
  const directory = fixture(
    t,
    `<script setup lang="ts">
const write = true
consoleApi('/api/v1/system/settings', write ? { method: 'PUT', body: {} } : {})
${updaterCalls}
</script>
`
  )
  const report = scanConsoleApiPaths(directory)
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors))
  const methods = report.references
    .filter((reference) => reference.display === '/api/v1/system/settings')
    .map((reference) => reference.method)
    .sort()
  assert.deepEqual(methods, ['GET', 'PUT'])
})

test('follows a destructured composable apiPath back to its construction', (t) => {
  const directory = fixture(
    t,
    `<script setup lang="ts">
const { apiPath } = useFixtureContainer()
consoleApi(\`\${apiPath.value}/restart\`, { method: 'POST' })
${updaterCalls}
</script>
`,
    {
      'composables/useFixtureContainer.ts': `
export function useFixtureContainer() {
  const apiPath = computed(() =>
    '/api/v1/cells/' + encodeURIComponent('cell') +
    '/teams/' + encodeURIComponent('team') +
    '/containers/' + encodeURIComponent('app')
  )
  return { apiPath }
}
`,
    }
  )
  const report = scanConsoleApiPaths(directory)
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors))
  assert.ok(
    report.references.some(
      (reference) =>
        reference.display === '/api/v1/cells/{}/teams/{}/containers/{}/restart' &&
        reference.method === 'POST'
    ),
    JSON.stringify(report.references)
  )
})

test('treats a prefix passed to a non-network helper as a prefix, not an operation', (t) => {
  const directory = fixture(
    t,
    `<script setup lang="ts">
const helper = (value: string) => value
helper('/api/v1/cells/cell/teams/team/workers/worker/git-deploy')
${updaterCalls}
</script>
`
  )
  const report = scanConsoleApiPaths(directory)
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors))
})

test('validates shared path prefixes, including a trailing slash base', (t) => {
  const directory = fixture(
    t,
    `<script setup lang="ts">
const props = defineProps<{ cell: string; team: string; worker: string }>()
const base = \`/api/v1/cells/\${encodeURIComponent(props.cell)}/teams/\${encodeURIComponent(props.team)}/workers/\${encodeURIComponent(props.worker)}/assets/\`
const manifests = base + 'manifests'
${updaterCalls}
</script>
`
  )
  const report = scanConsoleApiPaths(directory)
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors))
})

test('fails a path prefix that no OpenAPI path starts with', (t) => {
  const directory = fixture(
    t,
    `<script setup lang="ts">
const base = '/api/v1/cells/cell/renamed-base/'
const manifests = base + 'manifests'
${updaterCalls}
</script>
`
  )
  const report = scanConsoleApiPaths(directory)
  assert.equal(report.ok, false)
  assert.ok(
    report.errors.some(
      (error) =>
        error.kind === 'no-openapi-path-prefix' && error.path === '/api/v1/cells/cell/renamed-base/'
    ),
    JSON.stringify(report.errors)
  )
})

test('checks a dynamic API function even when it has no caller', (t) => {
  const directory = fixture(
    t,
    `<script setup lang="ts">
export function apiDeleteKv(cell: string, namespaceId: string) {
  return consoleApi(\`/api/v1/cells/\${encodeURIComponent(cell)}/kv/renamed-namespaces/\${encodeURIComponent(namespaceId)}\`, {
    method: 'DELETE',
  })
}
${updaterCalls}
</script>
`
  )
  const report = scanConsoleApiPaths(directory)
  assert.equal(report.ok, false)
  assert.ok(
    report.errors.some(
      (error) =>
        error.kind === 'no-openapi-path' &&
        error.path === '/api/v1/cells/{}/kv/renamed-namespaces/{}' &&
        error.method === 'DELETE'
    ),
    JSON.stringify(report.errors)
  )
})

test('the CI entry point exits non-zero for a broken path', (t) => {
  const directory = fixture(
    t,
    `<script setup lang="ts">
consoleApi('/api/v1/cells/cell/renamed-without-console-update')
${updaterCalls}
</script>
`
  )
  const result = spawnSync(
    process.execPath,
    [path.join(root, 'scripts/check-console-api-paths.mjs'), '--root', directory],
    { encoding: 'utf8' }
  )
  assert.equal(result.status, 1, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.ok, false)
  assert.ok(
    report.errors.some((error) => error.kind === 'no-openapi-path'),
    result.stdout
  )
})

test('the checked-in app covers representative static and opaque constructions', () => {
  const report = scanConsoleApiPaths(root)
  const keys = new Set(
    report.references.map((reference) => `${reference.method ?? '?'} ${reference.display}`)
  )
  for (const expected of [
    'GET /api/v1/cells/{}/workers',
    'POST /api/v1/cells/{}/teams/{}/workers/{}/git-deploy/redeploy',
    'PUT {}/vars/{}',
    'PUT {}/vars',
    'PUT {}/secrets',
    'DELETE {}/secrets/{}',
    'GET {}/git-deploy/previews',
    'PUT {}/build-environment',
  ]) {
    assert.ok(keys.has(expected), `missing ${expected}`)
  }
})

test('path exemptions are explicit, reasoned and all exercised', () => {
  assert.ok(UPDATER_PROXY_EXEMPTIONS.length >= 7)
  for (const entry of UPDATER_PROXY_EXEMPTIONS) {
    assert.ok(entry.reason.includes('updater sidecar'), entry.pattern)
    assert.ok(entry.serverEvidence.length > 0, entry.pattern)
  }
  assert.ok(NON_REQUEST_PATH_EXEMPTIONS.length >= 1)
  for (const entry of NON_REQUEST_PATH_EXEMPTIONS) {
    assert.ok(entry.reason.length > 20, entry.pattern)
  }
  const report = scanConsoleApiPaths(root)
  assert.equal(report.errors.length, 0)
  const updaterReferences = report.references.filter((reference) =>
    reference.display.startsWith('/api/update/')
  )
  assert.ok(updaterReferences.length >= UPDATER_PROXY_EXEMPTIONS.length)
})

test('the checked-in Console application has no OpenAPI path drift', () => {
  const report = scanConsoleApiPaths(root)
  assert.equal(report.errors.length, 0)
  assert.ok(report.referenceCount >= 100, `expected broad coverage, got ${report.referenceCount}`)
})
