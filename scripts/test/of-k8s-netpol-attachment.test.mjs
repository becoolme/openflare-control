import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  dataEgressFailures,
  isIpv4MappedCidr,
  networkPolicyAttachmentFailures,
  tenantEgressNetpolFailures,
  tenantIngressNetpolFailures,
  validateRendered,
} from '../of-k8s-check.mjs'

// Mirrors the egress-fixture resolution in of-k8s-check.mjs: the happy
// egress paths need contract/egress-deny-ranges.json from the pinned
// runtime checkout; attachment failures return before that read, so
// the regression cases below run without it.
const egressFixturePath = resolve(
  process.env.OPENFLARE_DIR ?? '../openflare',
  'contract/egress-deny-ranges.json'
)
const hasEgressFixture = existsSync(egressFixturePath)
const egressFixture = hasEgressFixture ? JSON.parse(readFileSync(egressFixturePath, 'utf8')) : null

const dep = ({ namespace = 'openflare-system' } = {}) => `---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: of-host
  namespace: ${namespace}
spec:
  template:
    metadata:
      labels:
        app.kubernetes.io/name: of-host
        app.kubernetes.io/part-of: openflare-control
        openflare.io/component: of-host
    spec:
      containers:
        - name: of-host
          image: example/of-host@sha256:${'a'.repeat(64)}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            runAsNonRoot: true
            runAsUser: 10001
            runAsGroup: 10001
            capabilities:
              drop: ['ALL']
          resources:
            limits:
              ephemeral-storage: 1Gi
            requests:
              ephemeral-storage: 1Gi
`

// The whole-gate case also runs the pod-security check, which needs the
// Namespace and its Pod Security Admission labels.
const ns = () => `---
apiVersion: v1
kind: Namespace
metadata:
  name: openflare-system
  labels:
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/audit: restricted
    pod-security.kubernetes.io/warn: restricted
`

const np = ({
  name,
  namespace = 'openflare-system',
  podSelector = `  podSelector:
    matchLabels:
      app.kubernetes.io/name: of-host`,
  policyTypes = `  policyTypes: ['Ingress', 'Egress']`,
  body = '',
  annotations = '',
}) => `---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: ${name}
  namespace: ${namespace}
${annotations}
spec:
${podSelector}
${policyTypes}
${body}
`

const RETARGETED = `  podSelector:
    matchLabels:
      app.kubernetes.io/name: other-pod`

const ingress8080 = `  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
          podSelector:
            matchLabels:
              app.kubernetes.io/name: traefik
      ports:
        - { port: 8080, protocol: TCP }`

// cell-controller health port, scoped to a single node address exactly as
// the rendered base policy must be once its REPLACE_ME entries are filled.
const probeIngress9090 = `    - from:
        - ipBlock: { cidr: 10.0.0.5/32 }
      ports:
        - { port: 9090, protocol: TCP }`

const dataEgressBody = `  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: of-data
      ports:
        - { port: 6666, protocol: TCP }
        - { port: 9000, protocol: TCP }`

const defaultDeny = ({ namespace = 'openflare-system' } = {}) =>
  np({
    name: 'default-deny-all',
    namespace,
    podSelector: '  podSelector: {}',
    body: '',
  })

const hostIngressGood = (over = {}) =>
  np({ name: 'of-host', body: `${ingress8080}\n  egress: []`, ...over })

const dataEgressGood = (over = {}) =>
  np({
    name: 'of-host-data-egress',
    policyTypes: `  policyTypes: ['Egress']`,
    body: dataEgressBody,
    ...over,
  })

const exceptBlock = (cidrs, indent = '              ') =>
  cidrs.map((c) => `${indent}- ${c}`).join('\n')

function publicEgressBody() {
  const v4 = egressFixture.ipv4.map((r) => r.cidr)
  const v6 = [...egressFixture.ipv6.map((r) => r.cidr), ...egressFixture.embeddedPrefixes].filter(
    (c) => !isIpv4MappedCidr(c)
  )
  return `  egress:
    - to:
        - ipBlock:
            cidr: 0.0.0.0/0
            except:
${exceptBlock(v4)}
        - ipBlock:
            cidr: ::/0
            except:
${exceptBlock(v6)}
      ports:
        - { port: 43, protocol: TCP }
        - { port: 80, protocol: TCP }
        - { port: 443, protocol: TCP }`
}

test('netpol attachment: tenant ingress rejects a retargeted podSelector', () => {
  const rendered = dep() + hostIngressGood({ podSelector: RETARGETED })
  assert.match(tenantIngressNetpolFailures(rendered).join('\n'), /does not select the of-host pod/)
})

test('netpol attachment: tenant ingress rejects a retargeted podSelector in a policy-only fragment', () => {
  const rendered = hostIngressGood({ podSelector: RETARGETED })
  assert.match(tenantIngressNetpolFailures(rendered).join('\n'), /does not select the of-host pod/)
})

test('netpol attachment: tenant ingress accepts the shipped selector shape', () => {
  assert.deepEqual(tenantIngressNetpolFailures(dep() + hostIngressGood()), [])
  assert.deepEqual(tenantIngressNetpolFailures(hostIngressGood()), [])
})

test('netpol attachment: tenant ingress accepts template labels beyond the app label', () => {
  const byComponent = `  podSelector:
    matchLabels:
      openflare.io/component: of-host`
  assert.deepEqual(
    tenantIngressNetpolFailures(dep() + hostIngressGood({ podSelector: byComponent })),
    []
  )
})

test('netpol attachment: tenant ingress accepts matchExpressions selecting the pod', () => {
  const byExpr = `  podSelector:
    matchExpressions:
      - { key: app.kubernetes.io/name, operator: In, values: ['of-host'] }`
  assert.deepEqual(
    tenantIngressNetpolFailures(dep() + hostIngressGood({ podSelector: byExpr })),
    []
  )
})

test('netpol attachment: tenant ingress rejects policyTypes without Ingress', () => {
  const rendered = dep() + hostIngressGood({ policyTypes: `  policyTypes: ['Egress']` })
  assert.match(
    tenantIngressNetpolFailures(rendered).join('\n'),
    /policyTypes.*does not cover Ingress/
  )
})

test('netpol attachment: tenant ingress rejects a policy in the wrong namespace', () => {
  const rendered = dep() + hostIngressGood({ namespace: 'other-ns' })
  assert.match(
    tenantIngressNetpolFailures(rendered).join('\n'),
    /namespace other-ns, not openflare-system/
  )
})

test('netpol attachment: tenant ingress rejects a missing podSelector', () => {
  const rendered = dep() + hostIngressGood({ podSelector: '  podSelector:' })
  assert.match(tenantIngressNetpolFailures(rendered).join('\n'), /does not select the of-host pod/)
})

test('netpol attachment: tenant egress fails closed on retargeted selectors without the runtime fixture', () => {
  const rendered =
    dep() +
    defaultDeny() +
    hostIngressGood({ podSelector: RETARGETED }) +
    dataEgressGood({ podSelector: RETARGETED })
  const failures = tenantEgressNetpolFailures(rendered)
  assert.match(failures.join('\n'), /NetworkPolicy of-host .*does not select the of-host pod/)
  assert.match(
    failures.join('\n'),
    /NetworkPolicy of-host-data-egress .*does not select the of-host pod/
  )
})

test('netpol attachment: tenant egress fails closed when no Egress policy selects the pod', () => {
  const rendered = dep() + defaultDeny()
  assert.match(
    tenantEgressNetpolFailures(rendered).join('\n'),
    /no Egress NetworkPolicy selects the of-host pod/
  )
})

test('netpol attachment: tenant egress rejects egress rules dropped from policyTypes', () => {
  const rendered =
    dep() +
    np({
      name: 'of-host',
      policyTypes: `  policyTypes: ['Ingress']`,
      body: `  egress:
    - to:
        - ipBlock:
            cidr: 0.0.0.0/0
      ports:
        - { port: 443, protocol: TCP }`,
    })
  assert.match(tenantEgressNetpolFailures(rendered).join('\n'), /does not cover Egress/)
})

test(
  'netpol attachment: tenant egress accepts a correctly attached public egress policy',
  { skip: !hasEgressFixture && 'egress fixture unavailable (OPENFLARE_DIR unset)' },
  () => {
    const rendered = dep() + np({ name: 'of-host', body: publicEgressBody() }) + dataEgressGood()
    assert.deepEqual(tenantEgressNetpolFailures(rendered), [])
  }
)

test('netpol attachment: data egress rejects a retargeted podSelector', () => {
  const rendered = dep() + dataEgressGood({ podSelector: RETARGETED })
  assert.match(dataEgressFailures(rendered).join('\n'), /does not select the of-host pod/)
})

test('netpol attachment: data egress rejects policyTypes without Egress', () => {
  const rendered = dep() + dataEgressGood({ policyTypes: `  policyTypes: ['Ingress']` })
  assert.match(dataEgressFailures(rendered).join('\n'), /policyTypes.*does not cover Egress/)
})

test('netpol attachment: data egress accepts the shipped shape', () => {
  assert.deepEqual(dataEgressFailures(dep() + dataEgressGood()), [])
})

test('netpol attachment: attachment gate requires default-deny-all in a full stack', () => {
  const rendered = dep() + hostIngressGood() + dataEgressGood()
  assert.match(
    networkPolicyAttachmentFailures(rendered).join('\n'),
    /NetworkPolicy default-deny-all is missing or ineffective/
  )
})

test('netpol attachment: attachment gate rejects a retargeted default-deny-all', () => {
  const rendered =
    dep() +
    np({
      name: 'default-deny-all',
      podSelector: RETARGETED,
      body: '',
    }) +
    hostIngressGood() +
    dataEgressGood()
  assert.match(
    networkPolicyAttachmentFailures(rendered).join('\n'),
    /default-deny-all is missing or ineffective/
  )
})

test('netpol attachment: attachment gate rejects a default-deny-all carrying allow rules', () => {
  const rendered =
    dep() +
    np({
      name: 'default-deny-all',
      podSelector: '  podSelector: {}',
      body: ingress8080,
    }) +
    hostIngressGood() +
    dataEgressGood()
  assert.match(
    networkPolicyAttachmentFailures(rendered).join('\n'),
    /default-deny-all is missing or ineffective/
  )
})

test('netpol attachment: attachment gate rejects a default-deny-all covering one direction only', () => {
  const rendered =
    dep() +
    np({
      name: 'default-deny-all',
      podSelector: '  podSelector: {}',
      policyTypes: `  policyTypes: ['Ingress']`,
      body: '',
    }) +
    hostIngressGood() +
    dataEgressGood()
  assert.match(
    networkPolicyAttachmentFailures(rendered).join('\n'),
    /default-deny-all is missing or ineffective/
  )
})

test('netpol attachment: attachment gate accepts the shipped full-stack shape', () => {
  const rendered = dep() + defaultDeny() + hostIngressGood() + dataEgressGood()
  assert.deepEqual(networkPolicyAttachmentFailures(rendered), [])
})

test('netpol attachment: attachment gate reports a missing Ingress attachment specifically', () => {
  const rendered =
    dep() + defaultDeny() + hostIngressGood({ podSelector: RETARGETED }) + dataEgressGood()
  const joined = networkPolicyAttachmentFailures(rendered).join('\n')
  assert.match(joined, /no Ingress NetworkPolicy selects the of-host pod/)
  assert.doesNotMatch(joined, /no Egress NetworkPolicy selects/)
  assert.doesNotMatch(joined, /default-deny-all is missing/)
})

test('netpol attachment: the issue path fails the whole gate (no default-deny, retargeted policies)', () => {
  const rendered =
    dep() +
    hostIngressGood({ podSelector: RETARGETED }) +
    dataEgressGood({ podSelector: RETARGETED })
  const joined = validateRendered(rendered).join('\n')
  assert.match(joined, /default-deny-all is missing or ineffective/)
  assert.match(joined, /NetworkPolicy of-host .*does not select the of-host pod/)
  assert.match(joined, /NetworkPolicy of-host-data-egress .*does not select the of-host pod/)
})

test(
  'netpol attachment: a correctly attached full stack passes the whole gate',
  { skip: !hasEgressFixture && 'egress fixture unavailable (OPENFLARE_DIR unset)' },
  () => {
    const rendered =
      ns() +
      dep() +
      defaultDeny() +
      np({
        name: 'of-host',
        // The whole gate also requires the declared cluster-address
        // inventory (tenantEgressClusterCidrFailures); a private node
        // CIDR is already covered by the range-based except list.
        annotations: `  annotations:
    openflare.io/tenant-egress-cluster-cidrs: '10.0.0.0/16,10.244.0.0/16'`,
        body: `${ingress8080}\n${probeIngress9090}\n${publicEgressBody()}`,
      }) +
      dataEgressGood()
    assert.deepEqual(validateRendered(rendered), [])
  }
)
