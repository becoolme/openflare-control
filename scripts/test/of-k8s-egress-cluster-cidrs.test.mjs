// Tenant public egress denies cluster space by RANGE only, so a
// public-shaped node address (or public pod CIDR) slips past every
// private `except` entry. The base policy carries the
// openflare.io/tenant-egress-cluster-cidrs annotation as the required
// kustomize patch point; these tests pin the gate that keeps the declared
// cluster network excluded from the public ipBlocks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { tenantEgressClusterCidrFailures, validateRendered } from '../of-k8s-check.mjs'

const hasOpenflare = Boolean(process.env.OPENFLARE_DIR)

const HOST_DEPLOYMENT = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: of-host
`

function hostPolicy({ annotation, v4Except = [], v6Except = [] }) {
  const annotations =
    annotation === undefined
      ? ''
      : `  annotations:
    openflare.io/tenant-egress-cluster-cidrs: "${annotation}"
`
  const block = (cidr, except) => `        - ipBlock:
            cidr: ${cidr}
            except:
${except.map((c) => `              - ${c}`).join('\n')}`
  return `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: of-host
  namespace: openflare-system
${annotations}spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: of-host
  egress:
    - to:
${block('0.0.0.0/0', v4Except)}
${block('::/0', v6Except)}
      ports:
        - { port: 43, protocol: TCP }
        - { port: 80, protocol: TCP }
        - { port: 443, protocol: TCP }
`
}

const render = (policy) => `${HOST_DEPLOYMENT}---\n${policy}`

test(
  'a declared public-shaped node address missing from except fails',
  { skip: !hasOpenflare && 'OPENFLARE_DIR unset' },
  () => {
    const failures = tenantEgressClusterCidrFailures(
      render(hostPolicy({ annotation: '203.0.114.10', v4Except: ['10.0.0.0/8'] }))
    )
    assert.ok(
      failures.some((f) => /203\.0\.114\.10\/32 is public-shaped/.test(f)),
      `expected a public-shaped finding, got: ${JSON.stringify(failures)}`
    )
  }
)

test(
  'a public-shaped node address passes once it is in the except list',
  { skip: !hasOpenflare && 'OPENFLARE_DIR unset' },
  () => {
    const failures = tenantEgressClusterCidrFailures(
      render(
        hostPolicy({
          annotation: '203.0.114.10/32,10.42.0.0/16',
          v4Except: ['10.0.0.0/8', '203.0.114.10/32'],
        })
      )
    )
    assert.deepEqual(failures, [])
  }
)

test(
  'a private node CIDR already covered by the range deny passes',
  { skip: !hasOpenflare && 'OPENFLARE_DIR unset' },
  () => {
    const failures = tenantEgressClusterCidrFailures(
      render(hostPolicy({ annotation: '10.42.0.0/16,10.43.0.1', v4Except: ['10.0.0.0/8'] }))
    )
    assert.deepEqual(failures, [])
  }
)

test(
  'an IPv6 node address must be excluded from the ::/0 public rule',
  { skip: !hasOpenflare && 'OPENFLARE_DIR unset' },
  () => {
    const missing = tenantEgressClusterCidrFailures(
      render(hostPolicy({ annotation: '2001:4860::/32', v6Except: ['fc00::/7'] }))
    )
    assert.ok(
      missing.some((f) => /2001:4860::\/32 is public-shaped/.test(f)),
      `expected an IPv6 finding, got: ${JSON.stringify(missing)}`
    )
    const covered = tenantEgressClusterCidrFailures(
      render(hostPolicy({ annotation: '2001:4860::/32', v6Except: ['fc00::/7', '2001:4860::/32'] }))
    )
    assert.deepEqual(covered, [])
  }
)

test('a deployable render without the cluster-network annotation fails closed', () => {
  const rendered = render(hostPolicy({ v4Except: ['10.0.0.0/8'] }))
  const failures = tenantEgressClusterCidrFailures(rendered)
  assert.ok(
    failures.some((f) => /has no openflare\.io\/tenant-egress-cluster-cidrs annotation/.test(f)),
    `expected a missing-annotation finding, got: ${JSON.stringify(failures)}`
  )
  assert.deepEqual(tenantEgressClusterCidrFailures(rendered, { template: true }), [])
})

test('the shipped placeholder fails a deployable render and passes template mode', () => {
  const rendered = render(
    hostPolicy({ annotation: 'REPLACE_ME_CLUSTER_NODE_CIDRS', v4Except: ['10.0.0.0/8'] })
  )
  const failures = tenantEgressClusterCidrFailures(rendered)
  assert.ok(
    failures.some((f) => /still carries the placeholder/.test(f)),
    `expected a placeholder finding, got: ${JSON.stringify(failures)}`
  )
  assert.deepEqual(tenantEgressClusterCidrFailures(rendered, { template: true }), [])
})

test(
  'malformed entries are rejected instead of silently skipped',
  { skip: !hasOpenflare && 'OPENFLARE_DIR unset' },
  () => {
    const failures = tenantEgressClusterCidrFailures(
      render(hostPolicy({ annotation: 'node-one,10.42.0.0/16', v4Except: ['10.0.0.0/8'] }))
    )
    assert.ok(
      failures.some((f) => /entry 'node-one' is not an IP\/CIDR/.test(f)),
      `expected an invalid-entry finding, got: ${JSON.stringify(failures)}`
    )
  }
)

test('conflicting annotations across of-host policies are rejected', () => {
  const second = `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: of-host-extra
  namespace: openflare-system
  annotations:
    openflare.io/tenant-egress-cluster-cidrs: "203.0.114.11/32"
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: of-host
`
  const failures = tenantEgressClusterCidrFailures(
    `${render(hostPolicy({ annotation: '203.0.114.10/32', v4Except: ['203.0.114.10/32'] }))}---\n${second}`
  )
  assert.ok(
    failures.some((f) => /conflicting values/.test(f)),
    `expected a conflicting-annotation finding, got: ${JSON.stringify(failures)}`
  )
})

test(
  'an entry covered by a deny range reports the missing range when except drops it',
  { skip: !hasOpenflare && 'OPENFLARE_DIR unset' },
  () => {
    const failures = tenantEgressClusterCidrFailures(
      render(hostPolicy({ annotation: '10.42.0.0/16', v4Except: [] }))
    )
    assert.ok(
      failures.some((f) =>
        /inside the 10\.0\.0\.0\/8 deny range but that range is missing/.test(f)
      ),
      `expected a missing-deny-range finding, got: ${JSON.stringify(failures)}`
    )
  }
)

test('the base policy keeps the required patch point', () => {
  const text = readFileSync('deploy/k8s/base/networkpolicy.yaml', 'utf8')
  assert.match(
    text,
    /openflare\.io\/tenant-egress-cluster-cidrs: REPLACE_ME_CLUSTER_NODE_CIDRS/,
    'base of-host NetworkPolicy must ship the REPLACE_ME patch point'
  )
})

test(
  'validateRendered wires the cluster-address check into the gate',
  { skip: !hasOpenflare && 'OPENFLARE_DIR unset' },
  () => {
    const failures = validateRendered(
      render(hostPolicy({ annotation: '203.0.114.10', v4Except: ['10.0.0.0/8'] }))
    )
    assert.ok(
      failures.some((f) => /203\.0\.114\.10\/32 is public-shaped/.test(f)),
      `expected the gate to report the public-shaped node address, got: ${JSON.stringify(failures)}`
    )
    const templateFailures = validateRendered(
      render(hostPolicy({ annotation: 'REPLACE_ME_CLUSTER_NODE_CIDRS', v4Except: ['10.0.0.0/8'] })),
      { template: true }
    )
    assert.ok(
      !templateFailures.some((f) => /tenant-egress-cluster-cidrs/.test(f)),
      `template mode must tolerate the documented placeholder, got: ${JSON.stringify(templateFailures)}`
    )
  }
)
