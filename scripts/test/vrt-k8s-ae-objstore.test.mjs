import { test } from 'node:test'
import assert from 'node:assert/strict'
import { aeObjstoreFailures } from '../vrt-k8s-check.mjs'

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
const host = (toml) => cm('vrt-host', 'vrt-host.toml', `cellId = "c"\n${toml}`)
const cell = (toml) => cm('vrt-cell-controller', 'cell-controller.toml', `cell_id = "c"\n${toml}`)
const dep = ({ hostMounts, ccMounts }) => `---
apiVersion: apps/v1
kind: Deployment
metadata: {name: vrt-host}
spec:
  template:
    spec:
      containers:
        - name: vrt-host
          image: x
          volumeMounts: ${JSON.stringify(hostMounts)}
        - name: cell-controller
          image: x
          volumeMounts: ${JSON.stringify(ccMounts)}
`

const HOST_FS = '[placement]\nbackend = "fs"\n[placement.fs]\nroot = "/data/objstore"'
const CC_FS = '[objstore]\nbackend = "fs"\n[objstore.fs]\nroot = "/host-data/objstore"'
const SHARED = dep({
  hostMounts: [{ name: 'state', mountPath: '/data' }],
  ccMounts: [{ name: 'state', mountPath: '/host-data', readOnly: true }],
})

const S3 = {
  endpoint: 'https://s3.example.com',
  region: 'us-east-1',
  bucket: 'cell-state',
  prefix: 'cells/c',
}
const hostS3 = (o = {}) => {
  const s = { ...S3, ...o }
  return `[placement]\nbackend = "s3"\n[placement.s3]\nendpoint = "${s.endpoint}"\nregion = "${s.region}"\nbucket = "${s.bucket}"\nprefix = "${s.prefix}"\naccessKeyFile = "/run/vrt/secrets/s3-access-key"\nsecretKeyFile = "/run/vrt/secrets/s3-secret-key"`
}
const ccS3 = (o = {}) => {
  const s = {
    ...S3,
    access_key_file: '/run/vrt/secrets/s3-access-key',
    secret_key_file: '/run/vrt/secrets/s3-secret-key',
    ...o,
  }
  return `[objstore]\nbackend = "s3"\n[objstore.s3]\nendpoint = "${s.endpoint}"\nregion = "${s.region}"\nbucket = "${s.bucket}"\nprefix = "${s.prefix}"\naccess_key_file = "${s.access_key_file}"\nsecret_key_file = "${s.secret_key_file}"`
}

test('aeObjstore: no store on either side passes (AE stays local-only)', () => {
  assert.deepEqual(aeObjstoreFailures(host('') + cell('')), [])
})

test('aeObjstore: host store without controller [objstore] fails', () => {
  assert.match(
    aeObjstoreFailures(host(HOST_FS) + cell('') + SHARED).join('\n'),
    /cell-controller has no \[objstore\]/
  )
})

test('aeObjstore: controller [objstore] without host store fails', () => {
  assert.match(
    aeObjstoreFailures(host('') + cell(CC_FS) + SHARED).join('\n'),
    /vrt-host has no object-store \[placement\]/
  )
})

test('aeObjstore: backend mismatch fails', () => {
  assert.match(
    aeObjstoreFailures(host(hostS3()) + cell(CC_FS) + SHARED).join('\n'),
    /backend mismatch/
  )
})

test('aeObjstore: fs roots on the same volume path pass', () => {
  assert.deepEqual(aeObjstoreFailures(host(HOST_FS) + cell(CC_FS) + SHARED), [])
})

test('aeObjstore: fs roots on different volumes fail', () => {
  const split = dep({
    hostMounts: [{ name: 'state', mountPath: '/data' }],
    ccMounts: [{ name: 'cell-state', mountPath: '/host-data' }],
  })
  assert.match(
    aeObjstoreFailures(host(HOST_FS) + cell(CC_FS) + split).join('\n'),
    /not the same directory/
  )
})

test('aeObjstore: fs root under a different sub-path fails', () => {
  const other = '[objstore]\nbackend = "fs"\n[objstore.fs]\nroot = "/host-data/elsewhere"'
  assert.match(
    aeObjstoreFailures(host(HOST_FS) + cell(other) + SHARED).join('\n'),
    /not the same directory/
  )
})

test('aeObjstore: identical s3 stores pass', () => {
  assert.deepEqual(aeObjstoreFailures(host(hostS3()) + cell(ccS3())), [])
})

for (const field of ['endpoint', 'region', 'bucket', 'prefix']) {
  test(`aeObjstore: s3 ${field} drift fails`, () => {
    assert.match(
      aeObjstoreFailures(host(hostS3()) + cell(ccS3({ [field]: 'other' }))).join('\n'),
      new RegExp(`s3 ${field} differs`)
    )
  })
}

test('aeObjstore: controller s3 credential files are pinned', () => {
  assert.match(
    aeObjstoreFailures(
      host(hostS3()) + cell(ccS3({ access_key_file: '/etc/vrt/key' }))
    ).join('\n'),
    /access_key_file must be \/run\/vrt\/secrets\/s3-access-key/
  )
})
