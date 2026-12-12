import test from 'node:test'
import assert from 'node:assert/strict'
import { findImageSecretLeaks, redactedLeakReport, secretEncodings } from '../lib/secretLeak.mjs'

const SECRET = 'build-secret-0123456789abcdef'

/** @param {unknown} value */
function json(value) {
  return JSON.parse(JSON.stringify(value))
}

test('secret encodings cover exact, base64, hex and deduplicated forms', () => {
  const encodings = secretEncodings(SECRET)
  const byName = new Map(encodings.map((entry) => [entry.encoding, entry.value]))
  assert.equal(byName.get('plain'), SECRET)
  assert.equal(byName.get('base64'), Buffer.from(SECRET).toString('base64'))
  assert.equal(
    byName.get('base64-no-pad'),
    Buffer.from(SECRET).toString('base64').replace(/=+$/, '')
  )
  assert.equal(byName.get('hex'), Buffer.from(SECRET).toString('hex'))
  // For this identifier the URL and JSON forms equal the plain form, so they
  // are deduplicated rather than counted twice.
  assert.equal(byName.has('url'), false)
  assert.equal(byName.has('json'), false)
  assert.equal(new Set(encodings.map((entry) => entry.value)).size, encodings.length)
})

test('URL and JSON escaping are searched when they differ from the plain secret', () => {
  const special = 'build secret/+="value"'
  const values = secretEncodings(special).map((entry) => entry.value)
  assert.equal(values.includes(encodeURIComponent(special)), true)
  assert.equal(values.includes(JSON.stringify(special).slice(1, -1)), true)
})

test('short secret values are ignored like the log redactor', () => {
  assert.deepEqual(secretEncodings('short'), [])
  assert.equal(findImageSecretLeaks({ imageConfig: {}, secretValues: ['short'] }).leaked, false)
})

test('ENV, labels, history and build arguments are each reported by fixed location', () => {
  const base64 = Buffer.from(SECRET, 'utf8').toString('base64')
  const scan = findImageSecretLeaks({
    imageConfig: {
      author: `built by ${SECRET}`,
      config: {
        Env: [`NPM_TOKEN=${SECRET}`],
        Labels: { owner: base64 },
        WorkingDir: '/app',
      },
      history: [{ created_by: `RUN cp /run/secrets/NPM_TOKEN ${SECRET}` }],
    },
    buildArgs: { TOKEN: SECRET },
    secretValues: [SECRET],
  })
  assert.equal(scan.leaked, true)
  assert.deepEqual(scan.fields, ['buildArgs', 'config', 'env', 'history', 'labels'])
  assert.deepEqual(scan.encodings, ['base64', 'base64-no-pad', 'plain'])
  assert.equal(
    scan.findings.some((entry) => entry.location === 'config.Env[0]'),
    true
  )
  assert.equal(
    scan.findings.some((entry) => entry.location === 'config.Labels'),
    true
  )
  assert.equal(
    scan.findings.some((entry) => entry.location === 'history[0]'),
    true
  )
  assert.equal(
    scan.findings.some((entry) => entry.location === 'buildArgs'),
    true
  )
})

test('a clean image reports no leak and no findings', () => {
  const scan = findImageSecretLeaks({
    imageConfig: {
      architecture: 'amd64',
      os: 'linux',
      config: { Env: ['PATH=/usr/bin'], Labels: { maintainer: 'team' } },
      history: [{ created_by: 'RUN npm ci' }],
    },
    buildArgs: { NODE_ENV: 'production' },
    secretValues: [SECRET],
  })
  assert.deepEqual(scan, {
    leaked: false,
    matches: 0,
    findings: [],
    fields: [],
    encodings: [],
    truncated: false,
  })
})

test('the redacted report never contains a matched value or arbitrary config key', () => {
  const scan = findImageSecretLeaks({
    imageConfig: {
      config: { Env: [`NPM_TOKEN=${SECRET}`], Labels: { [SECRET]: SECRET } },
      history: [{ created_by: SECRET }],
    },
    secretValues: [SECRET],
  })
  assert.equal(scan.leaked, true)
  const report = redactedLeakReport(scan)
  assert.equal(JSON.stringify(report).includes(SECRET), false)
  assert.equal(JSON.stringify(scan.findings).includes(SECRET), false)
  assert.deepEqual(report.fields, ['env', 'history', 'labels'])
  assert.equal(Number.isSafeInteger(report.matches), true)
  assert.equal(report.truncated, false)
  // The result is a plain bounded object, copied from the scan.
  assert.deepEqual(json(report), report)
})
