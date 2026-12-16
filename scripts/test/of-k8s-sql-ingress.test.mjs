import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseAllDocuments, stringify } from 'yaml'
import { ofSqlDataPlaneNetpolFailures } from '../of-k8s-check.mjs'

const sqlPolicy = (ingress) => ({
  apiVersion: 'networking.k8s.io/v1',
  kind: 'NetworkPolicy',
  metadata: { name: 'of-sql', namespace: 'openflare-system' },
  spec: {
    podSelector: { matchLabels: { 'app.kubernetes.io/name': 'of-sql' } },
    policyTypes: ['Ingress', 'Egress'],
    ingress,
  },
})

const hostPeer = {
  podSelector: { matchLabels: { 'app.kubernetes.io/name': 'of-host' } },
}
const hostRule = {
  from: [hostPeer],
  ports: [{ port: 8082, protocol: 'TCP' }],
}

const sqlDeployment = (probes) => ({
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: { name: 'of-sql', namespace: 'openflare-system' },
  spec: {
    template: {
      metadata: { labels: { 'app.kubernetes.io/name': 'of-sql' } },
      spec: {
        containers: [
          {
            name: 'of-sql',
            image: 'of-sql@sha256:' + 'a'.repeat(64),
            ports: [
              { name: 'data', containerPort: 8082 },
              { name: 'metrics', containerPort: 9492 },
            ],
            ...probes,
          },
        ],
      },
    },
  },
})

const execProbe = {
  exec: {
    command: ['/bin/sh', '-c', "grep -Eq '^ *[0-9]+: 00000000:1F92 [0-9A-F:]+ 0A ' /proc/net/tcp"],
  },
  periodSeconds: 10,
  failureThreshold: 3,
}
const networkProbe = {
  httpGet: { path: '/healthz', port: 'data' },
  periodSeconds: 10,
  failureThreshold: 3,
}

const rendered = (...docs) => docs.map((d) => stringify(d)).join('\n---\n')

test('shipped base stays of-host-only and probes in-container', () => {
  const netpol = readFileSync('deploy/k8s/base/networkpolicy.yaml', 'utf8')
  const sql = readFileSync('deploy/k8s/base/of-sql.yaml', 'utf8')
  assert.deepEqual(ofSqlDataPlaneNetpolFailures(`${netpol}\n---\n${sql}`), [])
})

// The openflare-sql image is not known to ship bash, so the shipped
// probes mirror the compose of-sql healthcheck: /bin/sh + grep for the
// 0.0.0.0:8082 (0x1F92) LISTEN socket in /proc/net/tcp.
test('shipped of-sql probes use the /bin/sh /proc/net/tcp listener check', () => {
  const compose = readFileSync('docker-compose.all-in-one.yml', 'utf8')
  const composeCheck = "grep -Eq '^ *[0-9]+: 00000000:1F92 [0-9A-F:]+ 0A ' /proc/net/tcp"
  assert.ok(compose.includes(composeCheck), 'compose of-sql healthcheck shape')
  const docs = parseAllDocuments(readFileSync('deploy/k8s/base/of-sql.yaml', 'utf8')).map((d) =>
    d.toJS()
  )
  const dep = docs.find((d) => d?.kind === 'Deployment' && d.metadata?.name === 'of-sql')
  assert.ok(dep, 'of-sql Deployment')
  const container = dep.spec.template.spec.containers.find((c) => c.name === 'of-sql')
  assert.ok(container, 'of-sql container')
  for (const key of ['startupProbe', 'livenessProbe', 'readinessProbe']) {
    assert.deepEqual(container[key]?.exec?.command, ['/bin/sh', '-c', composeCheck], key)
  }
  assert.doesNotMatch(readFileSync('deploy/k8s/base/of-sql.yaml', 'utf8'), /\/bin\/bash|\/dev\/tcp/)
})

test('a bare :8082 probe rule fails (arbitrary pod reaches the D1 data plane)', () => {
  const out = ofSqlDataPlaneNetpolFailures(
    rendered(
      sqlPolicy([hostRule, { ports: [{ port: 8082, protocol: 'TCP' }] }]),
      sqlDeployment({ startupProbe: execProbe, livenessProbe: execProbe })
    )
  ).join('\n')
  assert.match(out, /admits :8082 without a `from:`/)
})

test('a bare named-port or range rule covering :8082 fails', () => {
  for (const port of [
    { port: 'data', protocol: 'TCP' },
    { port: 8000, endPort: 8100, protocol: 'TCP' },
  ]) {
    const out = ofSqlDataPlaneNetpolFailures(
      rendered(
        sqlPolicy([hostRule, { ports: [port] }]),
        sqlDeployment({ startupProbe: execProbe, livenessProbe: execProbe })
      )
    ).join('\n')
    assert.match(out, /admits :8082 without a `from:`/, JSON.stringify(port))
  }
})

test('of-host access through the named data port or a covering range is recognized', () => {
  for (const port of [
    { port: 'data', protocol: 'TCP' },
    { port: 8000, endPort: 8100, protocol: 'TCP' },
  ]) {
    const out = ofSqlDataPlaneNetpolFailures(
      rendered(
        sqlPolicy([{ from: [hostPeer], ports: [port] }]),
        sqlDeployment({
          startupProbe: execProbe,
          livenessProbe: execProbe,
          readinessProbe: execProbe,
        })
      )
    )
    assert.deepEqual(out, [], JSON.stringify(port))
  }
})

test('an unresolved named port is not proof of of-host access', () => {
  const out = ofSqlDataPlaneNetpolFailures(
    rendered(
      sqlPolicy([{ from: [hostPeer], ports: [{ port: 'unresolved-data', protocol: 'TCP' }] }])
    )
  ).join('\n')
  assert.match(out, /of-sql :8082 has no ingress rule allowing of-host pods/)
})

test('a node probe rule through the named data port or a covering range is recognized', () => {
  for (const port of [
    { port: 'data', protocol: 'TCP' },
    { port: 8000, endPort: 8100, protocol: 'TCP' },
  ]) {
    const out = ofSqlDataPlaneNetpolFailures(
      rendered(
        sqlPolicy([
          hostRule,
          {
            from: [{ ipBlock: { cidr: '192.0.2.10/32' } }],
            ports: [port],
          },
        ]),
        sqlDeployment({ startupProbe: networkProbe })
      )
    )
    assert.deepEqual(out, [], JSON.stringify(port))
  }
})

test('a broad pod-CIDR ipBlock fails even with a valid of-host rule present', () => {
  const out = ofSqlDataPlaneNetpolFailures(
    rendered(
      sqlPolicy([
        hostRule,
        {
          from: [{ ipBlock: { cidr: '10.42.0.0/16' } }],
          ports: [{ port: 8082, protocol: 'TCP' }],
        },
      ]),
      sqlDeployment({ startupProbe: execProbe })
    )
  ).join('\n')
  assert.match(out, /neither an of-host pod nor a single-address ipBlock/)
})

test('a broad ipBlock with no ports fails (omitted ports cover :8082)', () => {
  const out = ofSqlDataPlaneNetpolFailures(
    rendered(
      sqlPolicy([hostRule, { from: [{ ipBlock: { cidr: '10.42.0.0/16' } }] }]),
      sqlDeployment({ startupProbe: execProbe })
    )
  ).join('\n')
  assert.match(out, /neither an of-host pod nor a single-address ipBlock/)
})

test('a single-address node ipBlock is accepted for kubelet network probes', () => {
  const out = ofSqlDataPlaneNetpolFailures(
    rendered(
      sqlPolicy([
        hostRule,
        {
          from: [{ ipBlock: { cidr: '192.0.2.10/32' } }],
          ports: [{ port: 8082, protocol: 'TCP' }],
        },
      ]),
      sqlDeployment({ startupProbe: networkProbe })
    )
  )
  assert.deepEqual(out, [])
})

test('a kubelet network probe without a node ipBlock fails closed', () => {
  const out = ofSqlDataPlaneNetpolFailures(
    rendered(sqlPolicy([hostRule]), sqlDeployment({ startupProbe: networkProbe }))
  ).join('\n')
  assert.match(
    out,
    /uses kubelet network ingress to :8082 but NetworkPolicy of-sql has no single-address node ipBlock/
  )
})

test('exec probes need no node ingress rule', () => {
  const out = ofSqlDataPlaneNetpolFailures(
    rendered(
      sqlPolicy([hostRule]),
      sqlDeployment({
        startupProbe: execProbe,
        livenessProbe: execProbe,
        readinessProbe: execProbe,
      })
    )
  )
  assert.deepEqual(out, [])
})

test('a missing of-sql policy fails closed', () => {
  const other = {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: 'default-deny-all', namespace: 'openflare-system' },
    spec: { podSelector: {}, policyTypes: ['Ingress', 'Egress'] },
  }
  const out = ofSqlDataPlaneNetpolFailures(rendered(other, sqlDeployment({}))).join('\n')
  assert.match(out, /no NetworkPolicy selects of-sql pods/)
})
