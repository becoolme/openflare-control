// of-k8s-check fail-closed regression tests (#1015): an overlay that drops
// or retargets the of-host egress policy must not pass the gate, and
// data-plane probe ingress rules (of-sql :8082, probe ports outside the
// of-host :9090 rule) in a deployable render must carry ipBlock scope.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  tenantEgressNetpolFailures,
  probeIngressNetpolFailures,
  dataPlaneProbeIngressNetpolFailures,
} from '../of-k8s-check.mjs'

const hasOpenflare = Boolean(process.env.OPENFLARE_DIR)
const fixture = hasOpenflare
  ? JSON.parse(
      readFileSync(`${process.env.OPENFLARE_DIR}/contract/egress-deny-ranges.json`, 'utf8')
    )
  : null

const HOST_DEPLOYMENT = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: of-host
`

function workloadDoc(name, ports) {
  return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  template:
    metadata:
      labels:
        app.kubernetes.io/name: ${name}
    spec:
      containers:
        - name: ${name}
          ports:
${ports.map((p) => `            - { name: ${p[0]}, containerPort: ${p[1]} }`).join('\n')}
`
}

function policyDoc({ name, selector, ingress = [], egress = [] }) {
  const dumpRules = (rules, indent) =>
    rules.length ? rules.map((r) => `${indent}- ${r}`).join('\n') : ''
  const ingressText = ingress.length ? `  ingress:\n${dumpRules(ingress, '    ')}\n` : ''
  const egressText = egress.length ? `  egress:\n${dumpRules(egress, '    ')}\n` : ''
  return `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: ${name}
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: ${selector}
${ingressText}${egressText}`
}

// A compliant of-host egress policy: public ipBlock on 43/80/443 with every
// mirrored deny-range in except.
function compliantEgressPolicy() {
  return policyDoc({
    name: 'of-host',
    selector: 'of-host',
    egress: [
      `to:
        - ipBlock:
            cidr: 0.0.0.0/0
            except:
              ${fixture.ipv4.map((r) => `\n              - ${r.cidr}`).join('')}
      ports:
        - { port: 43, protocol: TCP }
        - { port: 80, protocol: TCP }
        - { port: 443, protocol: TCP }`,
    ],
  })
}

test(
  'tenant egress fails closed when no NetworkPolicy selects of-host pods',
  { skip: !hasOpenflare && 'OPENFLARE_DIR unset' },
  () => {
    const rendered = `${HOST_DEPLOYMENT}
---
${policyDoc({
  name: 'of-host',
  selector: 'unrelated-component',
  egress: ['to: []'],
})}`
    const failures = tenantEgressNetpolFailures(rendered)
    // The named of-host policy is retargeted: the attachment check
    // reports it before any egress rule is trusted.
    assert.ok(
      failures.some((f) => /NetworkPolicy of-host .*does not select the of-host pod/.test(f)),
      `expected a fail-closed finding, got: ${JSON.stringify(failures)}`
    )
  }
)

test(
  'tenant egress fails closed when the only egress policy is unnamed and retargeted',
  { skip: !hasOpenflare && 'OPENFLARE_DIR unset' },
  () => {
    const rendered = `${HOST_DEPLOYMENT}
---
${policyDoc({
  name: 'tenant-egress',
  selector: 'unrelated-component',
  egress: ['to: []'],
})}`
    const failures = tenantEgressNetpolFailures(rendered)
    assert.ok(
      failures.some((f) => /no Egress NetworkPolicy selects the of-host pod/.test(f)),
      `expected a fail-closed finding, got: ${JSON.stringify(failures)}`
    )
  }
)

test(
  'a compliant of-host egress policy passes the egress assertions',
  { skip: !hasOpenflare && 'OPENFLARE_DIR unset' },
  () => {
    const rendered = `${HOST_DEPLOYMENT}\n${compliantEgressPolicy()}`
    assert.deepEqual(tenantEgressNetpolFailures(rendered), [])
  }
)

test('deployable renders reject bare data-plane probe ingress rules', () => {
  const rendered = `${HOST_DEPLOYMENT}
---
${policyDoc({
  name: 'of-sql',
  selector: 'of-sql',
  ingress: ['ports:\n        - { port: 8082, protocol: TCP }'],
})}
---
${policyDoc({
  name: 'of-other',
  selector: 'of-other',
  ingress: ['ports:\n        - { port: 9090, protocol: TCP }'],
})}`
  const failures = dataPlaneProbeIngressNetpolFailures(rendered)
  assert.ok(
    failures.some((f) => /NetworkPolicy of-sql probe ingress rule.*no `from:`/.test(f)),
    `expected a bare of-sql probe finding, got: ${JSON.stringify(failures)}`
  )
  assert.ok(
    failures.some((f) => /NetworkPolicy of-other probe ingress rule.*no `from:`/.test(f)),
    `expected a bare non-of-host :9090 finding, got: ${JSON.stringify(failures)}`
  )
})

test('deployable renders reject bare probe rules using ranges, named ports, or all ports', () => {
  const cases = [
    ['8082 range', 'of-sql', 'ports:\n        - { port: 8000, endPort: 8100, protocol: TCP }'],
    ['8082 named port', 'of-sql', 'ports:\n        - { port: sql-data, protocol: TCP }'],
    ['9090 range', 'of-other', 'ports:\n        - { port: 9000, endPort: 9100, protocol: TCP }'],
    ['9090 named port', 'of-other', 'ports:\n        - { port: node-probe, protocol: TCP }'],
    ['all ports', 'of-sql', 'ports: []'],
    ['empty port item', 'of-sql', 'ports:\n        - { protocol: TCP }'],
  ]
  for (const [shape, selector, rule] of cases) {
    const rendered = `${HOST_DEPLOYMENT}
---
${workloadDoc('of-sql', [['sql-data', 8082]])}
---
${workloadDoc('of-other', [['node-probe', 9090]])}
---
${policyDoc({
  name: `probe-${shape.replaceAll(' ', '-')}`,
  selector,
  ingress: [rule],
})}`
    const failures = dataPlaneProbeIngressNetpolFailures(rendered)
    assert.ok(
      failures.some((f) => /probe ingress rule.*no `from:`/.test(f)),
      `${shape}: expected a bare probe finding, got: ${JSON.stringify(failures)}`
    )
  }
})

test('named ports resolve when podSelector is defaulted to empty', () => {
  const rendered = `${workloadDoc('of-sql', [['sql-data', 8082]])}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: probe-default-selector
spec:
  ingress:
    - ports:
        - { port: sql-data, protocol: TCP }
`
  const failures = dataPlaneProbeIngressNetpolFailures(rendered)
  assert.ok(
    failures.some((f) => /probe ingress rule.*no `from:`/.test(f)),
    `expected a bare probe finding, got: ${JSON.stringify(failures)}`
  )
})

test('a named port resolving away from the probe ports is not a probe rule', () => {
  const rendered = `${workloadDoc('of-sql', [['sql-data', 8081]])}
---
${policyDoc({
  name: 'ordinary-named-port',
  selector: 'of-sql',
  ingress: ['ports:\n        - { port: sql-data, protocol: TCP }'],
})}`
  assert.deepEqual(dataPlaneProbeIngressNetpolFailures(rendered), [])
})

test('an unresolved named port is treated as probe coverage fail closed', () => {
  const rendered = `${HOST_DEPLOYMENT}
---
${policyDoc({
  name: 'probe-unresolved-name',
  selector: 'unrendered-workload',
  ingress: ['ports:\n        - { port: unresolved-probe, protocol: TCP }'],
})}`
  const failures = dataPlaneProbeIngressNetpolFailures(rendered)
  assert.ok(
    failures.some((f) => /probe ingress rule.*no `from:`/.test(f)),
    `expected a bare probe finding, got: ${JSON.stringify(failures)}`
  )
})

test('a bare of-host :9090 rule is reported once, by the of-host probe check', () => {
  for (const port of ['9090', 'health', '9000, endPort: 9100']) {
    const rendered = `${HOST_DEPLOYMENT}
---
${policyDoc({
  name: 'of-host',
  selector: 'of-host',
  ingress: [`ports:\n        - { port: ${port}, protocol: TCP }`],
})}`
    assert.deepEqual(dataPlaneProbeIngressNetpolFailures(rendered), [], `port ${port}`)
    assert.ok(
      probeIngressNetpolFailures(rendered).some((f) =>
        /of-host :9090 probe ingress has no `from:`/.test(f)
      ),
      `port ${port}: expected the of-host check to report it`
    )
  }
})

test('selector-scoped rules on a probe port are pod traffic, not probe findings', () => {
  const rendered = `${HOST_DEPLOYMENT}
---
${policyDoc({
  name: 'of-sql',
  selector: 'of-sql',
  ingress: [
    `from:
        - podSelector:
            matchLabels:
              app.kubernetes.io/name: of-host
      ports:
        - { port: 8082, protocol: TCP }`,
  ],
})}`
  assert.deepEqual(dataPlaneProbeIngressNetpolFailures(rendered), [])
})

test('ipBlock-scoped data-plane probe rules pass deployable mode, and template mode keeps the documented default', () => {
  const bare = `${HOST_DEPLOYMENT}
---
${policyDoc({
  name: 'of-sql',
  selector: 'of-sql',
  ingress: ['ports:\n        - { port: 8082, protocol: TCP }'],
})}`
  assert.deepEqual(dataPlaneProbeIngressNetpolFailures(bare, { template: true }), [])
  const scoped = `${HOST_DEPLOYMENT}
---
${policyDoc({
  name: 'of-sql',
  selector: 'of-sql',
  ingress: [
    `from:
        - ipBlock: { cidr: 10.42.0.0/16 }
      ports:
        - { port: 8082, protocol: TCP }`,
  ],
})}`
  assert.deepEqual(dataPlaneProbeIngressNetpolFailures(scoped), [])
})
