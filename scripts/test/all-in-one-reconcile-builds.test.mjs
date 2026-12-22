// Unit tests for the build-registry ingress lifecycle of the dependency-free
// all-in-one reconcile hook: exact-host route publication, stale-route
// removal, input validation and transaction rollback. Docker is mocked; no
// containers, release tags, Cloudflare tokens, or real secrets are involved.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  fileMode,
  makeFixture,
  rewriteFixtureEnv,
  runFixture,
} from './all-in-one-reconcile-fixture.mjs'
import { edgeRegistryHost } from '../lib/all-in-one-reconcile-ingress.mjs'

// --- Optional build-registry ingress lifecycle ---
//
// The installer renders build-registry.yml into the dynamic directory when
// the builds profile is enabled and removes it when disabled. Upgrade-time
// reconcile must regenerate exactly that state inside the same atomic
// transaction as the mandatory outputs, or an update would silently drop the
// registry ingress a --enable-builds install depends on.

test('enabled builds renders the exact registry route atomically with the other outputs', () => {
  const fixture = makeFixture({ builds: true })
  const beforeEnv = readFileSync(fixture.envFile, 'utf8')
  const { result, calls } = runFixture(fixture)

  assert.equal(result.input.buildsEnabled, true)
  assert.equal(result.input.buildRegistryHost, 'registry.example.com')
  assert.equal(result.buildRegistryConfig, join(fixture.dynamicDir, 'build-registry.yml'))
  assert.deepEqual(
    calls[0].args.flatMap((arg, index) => (arg === '--profile' ? [calls[0].args[index + 1]] : [])),
    ['tls', 'builds'],
    'compose validation runs with the installer-written profiles'
  )

  const route = readFileSync(join(fixture.dynamicDir, 'build-registry.yml'), 'utf8')
  assert.match(
    route,
    /rule: 'Host\(`registry\.example\.com`\) && \(Path\(`\/v2`\) \|\| PathPrefix\(`\/v2\/`\)\)'/
  )
  assert.match(route, /service: build-registry/)
  assert.match(route, /certResolver: le/)
  // The shim re-terminates TLS with the exported edge certificate; the
  // upstream hop must verify that public identity, never plain HTTP and
  // never skipped verification.
  assert.match(route, /url: 'https:\/\/build-registry:5000'/)
  assert.match(route, /serversTransport: build-registry-tls/)
  assert.match(route, /serverName: 'registry\.example\.com'/)
  assert.equal(route.includes('insecureSkipVerify'), false)
  assert.equal(route.includes('/api/v1'), false, 'registry render must not expose the plane API')
  assert.equal(route.includes('http://build-registry'), false, 'upstream must not be plain HTTP')
  assert.equal(route.includes('{{'), false, 'registry render has no unresolved placeholder')
  assert.equal(fileMode(join(fixture.dynamicDir, 'build-registry.yml')), '644')

  // The tenant wildcard must not swallow the exact registry host.
  const dynamicRendered = readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8')
  assert.match(dynamicRendered, /&& !Host\(`registry\.example\.com`\)/)
  const tenantRule = dynamicRendered
    .split('\n')
    .find((line) => line.includes('Host(`*.example.com`)'))
  assert.ok(tenantRule, 'tenant wildcard rule is rendered')
  assert.ok(
    tenantRule.indexOf('!Host(`api.example.com`)') <
      tenantRule.indexOf('!Host(`registry.example.com`)'),
    'registry exclusion follows the api exclusion'
  )
  assert.ok(
    tenantRule.indexOf('!Host(`registry.example.com`)') <
      tenantRule.indexOf('!Host(`www.example.com`)'),
    'registry exclusion precedes reserved-label exclusions'
  )
  assert.equal(readFileSync(fixture.envFile, 'utf8'), beforeEnv, 'env byte content is untouched')
})

test('disabled builds removes a stale registry route inside the transaction', () => {
  const fixture = makeFixture()
  mkdirSync(fixture.dynamicDir, { recursive: true })
  writeFileSync(join(fixture.dynamicDir, 'build-registry.yml'), 'stale registry route\n')

  const { result } = runFixture(fixture)
  assert.equal(result.input.buildsEnabled, false)
  assert.equal(result.buildRegistryConfig, null)
  assert.equal(
    existsSync(join(fixture.dynamicDir, 'build-registry.yml')),
    false,
    'stale registry route is removed when builds is disabled'
  )
})

test('disabling builds leaves no stale registry route or tenant exclusion behind', () => {
  const fixture = makeFixture({ builds: true })
  runFixture(fixture)
  assert.equal(existsSync(join(fixture.dynamicDir, 'build-registry.yml')), true)
  assert.match(
    readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8'),
    /&& !Host\(`registry\.example\.com`\)/
  )

  rewriteFixtureEnv(fixture, [
    ['OPENFLARE_ENABLE_BUILDS=1', 'OPENFLARE_ENABLE_BUILDS=0'],
    ['COMPOSE_PROFILES=tls,builds', 'COMPOSE_PROFILES=tls'],
  ])
  const { result } = runFixture(fixture)
  assert.equal(result.buildRegistryConfig, null)
  assert.equal(
    existsSync(join(fixture.dynamicDir, 'build-registry.yml')),
    false,
    'the registry route does not outlive the feature flag'
  )
  assert.equal(
    readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8').includes(
      'registry.example.com'
    ),
    false,
    'the tenant exclusion for the registry host is gone'
  )
})

test('enabled builds without a registry host fails closed before any mutation', () => {
  const fixture = makeFixture({ builds: true })
  rewriteFixtureEnv(fixture, [['PLANE_BUILD_REGISTRY_HOST=registry.example.com', '']])
  assert.throws(() => runFixture(fixture), /PLANE_BUILD_REGISTRY_HOST/)
  assert.equal(existsSync(fixture.staticConfig), false)
  assert.equal(existsSync(join(fixture.dynamicDir, 'edge-routes.yml')), false)
  assert.equal(existsSync(join(fixture.dynamicDir, 'build-registry.yml')), false)
})

test('builds input validation rejects corrupt flags and conflicting registry hosts', () => {
  for (const replacement of ['OPENFLARE_ENABLE_BUILDS=yes', 'OPENFLARE_ENABLE_BUILDS=']) {
    const fixture = makeFixture({ builds: true })
    rewriteFixtureEnv(fixture, [['OPENFLARE_ENABLE_BUILDS=1', replacement]])
    assert.throws(() => runFixture(fixture), /must be exactly 0 or 1/)
    assert.equal(existsSync(fixture.staticConfig), false)
  }

  for (const [host, pattern] of [
    ['console.example.com', /must differ from OPENFLARE_CONSOLE_HOST/],
    ['api.example.com', /must differ from OPENFLARE_API_HOST/],
    ['example.com', /must not be the base domain apex|must not be the worker base domain/],
    ['deep.registry.example.com', /multi-level name below/],
  ]) {
    const fixture = makeFixture({ builds: true, buildRegistryHost: host })
    assert.throws(() => runFixture(fixture), pattern, `expected ${pattern} for host ${host}`)
    assert.equal(existsSync(fixture.staticConfig), false)
    assert.equal(existsSync(join(fixture.dynamicDir, 'build-registry.yml')), false)
  }
})

test('a registry host left over from a disabled install is ignored entirely', () => {
  const fixture = makeFixture({ builds: true })
  rewriteFixtureEnv(fixture, [['OPENFLARE_ENABLE_BUILDS=1', 'OPENFLARE_ENABLE_BUILDS=0']])
  const { result } = runFixture(fixture)
  assert.equal(result.input.buildsEnabled, false)
  assert.equal(result.input.buildRegistryHost, '')
  assert.equal(
    readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8').includes(
      'registry.example.com'
    ),
    false,
    'disabled builds renders no registry exclusion even when the host key remains'
  )
})

test('enabled builds fails closed when the target checkout lacks the registry template', () => {
  const fixture = makeFixture({ builds: true })
  rmSync(
    join(fixture.repo, 'deploy', 'docker', 'all-in-one', 'traefik', 'build-registry.template.yml')
  )
  assert.throws(() => runFixture(fixture), /build registry route template/)
  assert.equal(existsSync(fixture.staticConfig), false)
  assert.equal(existsSync(join(fixture.dynamicDir, 'build-registry.yml')), false)
})

test('post-publish compose failure rolls the enabled registry render back with the other outputs', () => {
  const fixture = makeFixture({ builds: true })
  mkdirSync(dirname(fixture.staticConfig), { recursive: true })
  mkdirSync(fixture.dynamicDir, { recursive: true })
  writeFileSync(fixture.staticConfig, 'old static\n')
  writeFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'old dynamic\n')
  writeFileSync(join(fixture.dynamicDir, 'build-registry.yml'), 'old registry\n')

  assert.throws(
    () =>
      runFixture(fixture, {
        failOnCall: 2,
        stderr: 'post-publish validation failed',
      }),
    /docker compose config failed/
  )
  assert.equal(readFileSync(fixture.staticConfig, 'utf8'), 'old static\n')
  assert.equal(readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8'), 'old dynamic\n')
  assert.equal(
    readFileSync(join(fixture.dynamicDir, 'build-registry.yml'), 'utf8'),
    'old registry\n',
    'registry route is rolled back byte-for-byte with the other generated files'
  )
})

test('post-publish compose failure restores a removed stale registry route', () => {
  const fixture = makeFixture()
  mkdirSync(dirname(fixture.staticConfig), { recursive: true })
  mkdirSync(fixture.dynamicDir, { recursive: true })
  writeFileSync(fixture.staticConfig, 'old static\n')
  writeFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'old dynamic\n')
  writeFileSync(join(fixture.dynamicDir, 'build-registry.yml'), 'stale registry\n')

  assert.throws(
    () =>
      runFixture(fixture, {
        failOnCall: 2,
        stderr: 'post-publish validation failed',
      }),
    /docker compose config failed/
  )
  assert.equal(
    readFileSync(join(fixture.dynamicDir, 'build-registry.yml'), 'utf8'),
    'stale registry\n',
    'the removed stale route is restored because the whole transaction rolls back'
  )
})

test('a legacy host:port registry value upgrades onto the bare edge host', () => {
  // Builds set up by hand before the edge route stored host:5000 and carried
  // the bare name in PLANE_BUILD_REGISTRY_HOSTNAME; an upgrade must route the
  // bare host on 443 instead of failing validation.
  const fixture = makeFixture({ builds: true })
  rewriteFixtureEnv(fixture, [
    [
      'PLANE_BUILD_REGISTRY_HOST=registry.example.com',
      'PLANE_BUILD_REGISTRY_HOST=registry.example.com:5000',
    ],
  ])
  const { result } = runFixture(fixture)
  assert.equal(result.input.buildRegistryHost, 'registry.example.com')
  const route = readFileSync(join(fixture.dynamicDir, 'build-registry.yml'), 'utf8')
  assert.match(route, /Host\(`registry\.example\.com`\)/)
  assert.equal(route.includes(':5000`'), false, 'the legacy port never reaches the route rule')
})

test('edgeRegistryHost strips a legacy port and prefers a bare HOSTNAME', () => {
  assert.equal(edgeRegistryHost('registry.example.com', ''), 'registry.example.com')
  assert.equal(edgeRegistryHost('registry.example.com:5000', null), 'registry.example.com')
  assert.equal(
    edgeRegistryHost('registry.example.com:5000', 'registry.example.com'),
    'registry.example.com'
  )
  assert.equal(edgeRegistryHost('registry.example.com:5000', 'other:5000'), 'registry.example.com')
  assert.equal(edgeRegistryHost(null, null), null)
})
