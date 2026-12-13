// of-k8s-check fail-closed regression tests (#1015): an overlay that drops
// or retargets the of-host egress policy must not pass the gate, and probe
// ingress rules in a deployable render must carry ipBlock scope.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { tenantEgressNetpolFailures, probeIngressNetpolFailures } from '../of-k8s-check.mjs'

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

test('deployable renders reject bare probe ingress rules', () => {
  const rendered = `${HOST_DEPLOYMENT}
---
${policyDoc({
  name: 'of-host',
  selector: 'of-host',
  ingress: ['ports:\n        - { port: 9090, protocol: TCP }'],
})}`
  const failures = probeIngressNetpolFailures(rendered)
  assert.ok(
    failures.some((f) => /probe ingress rule.*no `from:`/.test(f)),
    `expected a bare-probe finding, got: ${JSON.stringify(failures)}`
  )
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
  assert.deepEqual(probeIngressNetpolFailures(rendered), [])
})

test('ipBlock-scoped probe rules pass deployable mode, and template mode keeps the documented default', () => {
  const bare = `${HOST_DEPLOYMENT}
---
${policyDoc({
  name: 'of-host',
  selector: 'of-host',
  ingress: ['ports:\n        - { port: 9090, protocol: TCP }'],
})}`
  assert.deepEqual(probeIngressNetpolFailures(bare, { template: true }), [])
  const scoped = `${HOST_DEPLOYMENT}
---
${policyDoc({
  name: 'of-host',
  selector: 'of-host',
  ingress: [
    `from:
        - ipBlock: { cidr: 10.42.0.0/16 }
      ports:
        - { port: 9090, protocol: TCP }`,
  ],
})}`
  assert.deepEqual(probeIngressNetpolFailures(scoped), [])
})
