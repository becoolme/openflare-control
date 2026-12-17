import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import {
  INPUT_SCHEMA_BASELINE,
  scanInputSchemas,
  summarizeInputSchemas,
  validateInputSchemaBaseline,
} from '../lib/input-schemas.mjs'

const root = process.cwd()
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '../check-input-schemas.mjs')

function fixture(t, files) {
  const directory = mkdtempSync(path.join(tmpdir(), 'input-schemas-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const [relative, source] of Object.entries(files)) {
    const file = path.join(directory, relative)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, source)
  }
  return directory
}

function baseline(entries = []) {
  return {
    schemaVersion: 1,
    purpose: 'Reviewed exceptions for input schema strictness tests.',
    entries,
  }
}

test('finds non-strict named object input schemas', (t) => {
  const directory = fixture(t, {
    'apps/plane/src/admin/widgets.ts': `
import { z } from 'zod'
export const createWidgetInput = z.object({ name: z.string() })
`,
  })
  const { findings } = scanInputSchemas(directory)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].symbol, 'createWidgetInput')
  assert.equal(findings[0].shape, 'object')
  assert.equal(findings[0].strict, false)
  assert.deepEqual(summarizeInputSchemas(findings), {
    inputSchemas: 1,
    strict: 0,
    nonStrict: 1,
  })
})

test('accepts strict objects, strict objects via chains, strict unions and strict aliases', (t) => {
  const directory = fixture(t, {
    'apps/plane/src/admin/widgets.ts': `
import { z } from 'zod'
export const createWidgetInput = z.object({ name: z.string() }).strict()
export const patchWidgetBody = z.strictObject({ name: z.string().optional() })
export const widgetKindsInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('a') }),
  z.object({ kind: z.literal('b') }).strict(),
])
export const widgetUnionInput = z.union([
  z.strictObject({ name: z.string() }),
  z.object({ id: z.string() }).strict().extend({ note: z.string().optional() }),
])
export const extendedInput = z
  .strictObject({ name: z.string() })
  .extend({ count: z.number().optional() })
  .superRefine(() => {})
export const widgetAliasPatch = createWidgetInput
`,
  })
  const { findings } = scanInputSchemas(directory)
  assert.equal(findings.length, 6)
  assert.ok(
    findings.every((finding) => finding.strict),
    JSON.stringify(findings)
  )
  assert.equal(summarizeInputSchemas(findings).nonStrict, 0)
})

test('rejects non-strict union members, non-strict extends and passthrough schemas', (t) => {
  const directory = fixture(t, {
    'apps/plane/src/admin/widgets.ts': `
import { z } from 'zod'
export const mixedKindsInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('a') }),
  z.object({ kind: z.literal('b') }),
])
export const looseBody = z.object({ name: z.string() }).extend({ count: z.number() })
export const passthroughPatch = z.strictObject({ name: z.string() }).passthrough()
export const loosedBody = z.strictObject({ name: z.string() }).loose()
`,
  })
  const { findings } = scanInputSchemas(directory)
  assert.deepEqual(
    findings.map((finding) => [finding.symbol, finding.shape, finding.strict]),
    [
      ['mixedKindsInput', 'discriminatedUnion', false],
      ['looseBody', 'object', false],
      ['passthroughPatch', 'object', false],
      ['loosedBody', 'object', false],
    ]
  )
})

test('resolves cross-file aliases and re-exports when checking strictness', (t) => {
  const directory = fixture(t, {
    'apps/plane/src/base.ts': `
import { z } from 'zod'
export const looseBase = z.object({ name: z.string() })
export const strictBase = z.strictObject({ name: z.string() })
`,
    'apps/plane/src/reexport.ts': `export { looseBase, strictBase } from './base.js'`,
    'apps/plane/src/consumer.ts': `
import { looseBase, strictBase } from './reexport.js'
export const looseAliasInput = looseBase
export const strictAliasInput = strictBase
`,
  })
  const { findings } = scanInputSchemas(directory)
  const bySymbol = new Map(findings.map((finding) => [finding.symbol, finding]))
  assert.equal(bySymbol.get('looseAliasInput')?.strict, false)
  assert.equal(bySymbol.get('strictAliasInput')?.strict, true)
})

test('resolves aliases in their lexical scope instead of a shadowed top-level name', (t) => {
  const directory = fixture(t, {
    'apps/plane/src/admin/widgets.ts': `
import { z } from 'zod'
const helper = z.strictObject({ name: z.string() })
export const topLevelBody = helper
export function build() {
  const helper = z.object({ name: z.string() })
  const widgetInput = helper
  return widgetInput
}
`,
  })
  const { findings } = scanInputSchemas(directory)
  const bySymbol = new Map(findings.map((finding) => [finding.symbol, finding]))
  assert.equal(bySymbol.get('topLevelBody')?.strict, true)
  assert.equal(bySymbol.get('widgetInput')?.strict, false)
})

test('ignores non-schema variables whose names end in Input, Body or Patch', (t) => {
  const directory = fixture(t, {
    'apps/plane/src/admin/widgets.ts': `
import { z } from 'zod'
const workerIdInput = z.string().min(1)
const primitiveKindsInput = z.union([z.string(), z.number()])
const requestBody = JSON.stringify({ name: 'widget' })
const readBody = async () => requestBody
const parsedInput = JSON.parse(requestBody)
const versionInput = { name: 'widget', body: readBody, parsed: parsedInput, id: workerIdInput, kinds: primitiveKindsInput }
const maybeBody = Math.random() > 0.5 ? undefined : versionInput
export { maybeBody }
`,
  })
  const { findings } = scanInputSchemas(directory)
  assert.deepEqual(findings, [])
})

test('baseline allows reviewed exceptions and fails on missing, stale and invalid entries', (t) => {
  const directory = fixture(t, {
    'apps/plane/src/admin/widgets.ts': `
import { z } from 'zod'
export const browserExtensionInput = z.object({ name: z.string() })
export const createWidgetInput = z.strictObject({ name: z.string() })
`,
  })
  const { findings } = scanInputSchemas(directory)
  const exception = {
    file: 'apps/plane/src/admin/widgets.ts',
    symbol: 'browserExtensionInput',
    reason: 'Browser clients may add extension fields to this payload.',
  }
  assert.deepEqual(validateInputSchemaBaseline(baseline([exception]), findings), [])

  const missing = validateInputSchemaBaseline(baseline(), findings)
  assert.ok(
    missing.some((error) => error.includes('browserExtensionInput') && error.includes('.strict()'))
  )

  const stale = validateInputSchemaBaseline(
    baseline([
      exception,
      {
        file: 'apps/plane/src/admin/widgets.ts',
        symbol: 'removedInput',
        reason: 'This schema no longer exists in the repository.',
      },
      {
        file: 'apps/plane/src/admin/widgets.ts',
        symbol: 'createWidgetInput',
        reason: 'This schema is already strict and cannot be excepted.',
      },
    ]),
    findings
  )
  assert.ok(stale.some((error) => error.includes('removedInput') && error.includes('stale')))
  assert.ok(
    stale.some((error) => error.includes('createWidgetInput') && error.includes('now strict'))
  )

  const invalid = validateInputSchemaBaseline(
    baseline([
      { ...exception, reason: 'short' },
      exception,
      exception,
      { ...exception, symbol: 'otherInput', file: '../outside.ts' },
    ]),
    findings
  )
  assert.ok(invalid.some((error) => error.includes('one-line justification')))
  assert.ok(invalid.some((error) => error.includes('duplicate')))
  assert.ok(invalid.some((error) => error.includes('repository-relative path')))
})

test('CLI fails on a newly added non-strict input schema until it is strict or allowlisted', (t) => {
  const directory = fixture(t, {
    'apps/plane/src/admin/widgets.ts': `
import { z } from 'zod'
export const createWidgetInput = z.object({ name: z.string() })
`,
    [INPUT_SCHEMA_BASELINE]: `${JSON.stringify(baseline(), null, 2)}\n`,
  })
  const failed = spawnSync(process.execPath, [script, '--root', directory], {
    encoding: 'utf8',
  })
  assert.equal(failed.status, 1, failed.stderr)
  const failedReport = JSON.parse(failed.stdout)
  assert.equal(failedReport.ok, false)
  assert.ok(
    failedReport.errors.some(
      (error) => error.includes('createWidgetInput') && error.includes('.strict()')
    )
  )

  writeFileSync(
    path.join(directory, INPUT_SCHEMA_BASELINE),
    `${JSON.stringify(
      baseline([
        {
          file: 'apps/plane/src/admin/widgets.ts',
          symbol: 'createWidgetInput',
          reason: 'Temporary compatibility schema with browser-added extension fields.',
        },
      ]),
      null,
      2
    )}\n`
  )
  const passed = spawnSync(process.execPath, [script, '--root', directory], {
    encoding: 'utf8',
  })
  assert.equal(passed.status, 0, passed.stderr)
  assert.equal(JSON.parse(passed.stdout).ok, true)
})

test('repository input schemas pass the strictness gate and quality lane runs the check', () => {
  const { findings } = scanInputSchemas(root)
  const savedBaseline = JSON.parse(readFileSync(path.join(root, INPUT_SCHEMA_BASELINE), 'utf8'))
  assert.deepEqual(validateInputSchemaBaseline(savedBaseline, findings), [])
  assert.ok(findings.length > 100)
  assert.deepEqual(
    findings
      .filter((finding) => !finding.strict)
      .map((finding) => `${finding.file}:${finding.symbol}`),
    [
      'apps/plane/src/admin/mfa.ts:passkeyAssertionInput',
      'apps/plane/src/admin/mfa.ts:passkeyAttestationInput',
    ]
  )

  const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(packageJson.scripts?.['check:input-schemas'], 'node scripts/check-input-schemas.mjs')
  const ci = parse(readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8'))
  const steps = (ci.jobs?.quality?.steps ?? []).map((step) => step.run ?? '')
  assert.ok(steps.includes('pnpm check:input-schemas'))
})
