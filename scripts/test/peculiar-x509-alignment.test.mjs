// @peculiar/x509 registers its ASN.1 algorithm providers in the shared global
// tsyringe container. Loading x509 3 next to the x509 2 line that
// @simplewebauthn/server 14 still depends on breaks certificate issuance at
// runtime, even when the lockfile appears to install. Keep one major line and
// one asn1-schema copy per process until simplewebauthn moves to x509 3 (#2113).
//
//   node --test scripts/test/peculiar-x509-alignment.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

const X509 = '@peculiar/x509'
const ASN1_SCHEMA = '@peculiar/asn1-schema'
const WEBAUTHN = '@simplewebauthn/server'

const load = () => ({
  planePackage: JSON.parse(
    readFileSync(new URL('../../apps/plane/package.json', import.meta.url), 'utf8')
  ),
  lock: parse(readFileSync(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8')),
})

const major = (version) => Number.parseInt(String(version), 10)
const keyVersion = (version) => String(version).split('(')[0]

function snapshot(lock, name, version) {
  const base = `${name}@${keyVersion(version)}`
  const snapshots = lock.snapshots ?? {}
  const key = Object.keys(snapshots).find((entry) => entry === base || entry.startsWith(`${base}(`))
  assert.ok(key, `pnpm-lock.yaml is missing a snapshot for ${name}@${version}`)
  return snapshots[key]
}

function checkAlignment({ planePackage, lock }) {
  const plane = lock.importers?.['apps/plane']?.dependencies ?? {}
  const planeX509 = plane[X509]?.version
  const planeWebauthn = plane[WEBAUTHN]?.version
  assert.ok(planeX509, `apps/plane must resolve ${X509} in pnpm-lock.yaml`)
  assert.ok(planeWebauthn, `apps/plane must resolve ${WEBAUTHN} in pnpm-lock.yaml`)
  assert.equal(
    planePackage.dependencies?.[X509],
    plane[X509]?.specifier,
    `apps/plane package.json and pnpm-lock.yaml must declare the same ${X509}`
  )
  assert.equal(
    planePackage.dependencies?.[WEBAUTHN],
    plane[WEBAUTHN]?.specifier,
    `apps/plane package.json and pnpm-lock.yaml must declare the same ${WEBAUTHN}`
  )

  const webauthnX509 = snapshot(lock, WEBAUTHN, planeWebauthn).dependencies?.[X509]
  assert.ok(webauthnX509, `${WEBAUTHN} snapshot must declare ${X509}`)
  assert.equal(
    major(planeX509),
    major(webauthnX509),
    `apps/plane (${planeX509}) and ${WEBAUTHN} (${webauthnX509}) must resolve the same ${X509} major`
  )

  const x509Snapshots = Object.keys(lock.snapshots ?? {}).filter((entry) =>
    entry.startsWith(`${X509}@`)
  )
  assert.deepEqual(
    [...new Set(x509Snapshots.map((entry) => major(entry.slice(X509.length + 1))))],
    [major(planeX509)],
    `pnpm-lock.yaml must contain only one ${X509} major`
  )

  const planeAsn1 = snapshot(lock, X509, planeX509).dependencies?.[ASN1_SCHEMA]
  const webauthnAsn1 = snapshot(lock, WEBAUTHN, planeWebauthn).dependencies?.[ASN1_SCHEMA]
  assert.ok(planeAsn1, `${X509} snapshot must declare ${ASN1_SCHEMA}`)
  assert.ok(webauthnAsn1, `${WEBAUTHN} snapshot must declare ${ASN1_SCHEMA}`)
  assert.equal(
    planeAsn1,
    webauthnAsn1,
    `apps/plane (${planeAsn1}) and ${WEBAUTHN} (${webauthnAsn1}) must share one ${ASN1_SCHEMA} copy`
  )

  const asn1Snapshots = Object.keys(lock.snapshots ?? {}).filter((entry) =>
    entry.startsWith(`${ASN1_SCHEMA}@`)
  )
  assert.deepEqual(
    [...new Set(asn1Snapshots)],
    [`${ASN1_SCHEMA}@${planeAsn1}`],
    `pnpm-lock.yaml must contain only one ${ASN1_SCHEMA} copy`
  )
}

test('plane and simplewebauthn share one @peculiar/x509 major and one @peculiar/asn1-schema copy', () => {
  checkAlignment(load())
})

for (const [name, mutate, message] of [
  [
    'plane upgrades to @peculiar/x509 3 while simplewebauthn stays on 2',
    (files) => {
      files.planePackage.dependencies[X509] = '3.1.0'
      files.lock.importers['apps/plane'].dependencies[X509] = {
        specifier: '3.1.0',
        version: '3.1.0',
      }
      files.lock.snapshots['@peculiar/x509@3.1.0'] = {
        dependencies: {
          [ASN1_SCHEMA]: '3.1.1',
          asn1js: '4.1.0',
        },
      }
      files.lock.snapshots['@peculiar/asn1-schema@3.1.1'] = { dependencies: { asn1js: '4.1.0' } }
    },
    /must resolve the same @peculiar\/x509 major/,
  ],
  [
    'plane adds a second @peculiar/asn1-schema copy',
    (files) => {
      files.lock.importers['apps/plane'].dependencies[ASN1_SCHEMA] = {
        specifier: '3.1.1',
        version: '3.1.1',
      }
      files.lock.snapshots['@peculiar/asn1-schema@3.1.1'] = { dependencies: { asn1js: '4.1.0' } }
    },
    /must contain only one @peculiar\/asn1-schema copy/,
  ],
  [
    'x509 snapshot also resolves a second asn1-schema copy',
    (files) => {
      files.lock.snapshots['@peculiar/x509@2.2.0'].dependencies[ASN1_SCHEMA] = '3.1.1'
      files.lock.snapshots['@peculiar/asn1-schema@3.1.1'] = { dependencies: { asn1js: '4.1.0' } }
    },
    /must share one @peculiar\/asn1-schema copy/,
  ],
  [
    'lockfile carries a second asn1-schema instance with another peer set',
    (files) => {
      files.lock.snapshots[`${ASN1_SCHEMA}@2.11.1(asn1js@3.1.0)`] = {
        dependencies: { asn1js: '3.1.0' },
      }
    },
    /must contain only one @peculiar\/asn1-schema copy/,
  ],
  [
    'plane package.json drifts from the lockfile x509 declaration',
    (files) => {
      files.planePackage.dependencies[X509] = '3.1.0'
    },
    /must declare the same @peculiar\/x509/,
  ],
]) {
  test(`x509 alignment rejects ${name}`, () => {
    const files = load()
    mutate(files)
    assert.throws(() => checkAlignment(files), message)
  })
}
