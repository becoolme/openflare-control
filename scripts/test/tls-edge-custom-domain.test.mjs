// Static gates for the hermetic custom-domain DNS fixture and verifier wiring.
// The live proof itself runs only in the e2e-tls-edge lane; these tests keep
// the compose override, generated CoreDNS fixture and verifier honest in the
// fast quality lane.
//
//   node --test scripts/test/tls-edge-custom-domain.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

test('prepare-tls-edge-e2e renders the split-horizon CoreDNS custom-domain fixture', () => {
  const configRoot = mkdtempSync(join(tmpdir(), 'openflare-tls-fixture-'))
  execFileSync(process.execPath, [join(root, 'scripts', 'prepare-tls-edge-e2e.mjs')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      OPENFLARE_CONFIG_ROOT: configRoot,
      OPENFLARE_TRAEFIK_STATIC_CONFIG: join(configRoot, 'config', 'traefik.yml'),
      OPENFLARE_TRAEFIK_DYNAMIC_DIR: join(configRoot, 'config', 'traefik-dynamic'),
    },
  })

  const corefile = readFileSync(join(configRoot, 'custom-domain-dns', 'Corefile'), 'utf8')
  assert.match(
    corefile,
    /^customer\.test:53 \{\n {2}bind 172\.31\.42\.249\n {2}file \/zones\/db\.customer\.test \{\n {4}reload 1s/m
  )
  assert.match(corefile, /workers\.edge\.example\.com:53 \{\n {2}bind 172\.31\.42\.249/)
  assert.match(corefile, /answer "\{\{ \.Name \}\} 0 IN A 172\.31\.42\.250"/)
  assert.match(corefile, /\.:53 \{\n {2}bind 172\.31\.42\.249\n {2}forward \. 127\.0\.0\.11/)

  const zone = readFileSync(join(configRoot, 'custom-domain-dns', 'db.customer.test'), 'utf8')
  assert.match(zone, /^\$ORIGIN customer\.test\./m)
  assert.match(zone, /^@ IN SOA ns1\.customer\.test\. hostmaster\.customer\.test\. 1 /m)
  assert.match(zone, /^@ IN NS ns1\.customer\.test\./m)
  assert.match(zone, /^ns1 IN A 172\.31\.42\.249/m)
  assert.equal(zone.includes(' CNAME '), false, 'initial zone must not pre-seed customer records')
  assert.equal(zone.includes(' TXT '), false, 'initial zone must not pre-seed ownership proofs')

  const forwardedRoute = parseYaml(
    readFileSync(
      join(configRoot, 'config', 'traefik-dynamic', 'forwarded-header-check.yml'),
      'utf8'
    )
  )
  assert.deepEqual(forwardedRoute, {
    http: {
      routers: {
        'forwarded-header-check': {
          rule: 'Host(`forwarded-header-check.workers.edge.example.com`)',
          entryPoints: ['websecure'],
          service: 'forwarded-header-check',
          tls: {},
        },
      },
      services: {
        'forwarded-header-check': {
          loadBalancer: {
            passHostHeader: true,
            servers: [{ url: 'http://forwarded-header-echo:8799' }],
          },
        },
      },
    },
  })
})

test('tls-e2e compose override wires plane ownership and TLS probes to the CoreDNS fixture', () => {
  const doc = parseYaml(readFileSync(join(root, 'docker-compose.all-in-one.tls-e2e.yml'), 'utf8'))
  const plane = doc.services?.plane
  const fixture = doc.services?.['custom-domain-dns']
  assert.ok(plane, 'plane override missing')
  assert.ok(fixture, 'custom-domain-dns service missing')

  assert.deepEqual(plane.dns, ['${CUSTOM_DOMAIN_DNS_IP:-172.31.42.249}'])
  assert.equal(
    plane.environment?.PLANE_TLS_PROBE_DNS_SERVERS,
    '${CUSTOM_DOMAIN_DNS_IP:-172.31.42.249}'
  )
  // The lane's edge answers on the private compose subnet, so it must opt
  // into the probe's private-network guard explicitly; production keeps the
  // default globally-routable guard.
  assert.equal(plane.environment?.PLANE_TLS_PROBE_ALLOW_PRIVATE_ADDRESSES, '1')
  assert.ok(
    Object.keys(plane.depends_on ?? {}).includes('custom-domain-dns'),
    'plane must start after the DNS fixture'
  )
  const planeVolumeSources = (plane.volumes ?? []).map((volume) => volume.source)
  assert.ok(
    planeVolumeSources.includes('${OPENFLARE_CONFIG_ROOT:-./aio-tls-config}/plane-tls-ca'),
    'probe CA handoff must follow OPENFLARE_CONFIG_ROOT'
  )

  assert.deepEqual(fixture.profiles, ['tls'])
  assert.match(
    fixture.image ?? '',
    /^\$\{COREDNS_IMAGE:-coredns\/coredns:1\.12\.2@sha256:[0-9a-f]{64}\}$/
  )
  assert.equal(fixture.networks?.default?.ipv4_address, '${CUSTOM_DOMAIN_DNS_IP:-172.31.42.249}')
  const sources = (fixture.volumes ?? []).map((volume) => volume.source)
  assert.ok(
    sources.some((source) => source?.endsWith('/custom-domain-dns/Corefile')),
    'generated Corefile must be bind-mounted'
  )
  assert.ok(
    sources.some((source) => source?.endsWith('/custom-domain-dns')),
    'generated zone directory must be bind-mounted'
  )
  assert.deepEqual([...(fixture.ports ?? [])].sort(), [
    '127.0.0.1:${CUSTOM_DOMAIN_DNS_PORT:-15355}:53/tcp',
    '127.0.0.1:${CUSTOM_DOMAIN_DNS_PORT:-15355}:53/udp',
  ])

  const echo = doc.services?.['forwarded-header-echo']
  assert.ok(echo, 'forwarded-header echo fixture missing')
  assert.deepEqual(echo.profiles, ['tls'])
  assert.equal(echo.image, 'openflare-plane:local')
  assert.equal(echo.pull_policy, 'never')
  assert.deepEqual(echo.entrypoint, ['node', '/fixtures/forwarded-header-echo.mjs'])
  assert.deepEqual(echo.networks, ['default'])
  assert.equal(echo.volumes?.[0]?.source, './scripts/test/tls-edge/forwarded-header-echo.mjs')
  assert.equal(echo.volumes?.[0]?.read_only, true)
})

test('verify-custom-domain uses the real verification chain and keeps the wrong-CNAME negative typed', () => {
  const source = readFileSync(join(root, 'scripts', 'verify-custom-domain.mjs'), 'utf8')
  assert.match(source, /hostnames\/\$\{customHost\}\/verify/)
  assert.match(source, /custom-domain verification publication \$\{verificationRevision\} APPLIED/)
  assert.match(source, /TLS verification FAILED for wrong CNAME/)
  assert.match(source, /tlsErrorKind,\s*'connect'/)
  assert.equal(
    source.includes('psql') || source.includes('update plane_hostnames'),
    false,
    'verifier must never patch plane_hostnames through postgres'
  )
})
