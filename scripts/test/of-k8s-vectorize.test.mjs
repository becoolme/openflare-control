import { test } from 'node:test'
import assert from 'node:assert/strict'
import { vectorizeFailures } from '../of-k8s-check.mjs'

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
const provider = (toml) => cm('of-provider', 'of-provider.toml', `cellId = "c"\n${toml}`)
const cell = (toml) => cm('of-cell-controller', 'cell-controller.toml', `cell_id = "c"\n${toml}`)

/// Minimal of-host Deployment: containers + volumes exactly as the
/// vectorize contract inspects them. `volumes` entries are
/// {name, pvc|emptyDir} tuples; mounts are plain volumeMount objects.
const dep = ({ provMounts = [], ccMounts = [], volumes = [] }) => `---
apiVersion: apps/v1
kind: Deployment
metadata: {name: of-host}
spec:
  template:
    spec:
      containers:
        - name: of-provider
          image: x
          volumeMounts: ${JSON.stringify(provMounts)}
        - name: cell-controller
          image: x
          volumeMounts: ${JSON.stringify(ccMounts)}
      volumes: ${JSON.stringify(
        volumes.map(([name, kind]) =>
          kind === 'pvc'
            ? { name, persistentVolumeClaim: { claimName: `${name}-claim` } }
            : { name, emptyDir: {} }
        )
      )}
`

const PROV = '[vectorize]\ndir = "/vectorize-data/store"'
const CELL = '[storage_purge.vectorize]\ndir = "/vectorize-data/store"'
const VX_VOL = ['vectorize-state', 'pvc']
const WIRED = dep({
  provMounts: [
    { name: 'state', mountPath: '/data', readOnly: true },
    { name: 'vectorize-state', mountPath: '/vectorize-data' },
  ],
  ccMounts: [
    { name: 'cell-state', mountPath: '/cell-data' },
    { name: 'vectorize-state', mountPath: '/vectorize-data' },
  ],
  volumes: [['state', 'pvc'], ['cell-state', 'pvc'], VX_VOL],
})

test('vectorize: no store on either side passes (opt-in posture of the gate)', () => {
  assert.deepEqual(vectorizeFailures(provider('') + cell('')), [])
})

test('vectorize: provider store without cell purge fails', () => {
  assert.match(
    vectorizeFailures(provider(PROV) + cell('') + WIRED).join('\n'),
    /no \[storage_purge\.vectorize\]/
  )
})

test('vectorize: cell purge without provider store fails', () => {
  assert.match(vectorizeFailures(provider('') + cell(CELL) + WIRED).join('\n'), /no \[vectorize\]/)
})

test('vectorize: the shipped shape passes (shared PVC, rw both sides)', () => {
  assert.deepEqual(vectorizeFailures(provider(PROV) + cell(CELL) + WIRED), [])
})

test('vectorize: dir missing from the provider mounts fails', () => {
  const d = dep({
    provMounts: [{ name: 'state', mountPath: '/data', readOnly: true }],
    ccMounts: [{ name: 'vectorize-state', mountPath: '/vectorize-data' }],
    volumes: [['state', 'pvc'], VX_VOL],
  })
  assert.match(
    vectorizeFailures(provider(PROV) + cell(CELL) + d).join('\n'),
    /not under any of-provider volumeMount/
  )
})

test('vectorize: dir missing from the cell-controller mounts fails', () => {
  const d = dep({
    provMounts: [{ name: 'vectorize-state', mountPath: '/vectorize-data' }],
    ccMounts: [{ name: 'cell-state', mountPath: '/cell-data' }],
    volumes: [['cell-state', 'pvc'], VX_VOL],
  })
  assert.match(
    vectorizeFailures(provider(PROV) + cell(CELL) + d).join('\n'),
    /not under any cell-controller volumeMount/
  )
})

test('vectorize: same string on different volumes fails', () => {
  const d = dep({
    provMounts: [{ name: 'vectorize-state', mountPath: '/vectorize-data' }],
    ccMounts: [{ name: 'other-state', mountPath: '/vectorize-data' }],
    volumes: [VX_VOL, ['other-state', 'pvc']],
  })
  assert.match(
    vectorizeFailures(provider(PROV) + cell(CELL) + d).join('\n'),
    /not the same directory/
  )
})

test('vectorize: same volume at different sub-paths fails', () => {
  const cellOther = '[storage_purge.vectorize]\ndir = "/vectorize-data/elsewhere"'
  assert.match(
    vectorizeFailures(provider(PROV) + cell(cellOther) + WIRED).join('\n'),
    /not the same directory/
  )
})

test('vectorize: different mount paths resolving to the same volume path pass', () => {
  const cellMoved = '[storage_purge.vectorize]\ndir = "/vx/store"'
  const d = dep({
    provMounts: [{ name: 'vectorize-state', mountPath: '/vectorize-data' }],
    ccMounts: [{ name: 'vectorize-state', mountPath: '/vx' }],
    volumes: [VX_VOL],
  })
  assert.deepEqual(vectorizeFailures(provider(PROV) + cell(cellMoved) + d), [])
})

test('vectorize: a readOnly provider mount fails', () => {
  const d = dep({
    provMounts: [{ name: 'vectorize-state', mountPath: '/vectorize-data', readOnly: true }],
    ccMounts: [{ name: 'vectorize-state', mountPath: '/vectorize-data' }],
    volumes: [VX_VOL],
  })
  assert.match(
    vectorizeFailures(provider(PROV) + cell(CELL) + d).join('\n'),
    /of-provider mounts vectorize-state at \/vectorize-data readOnly/
  )
})

test('vectorize: a readOnly cell-controller mount fails', () => {
  const d = dep({
    provMounts: [{ name: 'vectorize-state', mountPath: '/vectorize-data' }],
    ccMounts: [{ name: 'vectorize-state', mountPath: '/vectorize-data', readOnly: true }],
    volumes: [VX_VOL],
  })
  assert.match(
    vectorizeFailures(provider(PROV) + cell(CELL) + d).join('\n'),
    /cell-controller mounts vectorize-state at \/vectorize-data readOnly/
  )
})

test('vectorize: an emptyDir store volume fails (pod recreation loses every index)', () => {
  const d = dep({
    provMounts: [{ name: 'vectorize-state', mountPath: '/vectorize-data' }],
    ccMounts: [{ name: 'vectorize-state', mountPath: '/vectorize-data' }],
    volumes: [['vectorize-state', 'emptyDir']],
  })
  assert.match(
    vectorizeFailures(provider(PROV) + cell(CELL) + d).join('\n'),
    /is an emptyDir .* use a PVC/
  )
})

test('vectorize: relative dirs fail', () => {
  assert.match(
    vectorizeFailures(provider('[vectorize]\ndir = "relative/store"') + cell(CELL) + WIRED).join(
      '\n'
    ),
    /must be absolute paths/
  )
})

test('vectorize: no of-host Deployment skips mount resolution without crashing', () => {
  assert.deepEqual(vectorizeFailures(provider(PROV) + cell(CELL)), [])
})
