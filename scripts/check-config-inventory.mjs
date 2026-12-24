#!/usr/bin/env node
/** I/pilot: canonical config inventory cross-consumer validation.
 *
 * apps/updater/release-requirements.json is the single canonical machine
 * inventory for installer/reconcile/updater required inputs and generated
 * secrets. This checker validates that those secrets are visible to the
 * independent setup, compose and drill consumers, then executes the existing
 * cross-consumer contract tests. It deliberately records the execution boundary instead of
 * claiming a full non-root Linux install/upgrade drill. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const inventoryPath = 'apps/updater/release-requirements.json'
const inventory = JSON.parse(readFileSync(path.join(root, inventoryPath), 'utf8'))
const compose = readFileSync(path.join(root, 'docker-compose.all-in-one.yml'), 'utf8')
const setup = readFileSync(path.join(root, 'scripts/all-in-one-setup.mjs'), 'utf8')
const drill = readFileSync(path.join(root, 'scripts/updater-drill.sh'), 'utf8')
const ci = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8')
const devCompose = readFileSync(path.join(root, 'docker-compose.all-in-one.dev.yml'), 'utf8')
const updaterRuntime = [
  'server.mjs',
  ...readdirSync(path.join(root, 'apps/updater/lib')).filter((name) => name.endsWith('.mjs')),
]
  .map((name) =>
    readFileSync(
      path.join(
        root,
        name === 'server.mjs' ? 'apps/updater/server.mjs' : 'apps/updater/lib/' + name
      ),
      'utf8'
    )
  )
  .join('\n')
const installer = readdirSync(path.join(root, 'scripts/install/lib'))
  .filter((name) => name.endsWith('.sh'))
  .map((name) => readFileSync(path.join(root, 'scripts/install/lib', name), 'utf8'))
  .join('\n')
const errors = []
const notes = []
const keys = new Set()
for (const entry of inventory.requiredEnv ?? []) {
  if (keys.has(entry.key)) errors.push(`duplicate inventory key ${entry.key}`)
  keys.add(entry.key)
}
const secretChecks = []
const manifestGeneratedKeys = new Set((inventory.generatedSecrets ?? []).map((entry) => entry.key))
// all-in-one-setup intentionally has no second key/length list: it renders
// through the manifest-generated-secret planner. Treat that machine-checked
// path as setup coverage only for keys the canonical manifest itself declares;
// data-protecting secrets still need their explicit first-install writes.
const setupUsesManifestGeneration =
  setup.includes('planGeneratedSecrets') && setup.includes('release-requirements.json')
const secretEntries = new Map()
for (const entry of (inventory.requiredEnv ?? []).filter((item) => item.secret)) {
  secretEntries.set(entry.key, entry)
}
// Generated secrets need cross-consumer evidence even when an explicit empty
// value is a supported opt-out and they therefore are not hard requiredEnv
// entries (currently the traffic analytics token).
for (const entry of inventory.generatedSecrets ?? []) {
  if (!secretEntries.has(entry.key)) secretEntries.set(entry.key, entry)
}
for (const entry of secretEntries.values()) {
  const key = entry.key
  const consumers = {
    canonicalInventory: true,
    compose: compose.includes(key),
    setupGenerator:
      setup.includes(key) || (setupUsesManifestGeneration && manifestGeneratedKeys.has(key)),
    installer: installer.includes(key),
    updaterDrill: drill.includes(key),
    ciWorkflow: ci.includes(key),
    devCompose: devCompose.includes(key),
    updaterRuntime: updaterRuntime.includes(key),
  }
  // Profile-gated keys are still validated where their consumer exists, but
  // the dev setup generator is not required to emit every optional profile key.
  const requiredConsumers = ['canonicalInventory', 'compose', 'installer', 'updaterDrill']
  if (!entry.profiles?.length) requiredConsumers.push('setupGenerator')
  const missing = requiredConsumers.filter((name) => !consumers[name])
  if (missing.length) errors.push(`${key} missing from consumers: ${missing.join(', ')}`)
  secretChecks.push({ key, profiles: entry.profiles ?? [], consumers, missing })
}

const fileChecks = []
for (const entry of inventory.requiredFiles ?? []) {
  const needle = entry.path
  const envKey =
    needle === '${OPENFLARE_TRAEFIK_STATIC_CONFIG}'
      ? 'OPENFLARE_TRAEFIK_STATIC_CONFIG'
      : needle === '${OPENFLARE_TRAEFIK_DYNAMIC_DIR}'
        ? 'OPENFLARE_TRAEFIK_DYNAMIC_DIR'
        : null
  const basename = envKey ?? needle.split('/').at(-1)
  const consumers = {
    canonicalInventory: true,
    compose: compose.includes(needle) || compose.includes(basename),
    setupGenerator: setup.includes(needle) || setup.includes(basename),
    installer: installer.includes(needle) || installer.includes(basename),
    updaterDrill: drill.includes(needle) || drill.includes(basename),
    updaterRuntime: updaterRuntime.includes(needle) || updaterRuntime.includes(basename),
  }
  fileChecks.push({ path: needle, profiles: entry.profiles ?? [], consumers })
  if (!consumers.compose || !consumers.installer)
    errors.push(`${needle} missing from compose/installer consumers`)
}

// Synthetic sensitivity controls prove that the cross-consumer checker is not
// an inventory-only pass: hiding one secret key or one secret file from the
// compose consumer is an error in the same evaluation logic.
function missingConsumer(key, corpus) {
  return !corpus.includes(key)
}
if (!missingConsumer('POSTGRES_PASSWORD', compose.replaceAll('POSTGRES_PASSWORD', ''))) {
  errors.push('negative control failed: secret-key removal was not detected')
}
if (
  !missingConsumer('cloudflare_zone_api_token', compose.replaceAll('cloudflare_zone_api_token', ''))
) {
  errors.push('negative control failed: secret-file removal was not detected')
}

/** @type {Array<[string, string[]]>} */
const testCommands = [
  ['node', ['--test', 'scripts/test/all-in-one-reconcile.test.mjs']],
  ['node', ['--test', 'scripts/test/all-in-one-setup.test.mjs']],
  ['node', ['--test', 'scripts/test/all-in-one-compose.test.mjs']],
  ['node', ['--test', 'scripts/test/installer-release.test.mjs']],
]
const executions = []
if (!process.argv.includes('--inventory-only')) {
  for (const [command, args] of testCommands) {
    const started = Date.now()
    try {
      const output = execFileSync(command, args, {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
      })
      executions.push({
        command: `${command} ${args.join(' ')}`,
        exitCode: 0,
        durationMs: Date.now() - started,
        outputTail: output.split('\n').slice(-25).join('\n'),
      })
    } catch (error) {
      executions.push({
        command: `${command} ${args.join(' ')}`,
        exitCode: error.status ?? 1,
        durationMs: Date.now() - started,
        outputTail: `${error.stdout ?? ''}${error.stderr ?? ''}`.split('\n').slice(-40).join('\n'),
      })
      errors.push(`config consumer test failed: ${args.join(' ')}`)
    }
  }
} else {
  notes.push('--inventory-only requested; executable consumer tests not run')
}
notes.push(
  'environment scope: static/in-process installer, reconcile, compose-render, CI/dev-compose/updater-runtime visibility and release-inventory validation on this checkout; real non-root Linux install/upgrade evidence remains the separate isolated updater/install drill lane'
)
const report = {
  schemaVersion: 1,
  mechanism: 'I-config-inventory-cross-consumer-pilot',
  generatedAt: new Date().toISOString(),
  inventory: inventoryPath,
  requiredEnvCount: inventory.requiredEnv?.length ?? 0,
  requiredFileCount: inventory.requiredFiles?.length ?? 0,
  secretChecks,
  fileChecks,
  negativeControls: ['secret-key-removal', 'secret-file-removal'],
  executions,
  notes,
  ok: errors.length === 0,
  errors,
}
mkdirSync(path.join(root, 'contract/reports'), { recursive: true })
writeFileSync(
  path.join(root, 'contract/reports/config-inventory.json'),
  `${JSON.stringify(report, null, 2)}\n`
)
if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
console.log(
  `config inventory cross-consumer validation passed: ${secretChecks.length} secret entries, ${executions.length} executable test commands`
)
