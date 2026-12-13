import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse } from 'smol-toml'

const script = fileURLToPath(new URL('../of-k8s-check.mjs', import.meta.url))
const overlay = 'deploy/k8s/overlays/example'

function run(args) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: process.env,
  })
}

const hasOpenflare = Boolean(process.env.OPENFLARE_DIR)

test(
  'template mode accepts the shipped overlay',
  { skip: !hasOpenflare && 'OPENFLARE_DIR unset' },
  () => {
    const result = run(['--template', overlay])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /template renders clean/)
  }
)

test(
  'an unfilled overlay is rejected outside template mode',
  { skip: !hasOpenflare && 'OPENFLARE_DIR unset' },
  () => {
    const result = run([overlay])
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /REPLACE_ME|placeholder/i)
  }
)

test('a missing overlay fails closed', { skip: !hasOpenflare && 'OPENFLARE_DIR unset' }, () => {
  const result = run(['deploy/k8s/overlays/does-not-exist'])
  assert.notEqual(result.status, 0)
})

// Regression: the entrypoint guard compared import.meta.url (realpath-
// resolved, percent-encoded) with `file://${process.argv[1]}` literally.
// Invoking through a symlink, or from a path with spaces, mismatched and
// main() never ran — silent exit 0 with every validation skipped.
test('invocation through a symlinked path with spaces runs the CLI instead of skipping', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-k8s-check entrypoint '))
  try {
    const link = join(dir, 'of-k8s-check-link.mjs')
    symlinkSync(script, link)
    const runLink = (args) =>
      spawnSync(process.execPath, [link, ...args], { encoding: 'utf8', env: process.env })

    const help = runLink(['--help'])
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /Usage: node scripts\/of-k8s-check\.mjs/)

    const bogus = runLink(['--bogus'])
    assert.equal(bogus.status, 2, `${bogus.stdout}${bogus.stderr}`)
    assert.match(`${bogus.stdout}${bogus.stderr}`, /unknown argument: --bogus/)

    const missing = runLink(['deploy/k8s/overlays/does-not-exist'])
    assert.equal(missing.status, 2, `${missing.stdout}${missing.stderr}`)
    assert.match(`${missing.stdout}${missing.stderr}`, /not a kustomize overlay directory/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unresolvable entrypoint path fails closed instead of skipping validation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-k8s-check missing entrypoint '))
  try {
    const missingEntry = join(dir, 'missing-entrypoint.mjs')
    const code =
      `process.argv[1] = ${JSON.stringify(missingEntry)}; ` +
      `await import(${JSON.stringify(pathToFileURL(script).href)})`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      encoding: 'utf8',
      env: process.env,
    })
    assert.equal(result.status, 2, `${result.stdout}${result.stderr}`)
    assert.match(result.stderr, /cannot resolve the of-k8s-check entrypoint path/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const hostConfigs = [
  'deploy/k8s/base/config/of-host.toml',
  'deploy/k8s/overlays/example/config/of-host.toml',
]

// The experimental ingress WebSocket detach/reattach knobs were removed
// from the runtime (becoolme/openflare#316); of-host config is
// deny_unknown_fields, so shipping either key would crash-loop the pod.
test('shipped cells enable scale-to-zero without the removed WebSocket detach knobs', () => {
  for (const file of hostConfigs) {
    const cfg = parse(readFileSync(file, 'utf8'))
    assert.equal(cfg.scaleToZero?.enabled, true, `${file}: scaleToZero.enabled`)
    assert.ok(cfg.scaleToZero.idleMs >= 1000, `${file}: idleMs`)
    assert.ok(cfg.scaleToZero.alarmWakeGraceMs >= 1000, `${file}: alarmWakeGraceMs`)
    const ws = cfg.ingress?.websocket ?? {}
    for (const key of ['hibernation', 'hibernationReplayBytes']) {
      assert.ok(!Object.hasOwn(ws, key), `${file}: ingress.websocket.${key} was removed`)
    }
  }
})

const configPairs = [
  ['deploy/k8s/base/config/of-provider.toml', 'deploy/k8s/base/config/cell-controller.toml'],
  [
    'deploy/k8s/overlays/example/config/of-provider.toml',
    'deploy/k8s/overlays/example/config/cell-controller.toml',
  ],
]

// The cell reports the vectorize binding capability unconditionally at this
// generation, so the shipped configs must never regress to the unwired
// degraded state (deploys admitted, every op VECTORIZE_UNAVAILABLE) nor to
// the half-wired one (indexes serve but the plane refuses deletion — 409 —
// because vectorizePurge never reports).
test('shipped cells wire vectorize storage end to end', () => {
  for (const [provFile, cellFile] of configPairs) {
    const prov = parse(readFileSync(provFile, 'utf8'))
    const cell = parse(readFileSync(cellFile, 'utf8'))
    assert.equal(typeof prov.vectorize?.dir, 'string', `${provFile}: [vectorize].dir`)
    assert.equal(
      cell.storage_purge?.vectorize?.dir,
      prov.vectorize.dir,
      `${cellFile}: [storage_purge.vectorize].dir must mirror ${provFile} [vectorize].dir`
    )
  }
})

const sqlConfigs = [
  'deploy/k8s/base/config/of-sql.toml',
  'deploy/k8s/overlays/example/config/of-sql.toml',
]

// timeTravelRetentionMs lives on of-sql's PersistenceConfig. ServiceConfig is
// deny_unknown_fields, so a top-level key makes of-sql refuse to load and
// takes D1 down for the whole cell.
test('shipped of-sql configs enable time-travel retention under [persistence]', () => {
  for (const file of sqlConfigs) {
    const cfg = parse(readFileSync(file, 'utf8'))
    assert.equal(cfg.timeTravelRetentionMs, undefined, `${file}: top-level timeTravelRetentionMs`)
    const ms = cfg.persistence?.timeTravelRetentionMs
    assert.ok(Number.isInteger(ms) && ms > 0, `${file}: persistence.timeTravelRetentionMs`)
    assert.ok(ms <= 366 * 24 * 60 * 60 * 1000, `${file}: persistence.timeTravelRetentionMs <= 366d`)
  }
})

const signingConfigs = [
  'deploy/k8s/base/config/cell-controller.toml',
  'deploy/k8s/overlays/example/config/cell-controller.toml',
  'deploy/k8s/overlays/example/config/of-host.toml',
  'deploy/k8s/overlays/example/config/of-provider.toml',
]

// The example overlay once shipped a concrete trust anchor
// (prod-2026-10) whose private key is effectively published. Shipped
// configs must carry the REPLACE_ME sentinel instead, so the operator
// is forced to generate a fresh keypair before deploying.
test('shipped configs carry signing-key placeholders, not the withdrawn example key', () => {
  for (const file of signingConfigs) {
    const cfg = parse(readFileSync(file, 'utf8'))
    const keys = cfg.trusted_keys ?? cfg.desired?.trustedKeys ?? []
    assert.ok(Array.isArray(keys) && keys.length > 0, `${file}: trusted_keys present`)
    for (const k of keys) {
      assert.equal(k.keyId, 'REPLACE_ME_KEY_ID', `${file}: keyId placeholder`)
      assert.equal(k.publicKey, 'REPLACE_ME_PUBLIC_KEY', `${file}: publicKey placeholder`)
    }
  }
})
