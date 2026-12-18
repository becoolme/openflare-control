import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { untypedErrorDiagnostic } from 'openflare-runner-core'

test('untyped error diagnostics omit message text and non-runner paths', () => {
  const secret = 'runner-core-test-secret-0123456789abcdef'
  const root = join(tmpdir(), 'runner-core-diagnostic-root')
  const inside = pathToFileURL(join(root, 'cacheSlots.mjs')).href
  const nested = pathToFileURL(join(root, 'nested', 'buildkit.mjs')).href
  const unsafeInside = pathToFileURL(join(root, 'bad secret.mjs')).href
  const outside = pathToFileURL(join(tmpdir(), 'runner-core-diagnostic-outside.mjs')).href
  const error = Object.assign(new TypeError(`cache acquire failed with ${secret}`), {
    code: 'ENOENT',
    errno: -2,
    syscall: 'open',
  })
  error.stack = [
    `TypeError: cache acquire failed with ${secret}`,
    `    at acquire (${inside}:321:11)`,
    `    at async run (${nested}:12:3)`,
    `    at unsafePath (${unsafeInside}:9:8)`,
    `    at userControlled (${outside}:4:1)`,
    '    at node:internal/modules/esm/load:1:1',
  ].join('\n')

  const diagnostic = untypedErrorDiagnostic(error, { moduleRoots: [root] })

  assert.equal(
    diagnostic,
    'type=TypeError code=ENOENT errno=-2 syscall=open at=cacheSlots.mjs:321,nested/buildkit.mjs:12'
  )
  assert.equal(diagnostic.includes(secret), false)
  assert.equal(diagnostic.includes(root), false)
  assert.equal(diagnostic.includes('bad secret'), false)
  assert.equal(diagnostic.includes('outside'), false)
})

test('untyped error diagnostics drop unsafe field values', () => {
  const secret = 'runner-core-field-secret-0123456789abcdef'
  const root = join(tmpdir(), 'runner-core-diagnostic-fields')
  const inside = pathToFileURL(join(root, 'cacheSlots.mjs')).href
  const error = Object.assign(new Error(`failure ${secret}`), {
    code: `bad-${secret}`,
    errno: secret,
    syscall: secret,
  })
  error.stack = [`Error: failure ${secret}`, `    at acquire (${inside}:42:7)`].join('\n')

  const diagnostic = untypedErrorDiagnostic(error, { moduleRoots: [root] })

  assert.equal(diagnostic, 'type=Error at=cacheSlots.mjs:42')
  assert.equal(diagnostic.includes(secret), false)
})

test('untyped error diagnostics recognize runner-core module frames without caller roots', () => {
  const coreModule = new URL('../src/errors.mjs', import.meta.url).href
  const error = new Error('runner-core secret')
  error.stack = ['Error: runner-core secret', `    at read (${coreModule}:10:5)`].join('\n')

  assert.equal(untypedErrorDiagnostic(error), 'type=Error at=errors.mjs:10')
})

test('untyped error diagnostics handle non-error throws', () => {
  assert.equal(untypedErrorDiagnostic('secret in a string'), 'type=string')
  assert.equal(untypedErrorDiagnostic(null), 'type=null')
})
