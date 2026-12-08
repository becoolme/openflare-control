import test from 'node:test'
import assert from 'node:assert/strict'
import { failurePayloadForError, RunnerError } from '../lib/errors.mjs'
import { Redactor } from '../lib/redaction.mjs'
import { testInstallationToken, testToken } from './helpers.mjs'

test('redacts registered secrets, GitHub tokens, JWTs, credential URLs, and bearer headers', () => {
  const redactor = new Redactor([testToken, testInstallationToken])
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxMjMifQ.signaturepart'
  const input = [
    `plane=${testToken}`,
    `installation=${testInstallationToken}`,
    `pat=ghp_1234567890abcdefghij`,
    `jwt=${jwt}`,
    'remote=https://x-access-token:super-secret@github.com/o/r.git',
    'header=Authorization: bearer abcdef1234567890',
  ].join(' ')
  const output = redactor.redact(input)
  assert.equal(output.includes(testToken), false)
  assert.equal(output.includes(testInstallationToken), false)
  assert.equal(output.includes('ghp_1234567890abcdefghij'), false)
  assert.equal(output.includes(jwt), false)
  assert.equal(output.includes('super-secret@github.com'), false)
  assert.equal(output.includes('abcdef1234567890'), false)
  assert.match(output, /\[redacted/)
})

test('failure payloads are concise and never contain registered secrets', () => {
  const redactor = new Redactor([testToken, testInstallationToken])
  const error = new RunnerError(
    'BUILD_FAILED',
    `build failed with ${testToken}\nand ${testInstallationToken}`,
    { step: 'build', metadata: { output: `token=${testInstallationToken}` } }
  )
  const failure = failurePayloadForError(error, redactor)
  assert.equal(failure.errorCode, 'BUILD_FAILED')
  assert.equal(failure.errorMessage.includes(testToken), false)
  assert.equal(failure.errorMessage.includes(testInstallationToken), false)
  assert.equal(JSON.stringify(failure.metadata).includes(testInstallationToken), false)
  assert.equal(failure.errorMessage.includes('\n'), false)
  assert.equal(failure.step, 'build')
})

test('remove drops job secrets but never the static ones', () => {
  const staticSecret = 'static-runner-token-0123456789'
  const jobSecret = 'job-installation-token-0123456789'
  const redactor = new Redactor([staticSecret])
  redactor.add(jobSecret)
  assert.equal(redactor.redact(jobSecret).includes(jobSecret), false)
  redactor.remove(jobSecret)
  assert.equal(redactor.redact(jobSecret).includes(jobSecret), true)
  assert.equal(redactor.secrets.has(jobSecret), false)
  redactor.remove(staticSecret)
  assert.equal(redactor.redact(staticSecret).includes(staticSecret), false)
  assert.equal(redactor.secrets.has(staticSecret), true)
})

test('registered multiline secrets are redacted in JSON-escaped form', () => {
  const pem = '-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----\n'
  const redactor = new Redactor([pem])
  const output = redactor.redact(JSON.stringify({ key: pem }))
  assert.equal(output.includes('abc123'), false)
  assert.equal(output.includes('BEGIN PRIVATE KEY'), false)
})

test('unknown exceptions are opaque in plane failure payloads', () => {
  const redactor = new Redactor([])
  const failure = failurePayloadForError(new Error(`sensitive ${testToken}`), redactor)
  assert.equal(failure.errorCode, 'RUNNER_INTERNAL_ERROR')
  assert.equal(failure.errorMessage, 'unexpected runner error')
  assert.equal(failure.errorMessage.includes(testToken), false)
})

test('malformed typed error codes are normalized to a plane-valid opaque code', () => {
  const failure = failurePayloadForError(
    new RunnerError('lower-case-invalid', 'bad internal code'),
    new Redactor([])
  )
  assert.equal(failure.errorCode, 'RUNNER_INTERNAL_ERROR')
  assert.match(failure.errorMessage, /bad internal code/)
})
