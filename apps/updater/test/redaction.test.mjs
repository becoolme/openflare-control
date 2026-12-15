import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEnvSecretRedactor, envSecretValues } from '../lib/redaction.mjs'

function envFileWith(lines) {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-redaction-'))
  const file = join(dir, '.env')
  writeFileSync(file, lines.join('\n'))
  return file
}

test('collects secret values from lowercase and mixed-case keys', () => {
  const file = envFileWith([
    'openflare_api_token=lowercase-secret-value',
    'Mixed_Case_PASSWORD=mixed-secret-value',
    'OF_PRIVATE_KEY=private-key-material',
    'COMPOSE_PROFILES=tls,update',
    'OPENFLARE_SCALE_TO_ZERO=1',
  ])
  const values = envSecretValues(file)
  assert.ok(values.includes('lowercase-secret-value'))
  assert.ok(values.includes('mixed-secret-value'))
  assert.ok(values.includes('private-key-material'))
  assert.equal(values.includes('tls,update'), false)
  assert.equal(values.includes('1'), false)
})

test('collects access-key and other key-shaped values, not only classic secret names', () => {
  const file = envFileWith([
    'OF_R2_ACCESS_KEY=r2-access-key-fixture',
    'OF_R2_BINDING_ACCESS_KEY=r2-binding-access-fixture',
    'of_r2_access_key=lowercase-access-fixture',
    'accessKey=camel-access-fixture',
    'APP_KEY=app-key-fixture',
    'COMPOSE_PROFILES=tls,update',
    'KEYSTONE_REGION=us-fixture',
  ])
  const values = envSecretValues(file)
  assert.ok(values.includes('r2-access-key-fixture'))
  assert.ok(values.includes('r2-binding-access-fixture'))
  assert.ok(values.includes('lowercase-access-fixture'))
  assert.ok(values.includes('camel-access-fixture'))
  assert.ok(values.includes('app-key-fixture'))
  assert.equal(values.includes('tls,update'), false)
  assert.equal(values.includes('us-fixture'), false)

  const redact = createEnvSecretRedactor(file)
  const out = redact(
    'interpolated failure: r2-access-key-fixture r2-binding-access-fixture app-key-fixture tls,update'
  )
  assert.equal(out.includes('r2-access-key-fixture'), false)
  assert.equal(out.includes('r2-binding-access-fixture'), false)
  assert.equal(out.includes('app-key-fixture'), false)
  assert.ok(out.includes('tls,update'))
  assert.match(out, /\[redacted\]/)
})

test('strips inline comments and outer whitespace from unquoted values', () => {
  const file = envFileWith([
    'APP_TOKEN=secret-one # inline comment',
    'APP_SECRET=secret-two\t# tab comment',
    'APP_PASSWORD=  padded-secret  ',
    'export APP_TOKEN_EXPORTED=exported-secret # comment',
    '  INDENTED_TOKEN=indented-secret',
    'SPACED_TOKEN = spaced-key-secret',
  ])
  const values = envSecretValues(file)
  assert.ok(values.includes('secret-one'))
  assert.ok(values.includes('secret-two'))
  assert.ok(values.includes('padded-secret'))
  assert.ok(values.includes('exported-secret'))
  assert.ok(values.includes('indented-secret'))
  assert.ok(values.includes('spaced-key-secret'))
  assert.equal(
    values.some((value) => value.includes('comment')),
    false
  )
})

test('keeps hash characters that are part of the unquoted value', () => {
  const file = envFileWith(['HASH_TOKEN=abc#def', 'LEADING_HASH_SECRET=#abc'])
  const values = envSecretValues(file)
  assert.ok(values.includes('abc#def'))
  assert.ok(values.includes('#abc'))
})

test('parses single and double quoted values with trailing comments', () => {
  const file = envFileWith([
    "SQ_TOKEN='single quoted secret' # comment",
    'DQ_TOKEN="double quoted secret" # comment',
  ])
  const values = envSecretValues(file)
  assert.ok(values.includes('single quoted secret'))
  assert.ok(values.includes('double quoted secret'))
})

test('expands the double-quote escape sequences compose expands', () => {
  const file = envFileWith([
    'ESC_TOKEN="line-one\\nline-two\\ttab\\\\slash\\"quote\\$dollar"',
    'UNKNOWN_ESC_TOKEN="keep\\qverbatim"',
  ])
  const values = envSecretValues(file)
  assert.ok(values.includes('line-one\nline-two\ttab\\slash"quote$dollar'))
  assert.ok(values.includes('keep\\qverbatim'))
})

test('an escaped quote does not terminate a double-quoted value early', () => {
  const file = envFileWith(['ESCAPED_QUOTE_TOKEN="before\\"after"'])
  assert.ok(envSecretValues(file).includes('before"after'))
})

test('short secret values are collected because they are still credentials', () => {
  const file = envFileWith(['SHORT_TOKEN=abc', 'EMPTY_SECRET=', 'QUOTED_EMPTY_SECRET=""'])
  const values = envSecretValues(file)
  assert.ok(values.includes('abc'))
  assert.equal(values.includes(''), false)
})

test('empty needles never corrupt clean output', () => {
  const file = envFileWith(['EMPTY_SECRET=', 'QUOTED_EMPTY_SECRET=""'])
  const redact = createEnvSecretRedactor(file)
  assert.equal(redact('a normal failure message'), 'a normal failure message')
})

test('an unreadable env file simply yields no needles', () => {
  assert.deepEqual(envSecretValues('/nonexistent/updater-env-file'), [])
  const redact = createEnvSecretRedactor('/nonexistent/updater-env-file')
  assert.equal(redact('message'), 'message')
})

test('overlapping values redact the longest secret first', () => {
  const file = envFileWith(['PREFIX_TOKEN=abcd', 'FULL_TOKEN=abcdefgh'])
  const redact = createEnvSecretRedactor(file)
  assert.equal(redact('leak abcdefgh here'), 'leak [redacted] here')
})

test('handles CRLF line endings without keeping the carriage return', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-redaction-'))
  const file = join(dir, '.env')
  writeFileSync(file, 'CRLF_TOKEN=crlf-secret\r\nOTHER_PASSWORD=other-secret\r\n')
  const values = envSecretValues(file)
  assert.ok(values.includes('crlf-secret'))
  assert.equal(
    values.some((value) => value.includes('\r')),
    false
  )
})

test('the redactor masks every non-canonical secret form in one message', () => {
  const file = envFileWith([
    'openflare_api_token=lower-secret # comment',
    'MIXED_Password = spaced-secret',
    'DQ_SECRET="quoted-secret"',
    'SHORT_TOKEN=tiny',
  ])
  const redact = createEnvSecretRedactor(file)
  const out = redact('failed with lower-secret and spaced-secret and quoted-secret and tiny')
  assert.equal(out, 'failed with [redacted] and [redacted] and [redacted] and [redacted]')
})
