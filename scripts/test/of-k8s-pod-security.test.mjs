import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DATA_PERMS_NAME, podSecurityFailures } from '../of-k8s-check.mjs'

// Explicit `restricted` container securityContext — every field the
// audit found missing must be present, not inherited from the image.
const RESTRICTED = {
  allowPrivilegeEscalation: false,
  readOnlyRootFilesystem: true,
  runAsNonRoot: true,
  runAsUser: 10001,
  runAsGroup: 10001,
  capabilities: { drop: ['ALL'] },
}

const namespace = ({
  enforce = 'restricted',
  audit = 'restricted',
  warn = 'restricted',
} = {}) => `---
apiVersion: v1
kind: Namespace
metadata:
  name: openflare-system
  labels:
    pod-security.kubernetes.io/enforce: ${enforce}
    pod-security.kubernetes.io/audit: ${audit}
    pod-security.kubernetes.io/warn: ${warn}
`

const container = (securityContext = RESTRICTED, name = 'of-host') => ({
  name,
  image: 'x',
  securityContext,
})

const deployment = ({ initContainers = [], containers = [], volumes = [] } = {}) => `---
apiVersion: apps/v1
kind: Deployment
metadata: {name: of-host}
spec:
  template:
    spec:
      initContainers: ${JSON.stringify(initContainers)}
      containers: ${JSON.stringify(containers)}
      volumes: ${JSON.stringify(volumes)}
`

const scWithout = (...keys) => {
  const sc = structuredClone(RESTRICTED)
  for (const key of keys) delete sc[key]
  return sc
}

const msg = (out) => out.join('\n')

test('pod-security: explicit restricted containers + namespace pass', () => {
  assert.deepEqual(podSecurityFailures(namespace() + deployment({ containers: [container()] })), [])
})

test('pod-security: absent securityContext is not treated as safe', () => {
  const out = podSecurityFailures(
    namespace() +
      deployment({
        containers: [{ name: 'of-host', image: 'x' }],
      })
  )
  const text = msg(out)
  assert.match(text, /of-host\/of-host: container must declare the restricted securityContext/)
  assert.match(text, /runAsNonRoot must be true/)
  assert.match(text, /runAsUser must be a non-zero integer uid/)
  assert.match(text, /allowPrivilegeEscalation must be false/)
  assert.match(text, /readOnlyRootFilesystem must be true/)
  assert.match(text, /capabilities\.drop must be \[ALL\]/)
})

const stripped = [
  ['runAsNonRoot', /runAsNonRoot must be true/],
  ['runAsUser', /runAsUser must be a non-zero integer uid/],
  ['allowPrivilegeEscalation', /allowPrivilegeEscalation must be false/],
  ['readOnlyRootFilesystem', /readOnlyRootFilesystem must be true/],
  ['capabilities', /capabilities\.drop must be \[ALL\]/],
]

for (const [field, pattern] of stripped) {
  test(`pod-security: stripped ${field} fails explicitly`, () => {
    const text = msg(
      podSecurityFailures(namespace() + deployment({ containers: [container(scWithout(field))] }))
    )
    assert.match(text, pattern)
  })
}

test('pod-security: runAsUser=0 and runAsNonRoot=false fail', () => {
  const text = msg(
    podSecurityFailures(
      namespace() +
        deployment({
          containers: [container({ ...RESTRICTED, runAsUser: 0, runAsNonRoot: false })],
        })
    )
  )
  assert.match(text, /runAsNonRoot must be true/)
  assert.match(text, /runAsUser must be a non-zero integer uid/)
})

test('pod-security: added capabilities and privileged fail', () => {
  for (const sc of [
    { ...RESTRICTED, privileged: true },
    { ...RESTRICTED, capabilities: { drop: ['ALL'], add: ['NET_ADMIN'] } },
    { ...RESTRICTED, capabilities: { drop: ['NET_RAW'] } },
  ]) {
    const text = msg(podSecurityFailures(namespace() + deployment({ containers: [container(sc)] })))
    assert.match(text, /restricted securityContext/)
  }
})

// The reported bypass: strip a normal container's securityContext AND
// downgrade the namespace from restricted to baseline in one overlay.
test('pod-security: stripped container + downgraded namespace is refused', () => {
  const text = msg(
    podSecurityFailures(
      namespace({ enforce: 'baseline' }) +
        deployment({ containers: [{ name: 'of-host', image: 'x' }] })
    )
  )
  assert.match(text, /namespace enforce must be restricted \(got baseline\)/)
  assert.match(text, /container must declare the restricted securityContext/)
})

test('pod-security: missing namespace fails on every render', () => {
  const text = msg(podSecurityFailures(deployment({ containers: [container()] })))
  assert.match(text, /openflare-system Namespace is missing/)
})

test('pod-security: namespace audit/warn must stay restricted without of-data-perms', () => {
  for (const ns of [
    namespace({ enforce: 'privileged' }),
    namespace({ audit: 'baseline' }),
    namespace({ warn: 'baseline' }),
  ]) {
    const text = msg(podSecurityFailures(ns + deployment({ containers: [container()] })))
    assert.match(text, /namespace (enforce|audit|warn)/)
  }
})

const dataPermsInit = (overrides = {}) => ({
  name: DATA_PERMS_NAME,
  image: 'x',
  command: ['/bin/sh', '-ec', 'set -eu', 'chown 10001:10001 /data', 'chmod 2770 /data'],
  securityContext: {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    runAsNonRoot: false,
    runAsUser: 0,
    runAsGroup: 0,
    capabilities: { drop: ['ALL'], add: ['CHOWN', 'FOWNER'] },
  },
  volumeMounts: [{ name: 'state', mountPath: '/data' }],
  ...overrides,
})

const stateVolume = [{ name: 'state', persistentVolumeClaim: { claimName: 'of-host-state' } }]

test('pod-security: sanctioned of-data-perms passes with enforce=baseline', () => {
  assert.deepEqual(
    podSecurityFailures(
      namespace({ enforce: 'baseline' }) +
        deployment({
          initContainers: [dataPermsInit()],
          containers: [container()],
          volumes: stateVolume,
        })
    ),
    []
  )
})

test('pod-security: of-data-perms still needs enforce=baseline', () => {
  const text = msg(
    podSecurityFailures(
      namespace() +
        deployment({
          initContainers: [dataPermsInit()],
          containers: [container()],
          volumes: stateVolume,
        })
    )
  )
  assert.match(text, /of-data-perms needs namespace enforce=baseline \(got restricted\)/)
})

test('pod-security: of-data-perms shape is still pinned', () => {
  const text = msg(
    podSecurityFailures(
      namespace({ enforce: 'baseline' }) +
        deployment({
          initContainers: [
            dataPermsInit({
              securityContext: {
                ...dataPermsInit().securityContext,
                capabilities: { drop: ['ALL'], add: ['CHOWN', 'FOWNER', 'SETUID'] },
              },
            }),
          ],
          containers: [container()],
          volumes: stateVolume,
        })
    )
  )
  assert.match(text, /capabilities\.add must be exactly \[CHOWN, FOWNER\]/)
})

test('pod-security: of-data-perms exemption does not cover other containers', () => {
  const text = msg(
    podSecurityFailures(
      namespace({ enforce: 'baseline' }) +
        deployment({
          initContainers: [
            dataPermsInit(),
            { name: 'other-init', image: 'x', securityContext: { runAsUser: 0 } },
          ],
          containers: [container()],
          volumes: stateVolume,
        })
    )
  )
  assert.match(text, /other-init: initContainer must declare the restricted securityContext/)
})
