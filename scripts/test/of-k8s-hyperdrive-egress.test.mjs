import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseAllDocuments } from 'yaml'
import {
  HYPERDRIVE_DATA_NAMESPACE,
  HYPERDRIVE_TARGET_LABEL,
  hyperdriveEgressPeerFailures,
  hyperdriveIngressNetpolFailures,
} from '../of-k8s-check.mjs'

const networkPolicy = readFileSync(
  new URL('../../deploy/k8s/base/networkpolicy.yaml', import.meta.url),
  'utf8'
)

function docsOf(text) {
  return parseAllDocuments(text)
    .map((d) => d.toJS())
    .filter((d) => d && typeof d === 'object')
}

function hostPolicy(docs) {
  return docs.find(
    (d) =>
      d.kind === 'NetworkPolicy' &&
      d.spec?.podSelector?.matchLabels?.['app.kubernetes.io/name'] === 'of-host'
  )
}

/// A synthetic of-host egress policy so the checks run without a kustomize
/// render or the runtime egress fixture. `peer` is the CNPG peer under test.
function hostEgress(peer, ports = [{ port: 5432, protocol: 'TCP' }]) {
  return `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: of-host
  namespace: openflare-system
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: of-host
  policyTypes: ['Egress']
  egress:
    - to:
        - ${peer}
      ports: ${JSON.stringify(ports)}
`
}

const SCOPED_PEER = `namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: ${HYPERDRIVE_DATA_NAMESPACE}
          podSelector:
            matchLabels:
              ${HYPERDRIVE_TARGET_LABEL}: "true"
            matchExpressions:
              - { key: cnpg.io/cluster, operator: Exists }`

test('the shipped policy scopes Hyperdrive CNPG egress to the data namespace and the opt-in label', () => {
  const docs = docsOf(networkPolicy)
  const policy = hostPolicy(docs)
  assert.ok(policy, 'base networkpolicy has an of-host policy')
  const cnpgRules = (policy.spec.egress ?? []).filter((r) =>
    (r.to ?? []).some((p) =>
      (p?.podSelector?.matchExpressions ?? []).some((e) => e?.key === 'cnpg.io/cluster')
    )
  )
  assert.equal(cnpgRules.length, 1, 'exactly one CNPG egress rule')
  const rule = cnpgRules[0]
  assert.deepEqual(rule.ports, [{ port: 5432, protocol: 'TCP' }])
  assert.equal(rule.to.length, 1)
  const peer = rule.to[0]
  assert.equal(
    peer.namespaceSelector?.matchLabels?.['kubernetes.io/metadata.name'],
    HYPERDRIVE_DATA_NAMESPACE,
    'CNPG peer must be scoped to the dedicated data namespace'
  )
  assert.deepEqual(peer.namespaceSelector?.matchLabels, {
    'kubernetes.io/metadata.name': HYPERDRIVE_DATA_NAMESPACE,
  })
  assert.equal(peer.podSelector?.matchLabels?.[HYPERDRIVE_TARGET_LABEL], 'true')
  assert.deepEqual(peer.podSelector?.matchExpressions, [
    { key: 'cnpg.io/cluster', operator: 'Exists' },
  ])
})

test('an empty namespaceSelector on the CNPG peer is rejected (the reported issue)', () => {
  const widened = hostEgress(`podSelector:
            matchExpressions:
              - { key: cnpg.io/cluster, operator: Exists }
          namespaceSelector: {}`)
  const failures = hyperdriveEgressPeerFailures(widened)
  assert.ok(
    failures.some((f) => /one data namespace/.test(f)),
    `empty namespaceSelector must fail, got ${JSON.stringify(failures)}`
  )
  assert.ok(
    failures.some((f) => new RegExp(HYPERDRIVE_TARGET_LABEL).test(f)),
    'missing opt-in label must fail too'
  )
})

test('a CNPG peer without the opt-in label is rejected', () => {
  const unlabelled = hostEgress(`namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: of-data
          podSelector:
            matchExpressions:
              - { key: cnpg.io/cluster, operator: Exists }`)
  const failures = hyperdriveEgressPeerFailures(unlabelled)
  assert.ok(
    failures.some((f) => new RegExp(HYPERDRIVE_TARGET_LABEL).test(f)),
    `unlabelled CNPG peer must fail, got ${JSON.stringify(failures)}`
  )
})

test('a CNPG peer sharing a rule with other ports is rejected', () => {
  const extraPorts = hostEgress(SCOPED_PEER, [
    { port: 5432, protocol: 'TCP' },
    { port: 5433, protocol: 'TCP' },
  ])
  const failures = hyperdriveEgressPeerFailures(extraPorts)
  assert.ok(
    failures.some((f) => /5432-only/.test(f)),
    `extra ports on the CNPG rule must fail, got ${JSON.stringify(failures)}`
  )
})

test('the scoped peer and the documented ingress policy pass both checks', () => {
  const ingress = `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: of-hyperdrive-ingress
  namespace: ${HYPERDRIVE_DATA_NAMESPACE}
spec:
  podSelector:
    matchLabels:
      ${HYPERDRIVE_TARGET_LABEL}: "true"
    matchExpressions:
      - { key: cnpg.io/cluster, operator: Exists }
  policyTypes: ['Ingress']
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: openflare-system
          podSelector:
            matchLabels:
              app.kubernetes.io/name: of-host
      ports:
        - { port: 5432, protocol: 'TCP' }
    - from:
        - podSelector:
            matchExpressions:
              - { key: cnpg.io/cluster, operator: Exists }
      ports:
        - { port: 5432, protocol: 'TCP' }
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: cnpg-system
      ports:
        - { port: 8000, protocol: 'TCP' }
        - { port: 5432, protocol: 'TCP' }
`
  const egress = hostEgress(SCOPED_PEER)
  assert.deepEqual(hyperdriveEgressPeerFailures(egress), [])
  assert.deepEqual(hyperdriveIngressNetpolFailures(ingress), [])
})

test('the ingress policy may not admit every namespace on 5432', () => {
  const ingress = `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: of-hyperdrive-ingress
  namespace: ${HYPERDRIVE_DATA_NAMESPACE}
spec:
  podSelector:
    matchLabels:
      ${HYPERDRIVE_TARGET_LABEL}: "true"
    matchExpressions:
      - { key: cnpg.io/cluster, operator: Exists }
  policyTypes: ['Ingress']
  ingress:
    - from:
        - namespaceSelector: {}
      ports:
        - { port: 5432, protocol: 'TCP' }
`
  const failures = hyperdriveIngressNetpolFailures(ingress)
  assert.ok(
    failures.some((f) => /name its namespace explicitly/.test(f)),
    `empty namespaceSelector must fail, got ${JSON.stringify(failures)}`
  )
  assert.ok(
    failures.some((f) => /of-host/.test(f)),
    'a policy that never admits of-host must fail'
  )
})

test('the ingress policy must admit the cell of-host pods, not a tenant namespace', () => {
  const wrongNamespace = `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: of-hyperdrive-ingress
  namespace: ${HYPERDRIVE_DATA_NAMESPACE}
spec:
  podSelector:
    matchLabels:
      ${HYPERDRIVE_TARGET_LABEL}: "true"
    matchExpressions:
      - { key: cnpg.io/cluster, operator: Exists }
  policyTypes: ['Ingress']
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: tenant-a
          podSelector:
            matchLabels:
              app.kubernetes.io/name: of-host
      ports:
        - { port: 5432, protocol: 'TCP' }
`
  const failures = hyperdriveIngressNetpolFailures(wrongNamespace)
  assert.ok(
    failures.some((f) => /openflare-system/.test(f)),
    `of-host in another namespace must fail, got ${JSON.stringify(failures)}`
  )
})

test('the ingress policy must live in the namespace the egress peer targets', () => {
  const ingress = `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: of-hyperdrive-ingress
  namespace: tenant-a
spec:
  podSelector:
    matchLabels:
      ${HYPERDRIVE_TARGET_LABEL}: "true"
    matchExpressions:
      - { key: cnpg.io/cluster, operator: Exists }
  policyTypes: ['Ingress']
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: openflare-system
          podSelector:
            matchLabels:
              app.kubernetes.io/name: of-host
      ports:
        - { port: 5432, protocol: 'TCP' }
`
  const failures = hyperdriveIngressNetpolFailures(`${hostEgress(SCOPED_PEER)}---\n${ingress}`)
  assert.ok(
    failures.some((f) => /must live in the data namespace/.test(f)),
    `ingress policy in the wrong namespace must fail, got ${JSON.stringify(failures)}`
  )
})

test('docs/kubernetes.md documents the CNPG target label and the optional ingress policy', () => {
  const docs = readFileSync(new URL('../../docs/kubernetes.md', import.meta.url), 'utf8')
  assert.match(docs, new RegExp(HYPERDRIVE_TARGET_LABEL))
  assert.match(docs, /of-hyperdrive-ingress/)
  assert.match(docs, /OF_ALLOW_PRIVATE_PG_ORIGIN=1/)
})
