import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parse } from 'smol-toml'
import { parseAllDocuments } from 'yaml'

const script = new URL('../of-k8s-check.mjs', import.meta.url).pathname
const overlay = 'deploy/k8s/overlays/example'

function run(args) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: process.env,
  })
}

// The gate used to compare import.meta.url (realpath-resolved and
// percent-encoded) with the literal `file://${argv[1]}`: invoking through a
// symlink or a path carrying spaces mismatched, main() never ran, and the
// process exited 0 — a silent pass for a gate that never executed.
test('the entrypoint guard still runs the gate through symlinked and space-carrying paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-k8s-entry-'))
  try {
    const fileLink = join(dir, 'linked-check.mjs')
    symlinkSync(script, fileLink)
    const spaced = join(dir, 'dir with space')
    mkdirSync(spaced)
    symlinkSync(dirname(script), join(spaced, 'scripts'))

    for (const invoked of [fileLink, join(spaced, 'scripts', 'of-k8s-check.mjs')]) {
      const result = spawnSync(process.execPath, [invoked, '--help'], {
        encoding: 'utf8',
        env: process.env,
      })
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /Usage: node /)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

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

// Issue #889: trusting X-Forwarded-Proto from the whole pod CIDR let any
// pod that reached :8080 choose the tenant-visible scheme. The shipped
// websecure-only ingress fixes the scheme instead; trusted-proxy-header
// is reserved for overlays with exactly mirrored single-address ipBlocks.
test('shipped cells fix the forwarded scheme instead of trusting the pod CIDR', () => {
  for (const file of hostConfigs) {
    const cfg = parse(readFileSync(file, 'utf8'))
    assert.equal(cfg.ingress?.forwardedProto, 'fixed-https', `${file}: ingress.forwardedProto`)
    assert.equal(
      cfg.ingress?.forwardedProtoTrusted,
      undefined,
      `${file}: ingress.forwardedProtoTrusted must not trust dynamic pod ranges`
    )
  }
})
test('the shipped tenant ingress stays websecure-only for fixed-https', () => {
  const docs = parseAllDocuments(readFileSync('deploy/k8s/base/ingress.yaml', 'utf8')).map((d) =>
    d.toJS()
  )
  const ingress = docs.find((d) => d?.kind === 'Ingress' && d.metadata?.name === 'of-workers')
  assert.ok(ingress, 'of-workers Ingress')
  assert.equal(ingress.spec?.ingressClassName, 'traefik')
  assert.equal(
    ingress.metadata?.annotations?.['traefik.ingress.kubernetes.io/router.entrypoints'],
    'websecure'
  )
})
