// Regression fence for of-host's durable desired-revision fence
// (runtime #1153): assignment-mode configs require `[desired].fenceFile`
// on writable persistent storage, never the pod-shared delivery emptyDir.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseToml } from 'smol-toml'
import { parse as parseYaml } from 'yaml'
import { desiredFenceFailures } from '../of-k8s-check.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

const indent = (s) =>
  s
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n')
const cm = (name, file, toml) => `---
apiVersion: v1
kind: ConfigMap
metadata: {name: ${name}}
data:
  ${file}: |
${indent(toml)}
`
const host = (toml) => cm('of-host', 'of-host.toml', `cellId = "c"\n${toml}`)
const dep = ({ hostMounts = [], volumes = [] }) => `---
apiVersion: apps/v1
kind: Deployment
metadata: {name: of-host}
spec:
  template:
    spec:
      containers:
        - name: of-host
          image: x
          volumeMounts: ${JSON.stringify(hostMounts)}
      volumes: ${JSON.stringify(
        volumes.map(([name, kind]) =>
          kind === 'pvc'
            ? { name, persistentVolumeClaim: { claimName: `${name}-claim` } }
            : { name, emptyDir: {} }
        )
      )}
`

const DESIRED = (extra = '') => `[desired]
path = "/run/of/pod-delivery/envelope.json"
assignmentFile = "/run/of/pod-delivery/assignment.json"
podId = "pod-0"
${extra}trustedKeys = [{ keyId = "k", publicKey = "p" }]
`

test('desired fence: assignment mode without fenceFile fails closed', () => {
  const rendered =
    host(DESIRED()) +
    dep({
      hostMounts: [{ name: 'state', mountPath: '/data' }],
      volumes: [['state', 'pvc']],
    })
  assert.match(
    desiredFenceFailures(rendered).join('\n'),
    /\[desired\]\.fenceFile must be an absolute path/
  )
})

test('desired fence: fenceFile not on any of-host mount fails', () => {
  const rendered =
    host(DESIRED('fenceFile = "/state/fence.json"\n')) +
    dep({
      hostMounts: [{ name: 'state', mountPath: '/data' }],
      volumes: [['state', 'pvc']],
    })
  assert.match(desiredFenceFailures(rendered).join('\n'), /not under any of-host volumeMount/)
})

test('desired fence: fenceFile on the pod-shared emptyDir fails', () => {
  const rendered =
    host(DESIRED('fenceFile = "/run/of/pod-delivery/fence.json"\n')) +
    dep({
      hostMounts: [{ name: 'run-of', mountPath: '/run/of' }],
      volumes: [['run-of', 'emptyDir']],
    })
  assert.match(
    desiredFenceFailures(rendered).join('\n'),
    /is on an emptyDir.*must survive an of-host restart/
  )
})

test('desired fence: path traversal out of the durable mount fails', () => {
  const rendered =
    host(DESIRED('fenceFile = "/data/../run/of/fence.json"\n')) +
    dep({
      hostMounts: [
        { name: 'state', mountPath: '/data' },
        { name: 'run-of', mountPath: '/run/of' },
      ],
      volumes: [
        ['state', 'pvc'],
        ['run-of', 'emptyDir'],
      ],
    })
  assert.match(
    desiredFenceFailures(rendered).join('\n'),
    /is on an emptyDir.*must survive an of-host restart/
  )
})

test('desired fence: fenceFile on a read-only mount fails', () => {
  const rendered =
    host(DESIRED('fenceFile = "/data/fence.json"\n')) +
    dep({
      hostMounts: [{ name: 'state', mountPath: '/data', readOnly: true }],
      volumes: [['state', 'pvc']],
    })
  assert.match(desiredFenceFailures(rendered).join('\n'), /readOnly/)
})

test('desired fence: fenceFile on a writable PVC passes', () => {
  const rendered =
    host(DESIRED('fenceFile = "/data/desired-fence.json"\n')) +
    dep({
      hostMounts: [{ name: 'state', mountPath: '/data' }],
      volumes: [['state', 'pvc']],
    })
  assert.deepEqual(desiredFenceFailures(rendered), [])
})

test('desired fence: standalone configs without assignmentFile stay optional', () => {
  const rendered = host(
    `[desired]
path = "/var/lib/of/envelope.json"
trustedKeys = [{ keyId = "k", publicKey = "p" }]
`
  )
  assert.deepEqual(desiredFenceFailures(rendered), [])
})

function parseTemplate(text) {
  const filled = text
    .replace(/^\s*__[A-Z0-9_]+__\s*$/gm, '')
    .replaceAll('__ALLOW_INSECURE_HTTP__', 'true')
    .replaceAll('__SCALE_TO_ZERO_ENABLED__', 'true')
    .replaceAll('__SCALE_TO_ZERO_IDLE_MS__', '600000')
    .replace(/__[A-Z0-9_]+__/g, 'placeholder')
  return parseToml(filled)
}

test('shipped of-host configs keep a durable fenceFile path', () => {
  for (const file of [
    'deploy/docker/all-in-one/config/of-host.toml',
    'deploy/k8s/base/config/of-host.toml',
    'deploy/k8s/overlays/example/config/of-host.toml',
  ]) {
    const cfg = parseTemplate(readFileSync(join(root, file), 'utf8'))
    assert.equal(typeof cfg.desired?.assignmentFile, 'string', `${file}: assignmentFile`)
    assert.equal(typeof cfg.desired?.fenceFile, 'string', `${file}: fenceFile`)
    assert.ok(cfg.desired.fenceFile.startsWith('/'), `${file}: fenceFile is absolute`)
    assert.ok(
      !cfg.desired.fenceFile.startsWith('/run/') && !cfg.desired.fenceFile.startsWith('/tmp/'),
      `${file}: fenceFile must not use the ephemeral run/tmp mounts`
    )
    assert.ok(
      cfg.desired.fenceFile.startsWith('/data/'),
      `${file}: fenceFile lives on of-host's durable /data state volume`
    )
  }
})

test('all-in-one and node compose mount /data writable for of-host', () => {
  for (const file of ['docker-compose.all-in-one.yml', 'deploy/docker/node/docker-compose.yml']) {
    const model = parseYaml(readFileSync(join(root, file), 'utf8'))
    const volumes = model.services['of-host'].volumes ?? []
    const dataMount = volumes.find((v) => typeof v === 'string' && v.endsWith(':/data'))
    assert.ok(dataMount, `${file}: of-host mounts a writable volume at /data`)
    assert.equal(/:ro$/.test(dataMount), false, `${file}: /data must be writable`)
  }
})
