import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  ERROR_CODES_FILE,
  extractErrorCodesFromSource,
  findSuffixCollisions,
  generateErrorCodeRegistry,
  scanErrorCodes,
  validateErrorCodeRegistry,
} from '../../contract/lib/error-codes.mjs'

const root = process.cwd()
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '../check-error-codes.mjs')

test('source scanner extracts exact OF_* string literals deterministically', () => {
  const codes = extractErrorCodesFromSource(`
    const a = 'OF_ALPHA_BETA'
    const b = "OF_DOUBLE_QUOTED"
    const c = 'prefix OF_NOT_A_LITERAL suffix'
    const d = 'OF_invalid_lowercase'
    const e = \`OF_TEMPLATE_ONLY\`
    // 'OF_ALPHA_BETA' repeated
  `)
  assert.deepEqual(codes, ['OF_ALPHA_BETA', 'OF_DOUBLE_QUOTED'])
})

test('repository registry covers every discovered code with valid entries', () => {
  const discovered = scanErrorCodes(root)
  const registry = JSON.parse(readFileSync(path.join(root, ERROR_CODES_FILE), 'utf8'))
  const result = validateErrorCodeRegistry(registry, discovered.codes)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.warnings, [])
  const registered = new Set(registry.codes.map((entry) => entry.code))
  for (const code of discovered.codes) assert.ok(registered.has(code), code)
  assert.ok(discovered.codes.length > 400)
})

test('authz, session, MFA and step-up families are classified contract with meanings', () => {
  const registry = JSON.parse(readFileSync(path.join(root, ERROR_CODES_FILE), 'utf8'))
  const byCode = new Map(registry.codes.map((entry) => [entry.code, entry]))
  for (const prefix of [
    'OF_STEP_UP_',
    'OF_MFA_',
    'OF_PASSKEY_',
    'OF_SECOND_FACTOR_',
    'OF_CLI_AUTH_',
  ]) {
    const members = registry.codes.filter((entry) => entry.code.startsWith(prefix))
    assert.ok(members.length > 0, prefix)
    for (const entry of members) {
      assert.equal(entry.stability, 'contract', entry.code)
      assert.ok(entry.meaning.trim().length > 0, entry.code)
    }
  }
  for (const code of [
    'OF_UNAUTHORIZED',
    'OF_FORBIDDEN',
    'OF_API_KEY_SCOPE',
    'OF_API_KEY_MASTER_ONLY',
    'OF_CREDENTIAL_MASTER_ONLY',
    'OF_ALERT_RULES_DEPLOYER_ONLY',
    'OF_ALERT_RULES_GLOBAL_ADMIN_ONLY',
    'OF_METRICS_HOST_ADMIN_ONLY',
    'OF_USERS_ADMIN_ONLY',
    'OF_MEMBER_API_KEY_SCOPE',
    'OF_MEMBER_CREDENTIAL_REQUIRES_SESSION',
    'OF_SESSION_REQUIRED',
    'OF_SESSION_INVALID',
    'OF_REAUTH_REQUIRED',
    'OF_REAUTH_FAILED',
    'OF_NOT_FOUND',
    'OF_CONFLICT',
  ]) {
    const entry = byCode.get(code)
    assert.ok(entry, code)
    assert.equal(entry.stability, 'contract', code)
    assert.ok(entry.meaning.trim().length > 0, code)
  }
})

test('unregistered literals fail validation and registered new codes require a meaning', () => {
  const discovered = ['OF_DEMO_EXISTING', 'OF_DEMO_NEW']
  const registry = {
    schemaVersion: 1,
    codes: [
      { code: 'OF_DEMO_EXISTING', meaning: '', stability: 'undecided', grandfathered: true },
      { code: 'OF_DEMO_NEW', meaning: '', stability: 'undecided' },
    ],
  }
  const result = validateErrorCodeRegistry(registry, discovered)
  assert.ok(
    result.errors.some(
      (error) => error.includes('OF_DEMO_NEW') && error.includes('meaning is required')
    )
  )
  assert.ok(!result.errors.some((error) => error.includes('OF_DEMO_EXISTING')))

  const missing = validateErrorCodeRegistry(
    {
      schemaVersion: 1,
      codes: [{ code: 'OF_DEMO_EXISTING', meaning: 'x', stability: 'internal' }],
    },
    discovered
  )
  assert.ok(missing.errors.some((error) => error.includes('unregistered error code OF_DEMO_NEW')))
})

test('registry validation rejects invalid stability, duplicates and contract blanks', () => {
  const result = validateErrorCodeRegistry(
    {
      schemaVersion: 1,
      codes: [
        { code: 'OF_DUP_CODE', meaning: 'First.', stability: 'contract' },
        { code: 'OF_DUP_CODE', meaning: '', stability: 'contract', grandfathered: true },
        { code: 'OF_BAD_STABILITY', meaning: 'x', stability: 'stable' },
        {
          code: 'OF_FILLED_LEGACY',
          meaning: 'Filled.',
          stability: 'undecided',
          grandfathered: true,
        },
      ],
    },
    ['OF_DUP_CODE', 'OF_BAD_STABILITY', 'OF_FILLED_LEGACY']
  )
  assert.ok(result.errors.some((error) => error.includes('duplicate error code registry entry')))
  assert.ok(
    result.errors.some((error) =>
      error.includes('stability must be contract, internal or undecided')
    )
  )
  assert.ok(
    result.errors.some((error) =>
      error.includes('contract error codes require a non-empty meaning')
    )
  )
  assert.ok(result.errors.some((error) => error.includes('remove grandfathered')))
})

test('suffix collision heuristic warns for UNKNOWN/NOT_FOUND stem conflicts', () => {
  assert.deepEqual(findSuffixCollisions(['OF_ALPHA_UNKNOWN', 'OF_ALPHA_NOT_FOUND']).length, 1)
  assert.deepEqual(findSuffixCollisions(['OF_ALPHA_UNKNOWN', 'OF_BETA_NOT_FOUND']), [])
  const registry = {
    schemaVersion: 1,
    codes: [
      { code: 'OF_ALPHA_NOT_FOUND', meaning: 'Missing.', stability: 'contract' },
      { code: 'OF_ALPHA_UNKNOWN', meaning: 'Unknown.', stability: 'contract' },
    ],
  }
  const result = validateErrorCodeRegistry(registry, ['OF_ALPHA_NOT_FOUND', 'OF_ALPHA_UNKNOWN'])
  assert.equal(result.errors.length, 0)
  assert.ok(result.warnings.some((warning) => warning.includes('OF_ALPHA_UNKNOWN')))
  assert.ok(result.warnings.some((warning) => warning.includes('OF_ALPHA_NOT_FOUND')))
})

test('CLI init generates a baseline and the gate fails on an unregistered literal', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'error-codes-'))
  try {
    mkdirSync(path.join(temp, 'apps/demo/src'), { recursive: true })
    mkdirSync(path.join(temp, 'packages/demo'), { recursive: true })
    writeFileSync(path.join(temp, 'apps/demo/src/throw.ts'), "throw new Error('OF_DEMO_NEW')\n")
    writeFileSync(
      path.join(temp, 'packages/demo/Panel.vue'),
      "<script setup>const code = 'OF_DEMO_VUE'</script>\n"
    )
    const init = spawnSync(process.execPath, [script, '--init'], { cwd: temp, encoding: 'utf8' })
    assert.equal(init.status, 0, init.stderr)
    const generated = JSON.parse(readFileSync(path.join(temp, ERROR_CODES_FILE), 'utf8'))
    assert.deepEqual(generated, generateErrorCodeRegistry(['OF_DEMO_NEW', 'OF_DEMO_VUE']))
    const generatedCheck = spawnSync(process.execPath, [script], { cwd: temp, encoding: 'utf8' })
    assert.equal(generatedCheck.status, 0, generatedCheck.stderr)

    writeFileSync(
      path.join(temp, ERROR_CODES_FILE),
      `${JSON.stringify({ schemaVersion: 1, codes: [] }, null, 2)}\n`
    )
    const failed = spawnSync(process.execPath, [script], { cwd: temp, encoding: 'utf8' })
    assert.notEqual(failed.status, 0)
    assert.match(failed.stdout, /unregistered error code OF_DEMO_NEW/)
    assert.match(failed.stdout, /unregistered error code OF_DEMO_VUE/)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
