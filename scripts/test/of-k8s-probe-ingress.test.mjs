import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { probeIngressNetpolFailures } from '../of-k8s-check.mjs'

// Rendered-document fixture: only the of-host NetworkPolicy, so the check
// sees exactly the probe-ingress rules under test. Local YAML only — no
// cluster, endpoint or identity is involved.
const netpol = (ingress) => `---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: of-host}
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: of-host
  policyTypes: ['Ingress']
  ingress: ${JSON.stringify(ingress)}
`

const probe = (port = 9090) => [{ port, protocol: 'TCP' }]
const probeRule = (from, port = 9090) =>
  netpol([{ ...(from === undefined ? {} : { from }), ports: probe(port) }])

test('a bare ports entry leaves the health listener open to every pod', () => {
  const failures = probeIngressNetpolFailures(probeRule(undefined))
  assert.equal(failures.length, 1)
  assert.match(failures[0], /:9090 probe ingress has no `from:`/)
})

test('an empty from list is the same open rule as a missing one', () => {
  assert.match(probeIngressNetpolFailures(probeRule([])).join('\n'), /has no `from:`/)
})

test('a single-address node ipBlock scopes the rule', () => {
  assert.deepEqual(
    probeIngressNetpolFailures(probeRule([{ ipBlock: { cidr: '192.0.2.10/32' } }])),
    []
  )
})

test('one ipBlock per node (node IP + CNI gateway) is accepted', () => {
  assert.deepEqual(
    probeIngressNetpolFailures(
      probeRule([
        { ipBlock: { cidr: '192.0.2.10/32' } },
        { ipBlock: { cidr: '10.42.1.1/32' } },
        { ipBlock: { cidr: '2001:db8::10/128' } },
      ])
    ),
    []
  )
})

test('a broad CIDR is not a probe source pin', () => {
  for (const cidr of ['10.42.0.0/16', '0.0.0.0/0', '192.0.2.0/24']) {
    const failures = probeIngressNetpolFailures(probeRule([{ ipBlock: { cidr } }]))
    assert.equal(failures.length, 1, cidr)
    assert.match(failures[0], /must be a single address \(\/32 or \/128\)/)
  }
})

test('pod and namespace selector peers cannot express node-originated probes', () => {
  const selectorPeers = [
    [{ podSelector: { matchLabels: { app: 'any' } } }],
    [{ namespaceSelector: { matchLabels: { name: 'of-monitoring' } } }],
    [
      {
        namespaceSelector: { matchLabels: { name: 'kube-system' } },
        podSelector: { matchLabels: { app: 'traefik' } },
      },
    ],
  ]
  for (const from of selectorPeers) {
    assert.match(
      probeIngressNetpolFailures(probeRule(from)).join('\n'),
      /admits a pod\/namespace selector/
    )
  }
})

test('template placeholders pass only in template mode', () => {
  const rendered = probeRule([
    { ipBlock: { cidr: 'REPLACE_ME_KUBELET_NODE_IP/32' } },
    { ipBlock: { cidr: 'REPLACE_ME_KUBELET_CNI_GATEWAY/32' } },
  ])
  assert.deepEqual(probeIngressNetpolFailures(rendered, { template: true }), [])
  const failures = probeIngressNetpolFailures(rendered)
  assert.equal(failures.length, 2)
  for (const failure of failures) assert.match(failure, /placeholder .* survived the render/)
})

test('a placeholder with a broad prefix is never a single-address source', () => {
  const rendered = probeRule([{ ipBlock: { cidr: 'REPLACE_ME_KUBELET_NODE_IP/24' } }])
  assert.match(
    probeIngressNetpolFailures(rendered, { template: true }).join('\n'),
    /must be a single address/
  )
})

test('a rule without ports admits the health port implicitly and is rejected', () => {
  const rendered = netpol([{ from: [{ ipBlock: { cidr: '192.0.2.10/32' } }] }])
  assert.match(probeIngressNetpolFailures(rendered).join('\n'), /has no `ports:`/)
})

test('the health port is recognized by its containerPort name too', () => {
  const rendered = netpol([{ ports: [{ port: 'health', protocol: 'TCP' }] }])
  assert.match(probeIngressNetpolFailures(rendered).join('\n'), /has no `from:`/)
})

test('a named containerPort resolving to 9090 is recognized beside a valid numeric rule', () => {
  const workload = `apiVersion: apps/v1
kind: Deployment
metadata: {name: of-host}
spec:
  template:
    metadata:
      labels: {app.kubernetes.io/name: of-host}
    spec:
      containers:
        - name: cell-controller
          ports:
            - {name: cell-health, containerPort: 9090}
---
`
  const rendered =
    workload +
    netpol([
      {
        from: [{ ipBlock: { cidr: '192.0.2.10/32' } }],
        ports: [{ port: 9090, protocol: 'TCP' }],
      },
      { ports: [{ port: 'cell-health', protocol: 'TCP' }] },
    ])
  assert.match(probeIngressNetpolFailures(rendered).join('\n'), /has no `from:`/)
})

test('a numeric port range that contains 9090 is treated as the probe rule', () => {
  const rendered = netpol([{ ports: [{ port: 9000, endPort: 9100, protocol: 'TCP' }] }])
  assert.match(probeIngressNetpolFailures(rendered).join('\n'), /has no `from:`/)
})

test('removing the probe rule fails closed instead of silently denying probes', () => {
  const rendered = netpol([{ from: [{ ipBlock: { cidr: '192.0.2.10/32' } }], ports: probe(9495) }])
  assert.match(probeIngressNetpolFailures(rendered).join('\n'), /is missing/)
})

test('the shipped base policy scopes :9090 with placeholders a deployable overlay must fill', () => {
  const base = readFileSync(
    new URL('../../deploy/k8s/base/networkpolicy.yaml', import.meta.url),
    'utf8'
  )
  assert.deepEqual(probeIngressNetpolFailures(base, { template: true }), [])
  const failures = probeIngressNetpolFailures(base).join('\n')
  assert.match(failures, /REPLACE_ME_KUBELET_NODE_IP\/32/)
  assert.match(failures, /REPLACE_ME_KUBELET_CNI_GATEWAY\/32/)
})
