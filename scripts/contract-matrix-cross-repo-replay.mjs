#!/usr/bin/env node
/**
 * Mechanism D: versioned bidirectional wire replay plus byte-edge corpus.
 *
 * Producers and consumers are exact archived source revisions extracted into
 * /tmp; the only injected runtime file is an integration-test adapter that
 * points the archived verifier at an external fixture. Control consumers are
 * imported from the archived TypeScript sources and still use production's
 * two-stage JSON.parse + Zod validation path.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { requireRuntimeRoot } from './contract-runtime-root.mjs'
import { extractGitArchive } from './lib/git-archive.mjs'
import {
  STORAGE_LIST_CELL_TEST,
  STORAGE_LIST_CELL_TEST_NAME,
  STORAGE_LIST_FIXTURE,
  storageListCellReplaySource,
  validateStorageListFixture,
} from './lib/storage-list-options-replay.mjs'
import {
  addedKeys,
  expectedControlRejections,
  sameIssues,
  withoutAddedKeys,
} from './lib/wire-replay-legacy-rejections.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const runtimeHarness = requireRuntimeRoot(process.cwd())
const ephemeralScratch = !process.env.OPENFLARE_WIRE_REPLAY_SCRATCH
const scratch = path.resolve(
  process.env.OPENFLARE_WIRE_REPLAY_SCRATCH ??
    mkdtempSync(path.join(os.tmpdir(), 'openflare-wire-replay-'))
)
const cargoTarget = path.join(scratch, 'cargo-target')
const fixtureNames = [
  'desired-ack-partial.json',
  'desired-ack-tenant-failures.json',
  'cell-report.json',
]
const failures = []
const results = []
const absent = []
const fullStdoutByResult = new WeakMap()

const CONTROL_REVISIONS = {
  pinned: 'c0fe8a70c14cccb433e020536155c05e3e44a970',
  main: git(root, ['rev-parse', 'origin/main']).trim(),
  release: git(root, ['rev-parse', 'v0.10.2^{commit}']).trim(),
}
const RUNTIME_REVISIONS = {
  pinned: readFileSync(path.join(root, 'OPENFLARE_CONTRACT_REV'), 'utf8').trim(),
  main: git(runtimeHarness, ['rev-parse', 'origin/main']).trim(),
  release: git(root, ['show', 'v0.10.2:OPENFLARE_CONTRACT_REV']).trim(),
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}
function sha(text) {
  return createHash('sha256').update(text).digest('hex')
}
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(',')}}`
}
function runCapture(label, cwd, command, args, env = {}, timeout = 180_000, options = {}) {
  const started = new Date().toISOString()
  const child = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })
  const stdout = String(child.stdout ?? '')
  const result = {
    label,
    status: child.status,
    ok: child.status === 0,
    started,
    stdoutTail: stdout.slice(-2000),
    stderrTail: String(child.stderr ?? '').slice(-2000),
  }
  if (options.captureStdout) fullStdoutByResult.set(result, stdout)
  results.push(result)
  return result
}
function capturedStdout(result) {
  return fullStdoutByResult.get(result) ?? result.stdoutTail
}
function requireOk(result) {
  if (!result.ok) failures.push(`${result.label} failed: ${result.stderrTail || result.stdoutTail}`)
}
async function extract(repo, revision, destination) {
  rmSync(destination, { recursive: true, force: true })
  await extractGitArchive(repo, revision, destination)
}
function fixtureDir(runtimeDir) {
  for (const name of ['of-wire', 'vrt-wire']) {
    const dir = path.join(runtimeDir, 'fixtures', name)
    if (existsSync(dir)) return dir
  }
  return null
}
function loadJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

rmSync(path.join(scratch, 'control'), { recursive: true, force: true })
rmSync(path.join(scratch, 'runtime'), { recursive: true, force: true })
mkdirSync(path.join(scratch, 'control/node_modules'), { recursive: true })
mkdirSync(path.join(scratch, 'runtime'), { recursive: true })
mkdirSync(cargoTarget, { recursive: true })

// The archived control probes are TypeScript source. They need only zod; use
// the worktree-installed exact dependency as harness infrastructure while the
// schema code itself comes from each archived revision.
symlinkSync(
  realpathSync(path.join(root, 'apps/plane/node_modules/zod')),
  path.join(scratch, 'control/node_modules/zod'),
  'dir'
)

for (const [name, revision] of Object.entries(CONTROL_REVISIONS)) {
  await extract(root, revision, path.join(scratch, 'control', name))
}
for (const [name, revision] of Object.entries(RUNTIME_REVISIONS)) {
  const destination = path.join(scratch, 'runtime', name)
  await extract(runtimeHarness, revision, destination)
  mkdirSync(path.join(destination, 'snapshot-protocol/tests'), { recursive: true })
  writeFileSync(
    path.join(destination, 'snapshot-protocol/tests/external_replay.rs'),
    `use chrono::{DateTime, Utc};
use serde_json::Value;
use snapshot_protocol::compute_desired::ComputeDesired;
use snapshot_protocol::{verify, ExpectedScope, TrustedKey};

#[test]
fn external_ts_compute_desired_verifies_and_validates() {
    let path = std::env::var("OPENFLARE_TS_COMPUTE_DESIRED").expect("fixture path");
    let raw = std::fs::read_to_string(path).expect("external fixture readable");
    let fixture: Value = serde_json::from_str(&raw).expect("fixture parses");
    let envelope = fixture["envelope"].as_str().expect("envelope string");
    let verify_at: DateTime<Utc> = DateTime::parse_from_rfc3339(
        fixture["verifyAt"].as_str().expect("verifyAt string"),
    )
    .expect("verifyAt is rfc3339")
    .with_timezone(&Utc);
    let key = TrustedKey {
        key_id: fixture["keyId"].as_str().unwrap().to_owned(),
        public_key: fixture["publicKey"].as_str().unwrap().to_owned(),
    };
    let verified = verify::<ComputeDesired>(
        envelope.as_bytes(),
        &ExpectedScope { kind: "compute.desired", scope: "cell:cell-001" },
        &[key],
        verify_at,
    )
    .expect("external TS-produced envelope verifies");
    verified.payload.validate().expect("payload validates");
}
`
  )
}

// Canonical fixture drift checks for the pinned pair (the original pilot).
const pinnedRuntimeDir = path.join(scratch, 'runtime/pinned')
const pinnedFixtureDir = fixtureDir(pinnedRuntimeDir)
const comparisons = []
if (!pinnedFixtureDir) failures.push('pinned runtime fixture directory missing')
for (const name of fixtureNames) {
  const controlFile = path.join(root, 'packages/control/test/fixtures', name)
  const runtimeFile = pinnedFixtureDir ? path.join(pinnedFixtureDir, name) : ''
  if (!existsSync(controlFile) || !existsSync(runtimeFile)) {
    absent.push({ kind: 'fixture-pair', fixture: name, controlFile, runtimeFile })
    failures.push(`missing cross-repo fixture pair for ${name}`)
    continue
  }
  const controlCanonical = canonical(loadJson(controlFile))
  const runtimeCanonical = canonical(loadJson(runtimeFile))
  comparisons.push({
    fixture: name,
    controlCanonicalSha256: sha(controlCanonical),
    runtimeCanonicalSha256: sha(runtimeCanonical),
    canonicalBytesEqual: controlCanonical === runtimeCanonical,
  })
  if (controlCanonical !== runtimeCanonical) {
    failures.push(`canonical wire fixture bytes differ: ${name}`)
  }
}

// Runtime producer bytes -> pinned/main/release Control strict consumers.
// v0.10.2 and the fixed pinned control generation are immutable, so their strict
// schemas cannot retroactively accept the later additive fields below. Keep the
// exact rejection inventory explicit: any additional or missing incompatibility
// fails the replay. Only keys that runtime main added after the pin
// are derived instead of listed: both immutable generations reject them by
// construction, while the current control main still has to accept them.
const producerFixtures = { ack: 'desired-ack-partial.json', 'cell-report': 'cell-report.json' }
const producerFixture = (producer, schema) => {
  const dir = fixtureDir(path.join(scratch, 'runtime', producer))
  const file = dir ? path.join(dir, producerFixtures[schema]) : ''
  return existsSync(file) ? loadJson(file) : null
}
const unpinnedKeys = Object.fromEntries(
  Object.keys(producerFixtures).map((schema) => [
    schema,
    addedKeys(producerFixture('main', schema), producerFixture('pinned', schema)),
  ])
)
const controlVersioned = []
for (const producer of Object.keys(RUNTIME_REVISIONS)) {
  const producerDir = fixtureDir(path.join(scratch, 'runtime', producer))
  for (const consumer of Object.keys(CONTROL_REVISIONS)) {
    for (const schema of Object.keys(producerFixtures)) {
      const fixtureName = producerFixtures[schema]
      const fixture = producerDir ? path.join(producerDir, fixtureName) : ''
      if (!existsSync(fixture)) {
        absent.push({ kind: 'runtime-producer-fixture', producer, schema, fixture })
        failures.push(`missing ${producer} runtime fixture for ${schema}`)
        continue
      }
      const probe = runCapture(
        `control ${consumer} consumes runtime ${producer} ${schema}`,
        root,
        path.join(root, 'apps/plane/node_modules/.bin/tsx'),
        [
          'scripts/contract-wire-control-consumer-probe.mjs',
          '--repo',
          path.join(scratch, 'control', consumer),
          '--schema',
          schema,
          '--fixture',
          fixture,
        ],
        {},
        180_000,
        { captureStdout: true }
      )
      const expectedIssues =
        expectedControlRejections.get(`${producer}/${consumer}/${schema}`) ?? null
      const expectedOk = expectedIssues === null
      let parsedOutput
      try {
        parsedOutput = JSON.parse(capturedStdout(probe))
      } catch {
        parsedOutput = null
      }
      const reportedIssues = parsedOutput?.schemaParse?.issues
      const comparedIssues =
        producer === 'main'
          ? withoutAddedKeys(reportedIssues, unpinnedKeys[schema])
          : reportedIssues
      const entry = {
        producer,
        consumer,
        schema,
        expectedOk,
        actualOk: probe.ok,
        expectedIssues,
        output: parsedOutput,
      }
      controlVersioned.push(entry)
      if (probe.ok !== expectedOk) {
        failures.push(
          `control ${consumer}/${schema} consuming ${producer}: expected ok=${expectedOk}, got ${probe.ok}`
        )
      }
      if (!expectedOk && !probe.ok && !sameIssues(comparedIssues, expectedIssues)) {
        failures.push(
          `control ${consumer}/${schema} consuming ${producer}: rejection issues differ from the reviewed legacy inventory`
        )
      }
    }
  }
}

// Control/TS-produced signed compute.desired -> pinned/main/release runtime consumers.
const runtimeVersioned = []
const cargoArgs = ['test', '--locked', '-p', 'snapshot-protocol', '--test', 'external_replay']
if (process.env.OPENFLARE_CARGO_OFFLINE === '1') cargoArgs.push('--offline')
for (const producer of Object.keys(RUNTIME_REVISIONS)) {
  const fixture = path.join(
    scratch,
    'runtime',
    producer,
    'snapshot-protocol/fixtures/ts_compute_desired.json'
  )
  if (!existsSync(fixture)) {
    absent.push({ kind: 'ts-compute-desired-fixture', producer, fixture })
    failures.push(`missing TS compute.desired fixture for runtime producer generation ${producer}`)
    continue
  }
  for (const consumer of Object.keys(RUNTIME_REVISIONS)) {
    const probe = runCapture(
      `runtime ${consumer} consumes TS desired ${producer}`,
      path.join(scratch, 'runtime', consumer),
      'cargo',
      cargoArgs,
      {
        OPENFLARE_TS_COMPUTE_DESIRED: fixture,
        CARGO_NET_OFFLINE:
          process.env.OPENFLARE_CARGO_OFFLINE === '1' ? 'true' : process.env.CARGO_NET_OFFLINE,
        CARGO_TARGET_DIR: cargoTarget,
      },
      600_000
    )
    runtimeVersioned.push({ producer, consumer, expectedOk: true, actualOk: probe.ok })
    if (!probe.ok) failures.push(`runtime ${consumer} rejected TS desired fixture from ${producer}`)
  }
}

// Byte corpus: the control and runtime copies must remain byte-identical; both
// implementations are then tested against the same independent expectations.
const controlCorpus = path.join(root, 'contract/wire-byte-corpus.v1.json')
const runtimeCorpus = path.join(
  runtimeHarness,
  'snapshot-protocol/fixtures/strict-byte-corpus.json'
)
const corpus = {
  controlExists: existsSync(controlCorpus),
  runtimeExists: existsSync(runtimeCorpus),
}
if (!corpus.controlExists || !corpus.runtimeExists) {
  failures.push('wire byte corpus missing in control or runtime worktree')
} else {
  corpus.controlSha256 = sha(readFileSync(controlCorpus, 'utf8'))
  corpus.runtimeSha256 = sha(readFileSync(runtimeCorpus, 'utf8'))
  corpus.identical = corpus.controlSha256 === corpus.runtimeSha256
  if (!corpus.identical) failures.push('wire byte corpus copies differ between control and runtime')
  requireOk(
    runCapture('typescript wire byte corpus', root, 'pnpm', [
      '--filter',
      'openflare-control',
      'exec',
      'vitest',
      'run',
      'test/wireByteCorpus.test.ts',
    ])
  )
  requireOk(
    runCapture(
      'rust strict wire byte corpus',
      runtimeHarness,
      'cargo',
      [
        'test',
        '-p',
        'snapshot-protocol',
        'strict_byte_corpus_matches_declared_expectations',
        ...(process.env.OPENFLARE_CARGO_OFFLINE === '1' ? ['--offline'] : []),
      ],
      {
        CARGO_NET_OFFLINE:
          process.env.OPENFLARE_CARGO_OFFLINE === '1' ? 'true' : process.env.CARGO_NET_OFFLINE,
      },
      300_000
    )
  )
}

// Existing real producer/consumer fixture suites remain part of the gate.
requireOk(
  runCapture(
    'rust runtime producer wire fixtures',
    runtimeHarness,
    'cargo',
    [
      'test',
      '--locked',
      '-p',
      'cell-controller',
      '--test',
      'wire_fixtures',
      ...(process.env.OPENFLARE_CARGO_OFFLINE === '1' ? ['--offline'] : []),
    ],
    {
      CARGO_NET_OFFLINE:
        process.env.OPENFLARE_CARGO_OFFLINE === '1' ? 'true' : process.env.CARGO_NET_OFFLINE,
    },
    600_000
  )
)
requireOk(
  runCapture('typescript consumer wire fixture replay', root, 'pnpm', [
    '--filter',
    'openflare-control',
    'exec',
    'vitest',
    'run',
    'test/wireFixtures.test.ts',
  ])
)

// Shared KV_LIST / R2_LIST management corpus: the production plane validators
// and the pinned Cell executors replay the same request examples, so neither
// side can accept or reject a request independently of the other.
const storageListOptions = {
  fixture: STORAGE_LIST_FIXTURE,
  fixtureSha256: null,
  cases: { kv: 0, r2: 0 },
  management: { ok: false },
  cell: { ok: false, revision: RUNTIME_REVISIONS.pinned },
}
const storageListFixtureFile = path.join(root, STORAGE_LIST_FIXTURE)
if (!existsSync(storageListFixtureFile)) {
  failures.push(`missing shared storage list fixture: ${STORAGE_LIST_FIXTURE}`)
} else {
  const rawFixture = readFileSync(storageListFixtureFile, 'utf8')
  storageListOptions.fixtureSha256 = sha(rawFixture)
  let storageFixture = null
  try {
    storageFixture = JSON.parse(rawFixture)
  } catch (error) {
    failures.push(`shared storage list fixture is not valid JSON: ${error.message}`)
  }
  if (storageFixture) {
    const problems = validateStorageListFixture(storageFixture)
    for (const problem of problems) failures.push(`storage list fixture: ${problem}`)
    storageListOptions.cases.kv = Array.isArray(storageFixture.kv) ? storageFixture.kv.length : 0
    storageListOptions.cases.r2 = Array.isArray(storageFixture.r2) ? storageFixture.r2.length : 0
    if (!problems.length) {
      const buildResult = runCapture(
        'build plane dependencies for storage list options',
        root,
        'pnpm',
        // The plane route test imports both workspace packages through their
        // built entries, the same pair the CI plane job builds.
        ['--filter', 'openflare-control', '--filter', 'openflare-app-build', 'build'],
        {},
        180_000
      )
      requireOk(buildResult)
      const managementResult = runCapture(
        'typescript storage list options contract',
        root,
        'pnpm',
        [
          '--filter',
          'openflare-plane',
          'exec',
          'vitest',
          'run',
          'src/admin/services/listLimits.test.ts',
        ],
        {},
        180_000
      )
      requireOk(managementResult)
      storageListOptions.management = { ok: managementResult.ok }

      const pinnedRuntime = path.join(scratch, 'runtime/pinned')
      const storageTestFile = path.join(
        pinnedRuntime,
        'cell-controller/tests',
        STORAGE_LIST_CELL_TEST
      )
      if (existsSync(storageTestFile)) {
        failures.push(
          `pinned runtime storage list test path already exists: ${STORAGE_LIST_CELL_TEST}`
        )
      } else {
        let cellResult
        try {
          mkdirSync(path.dirname(storageTestFile), { recursive: true })
          writeFileSync(storageTestFile, storageListCellReplaySource())
          cellResult = runCapture(
            'rust storage list options cell executors',
            pinnedRuntime,
            'cargo',
            [
              'test',
              '--locked',
              '-p',
              'cell-controller',
              '--test',
              STORAGE_LIST_CELL_TEST_NAME,
              ...(process.env.OPENFLARE_CARGO_OFFLINE === '1' ? ['--offline'] : []),
            ],
            {
              OPENFLARE_STORAGE_LIST_FIXTURE: storageListFixtureFile,
              CARGO_NET_OFFLINE:
                process.env.OPENFLARE_CARGO_OFFLINE === '1'
                  ? 'true'
                  : process.env.CARGO_NET_OFFLINE,
              ...(process.env.CARGO_TARGET_DIR
                ? {}
                : { CARGO_TARGET_DIR: path.join(runtimeHarness, 'target') }),
            },
            600_000
          )
        } finally {
          rmSync(storageTestFile, { force: true })
        }
        requireOk(cellResult)
        storageListOptions.cell = {
          ok: cellResult.ok,
          revision: RUNTIME_REVISIONS.pinned,
        }
      }
    }
  }
}

// Negative controls: each harness must reject deliberately invalid input.
const negativeControls = []
const badAck = path.join(scratch, 'bad-ack.json')
cpSync(path.join(root, 'packages/control/test/fixtures/desired-ack-partial.json'), badAck)
const badAckObject = loadJson(badAck)
badAckObject.unexpectedVersionedReplayMutation = true
writeFileSync(badAck, `${JSON.stringify(badAckObject, null, 2)}\n`)
const badAckProbe = runCapture(
  'negative control: unknown ACK field rejected',
  root,
  path.join(root, 'apps/plane/node_modules/.bin/tsx'),
  [
    'scripts/contract-wire-control-consumer-probe.mjs',
    '--repo',
    path.join(scratch, 'control/pinned'),
    '--schema',
    'ack',
    '--fixture',
    badAck,
  ]
)
negativeControls.push({ id: 'unknown-ack-field', detected: !badAckProbe.ok })
if (badAckProbe.ok) failures.push('negative control failed: malformed ACK mutation was accepted')

const goodDesired = path.join(
  scratch,
  'runtime/pinned/snapshot-protocol/fixtures/ts_compute_desired.json'
)
if (existsSync(goodDesired)) {
  const mutated = loadJson(goodDesired)
  const envelope = JSON.parse(mutated.envelope)
  envelope.revision += 1
  mutated.envelope = JSON.stringify(envelope)
  const badDesired = path.join(scratch, 'bad-desired.json')
  writeFileSync(badDesired, `${JSON.stringify(mutated, null, 2)}\n`)
  const badDesiredProbe = runCapture(
    'negative control: mutated signed desired rejected',
    path.join(scratch, 'runtime/pinned'),
    'cargo',
    cargoArgs,
    {
      OPENFLARE_TS_COMPUTE_DESIRED: badDesired,
      CARGO_NET_OFFLINE:
        process.env.OPENFLARE_CARGO_OFFLINE === '1' ? 'true' : process.env.CARGO_NET_OFFLINE,
      CARGO_TARGET_DIR: cargoTarget,
    },
    300_000
  )
  negativeControls.push({ id: 'mutated-signed-desired', detected: !badDesiredProbe.ok })
  if (badDesiredProbe.ok) failures.push('negative control failed: mutated signed desired verified')
}

const report = {
  schemaVersion: 3,
  generatedAt: new Date().toISOString(),
  mechanism: 'D-versioned-cross-repo-fixture-and-byte-corpus',
  revisions: {
    control: CONTROL_REVISIONS,
    runtime: RUNTIME_REVISIONS,
    runtimeReleaseDerivedFrom: 'control v0.10.2:OPENFLARE_CONTRACT_REV',
  },
  scratch,
  scratchPolicy: ephemeralScratch
    ? 'fresh per-run temporary directory; removed after a successful replay, preserved on failure for debugging'
    : 'caller-managed OPENFLARE_WIRE_REPLAY_SCRATCH',
  cargoTarget,
  comparisons,
  unpinnedKeys: Object.fromEntries(
    Object.entries(unpinnedKeys).map(([schema, added]) => [schema, Object.fromEntries(added)])
  ),
  controlVersioned,
  runtimeVersioned,
  corpus,
  storageListOptions,
  negativeControls,
  absent,
  results,
  failures,
  ok: failures.length === 0,
}
function redactLocalPaths(value) {
  if (typeof value === 'string') {
    return value
      .replaceAll(scratch, '<wire-replay-scratch>')
      .replaceAll(cargoTarget, '<wire-replay-cargo-target>')
      .replaceAll(runtimeHarness, '<runtime-worktree>')
      .replaceAll(root, '<control-worktree>')
  }
  if (Array.isArray(value)) return value.map(redactLocalPaths)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactLocalPaths(item)])
    )
  }
  return value
}
const redactedReport = redactLocalPaths(report)
redactedReport.scratch = ephemeralScratch ? '<ephemeral-wire-replay-scratch>' : scratch
redactedReport.cargoTarget = '<wire-replay-cargo-target>'
mkdirSync(path.join(root, 'contract/reports'), { recursive: true })
writeFileSync(
  path.join(root, 'contract/reports/cross-repo-fixture-replay.json'),
  `${JSON.stringify(redactedReport, null, 2)}\n`
)
console.log(
  JSON.stringify(
    {
      ok: report.ok,
      fixtureComparisons: comparisons.length,
      controlVersioned: controlVersioned.length,
      runtimeVersioned: runtimeVersioned.length,
      storageListCases: storageListOptions.cases.kv + storageListOptions.cases.r2,
      storageListManagementOk: storageListOptions.management.ok,
      storageListCellOk: storageListOptions.cell.ok,
      negativeControls: negativeControls.length,
      absent: absent.length,
      failures,
    },
    null,
    2
  )
)
if (report.ok && ephemeralScratch) rmSync(scratch, { recursive: true, force: true })
if (!report.ok) process.exit(1)
