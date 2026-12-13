import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tenantIngressNetpolFailures } from '../of-k8s-check.mjs'

const configMap = (toml) => `---
apiVersion: v1
kind: ConfigMap
metadata: {name: of-host}
data:
  of-host.toml: |
${toml
  .split('\n')
  .map((line) => `    ${line}`)
  .join('\n')}
`

// The policy must attach to the of-host pod (namespace, podSelector,
// policyTypes) or tenantIngressNetpolFailures returns the attachment
// failure before any trust assertion runs.
const networkPolicy = (peers) => `---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: of-host, namespace: openflare-system}
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: of-host
  policyTypes: ['Ingress']
  ingress:
    - from:
${peers}
      ports:
        - {port: 8080, protocol: TCP}
`

const selectorPeer = `        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
          podSelector:
            matchLabels:
              app.kubernetes.io/name: traefik`

const ipBlockPeers = (cidrs) =>
  cidrs.map((cidr) => `        - ipBlock:\n            cidr: ${cidr}`).join('\n')

const ingressToml = (lines) => `[ingress]\n${lines}\n[ingress.clientIp]\nmode = "none"\n`

test('fixed-https ingress trust does not depend on dynamic proxy pod addresses', () => {
  const rendered =
    configMap(ingressToml('forwardedProto = "fixed-https"')) + networkPolicy(selectorPeer)
  assert.deepEqual(tenantIngressNetpolFailures(rendered), [])
})

test('fixed-https ingress trust also allows pinned hostNetwork ipBlock peers', () => {
  const rendered =
    configMap(ingressToml('forwardedProto = "fixed-https"')) +
    networkPolicy(ipBlockPeers(['10.42.0.1/32']))
  assert.deepEqual(tenantIngressNetpolFailures(rendered), [])
})

test('trusted-proxy-header rejects the whole pod CIDR even when the NetworkPolicy selects Traefik', () => {
  const rendered =
    configMap(
      ingressToml(
        'forwardedProto = "trusted-proxy-header"\nforwardedProtoTrusted = ["10.42.0.0/16"]'
      )
    ) + networkPolicy(selectorPeer)
  const failures = tenantIngressNetpolFailures(rendered).join('\n')
  assert.match(failures, /reverse containment/)
  assert.match(failures, /10\.42\.0\.0\/16/)
  assert.match(failures, /single address/)
})

test('trusted-proxy-header accepts a single proxy address exactly admitted by an ipBlock peer', () => {
  const rendered =
    configMap(
      ingressToml(
        'forwardedProto = "trusted-proxy-header"\nforwardedProtoTrusted = ["10.42.0.7/32"]'
      )
    ) + networkPolicy(ipBlockPeers(['10.42.0.7/32']))
  assert.deepEqual(tenantIngressNetpolFailures(rendered), [])
})

test('trusted-proxy-header accepts an exactly admitted IPv6 /128 proxy address', () => {
  const rendered =
    configMap(
      ingressToml(
        'forwardedProto = "trusted-proxy-header"\nforwardedProtoTrusted = ["fd00::7/128"]'
      )
    ) + networkPolicy(ipBlockPeers(['fd00::7/128']))
  assert.deepEqual(tenantIngressNetpolFailures(rendered), [])
})

test('trusted-proxy-header rejects a single trusted address the NetworkPolicy does not admit exactly', () => {
  const rendered =
    configMap(
      ingressToml(
        'forwardedProto = "trusted-proxy-header"\nforwardedProtoTrusted = ["10.42.0.8/32"]'
      )
    ) + networkPolicy(selectorPeer)
  const failures = tenantIngressNetpolFailures(rendered).join('\n')
  assert.match(failures, /reverse containment/)
  assert.match(failures, /10\.42\.0\.8\/32/)
})

test('trusted-proxy-header still rejects an admitted ipBlock outside the trusted set', () => {
  const rendered =
    configMap(
      ingressToml(
        'forwardedProto = "trusted-proxy-header"\nforwardedProtoTrusted = ["10.42.0.7/32"]'
      )
    ) + networkPolicy(ipBlockPeers(['10.42.0.8/32']))
  assert.match(tenantIngressNetpolFailures(rendered).join('\n'), /outside the trusted CIDRs/)
})

test('trusted-proxy-header without any trusted CIDR fails closed', () => {
  const rendered =
    configMap(ingressToml('forwardedProto = "trusted-proxy-header"')) +
    networkPolicy(ipBlockPeers(['10.42.0.7/32']))
  assert.match(tenantIngressNetpolFailures(rendered).join('\n'), /carries no trusted ingress CIDRs/)
})

test('clientIp trusted CIDRs get the same reverse-containment bound', () => {
  const toml = `[ingress]\nforwardedProto = "fixed-https"\n[ingress.clientIp]\nmode = "trusted-xff"\ntrustedCidrs = ["10.42.0.0/16"]\n`
  const rendered = configMap(toml) + networkPolicy(selectorPeer)
  const failures = tenantIngressNetpolFailures(rendered).join('\n')
  assert.match(failures, /reverse containment/)
  assert.match(failures, /clientIp\.trustedCidrs/)
})
