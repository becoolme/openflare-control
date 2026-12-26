#!/usr/bin/env node
/**
 * The wire contract is owned by the OpenFlare runtime, not this repository.
 * `packages/control/test/fixtures/*` are vendored copies of
 * `fixtures/of-wire/*`, and `packages/control/src/compatFlags.ts` is generated
 * from the runtime workerd compatibility snapshot; this gate makes that
 * dependency explicit.
 *
 *   OPENFLARE_DIR=../openflare node scripts/check-openflare-contract.mjs
 *   OPENFLARE_DIR=../openflare node scripts/check-openflare-contract.mjs --write
 *   OPENFLARE_DIR=../openflare node scripts/check-openflare-contract.mjs --report
 *
 * CI runs two separate modes against two separate checkouts: the default
 * (blocking) mode against the revision pinned in OPENFLARE_CONTRACT_REV, so
 * the vendored fixtures must match the runtime this control plane ships
 * with; and `--report` against runtime `main`, which prints the main-vs-main
 * drift (fixtures, limits, capabilities, and source invariants) without failing
 * and without the pin assertion, so an upstream contract change is visible before
 * the pin moves instead of silently diverging. Compatibility flags are checked only
 * in pinned/write mode: report mode must not execute code from moving runtime
 * main inside this job.
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import {
  readEdgeSecurityHostOperators,
  readHyperdrivePinnedTcpEgress,
  readRuntimeCapabilities,
  readRuntimeLimits,
} from './lib/openflare-runtime-contract.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const upstream = process.env.OPENFLARE_DIR
if (!upstream) {
  console.error('OPENFLARE_DIR is required')
  process.exit(2)
}
const write = process.argv.includes('--write')
const report = process.argv.includes('--report')
if (write && report) {
  console.error('--write and --report are mutually exclusive')
  process.exit(2)
}

/** Files the control package actually validates against. Keep this list explicit:
 * adding a new fixture here is how a new cross-language contract becomes a
 * dependency of this repository. */
const FILES = [
  'desired-ack-partial.json',
  'desired-ack-tenant-failures.json',
  'cell-report.json',
  // CONTAINER_VOLUME_BACKUP: the plane-facing upload bodies and acks. The
  // runtime's volume-backup-runner-*.json are controller<->runner files the
  // plane never sees, so they are not vendored.
  'volume-backup-start-body.json',
  'volume-backup-complete-body.json',
  'volume-backup-ack-done.json',
  'volume-backup-ack-failed.json',
  // CONTAINER_VOLUME_RESTORE: the plane-facing terminal acks. As with the
  // backup runner files, the restore controller<->runner files stay in the
  // runtime repository because the plane never parses them.
  'volume-restore-ack-prepare-done.json',
  'volume-restore-ack-apply-done.json',
  'volume-restore-ack-failed.json',
  // CONTAINER_MIGRATION_PREPARE: the plane-facing terminal acks. The
  // controller<->runner request and result files stay in the runtime
  // repository because the plane never parses them.
  'migration-prepare-ack-done.json',
  'migration-prepare-ack-failed.json',
  // Durable Object pre-deploy snapshots: the op payloads and terminal DONE
  // results the plane mints and parses through the cell-operation channel.
  'do-pre-deploy-list-op-payload.json',
  'do-pre-deploy-restore-op-payload.json',
  'do-pre-deploy-ack-list-done.json',
  'do-pre-deploy-ack-restore-confirmation.json',
  'do-pre-deploy-ack-restore-done.json',
]

const localDir = join(root, 'packages/control/test/fixtures')
const upstreamDir = join(upstream, 'fixtures/of-wire')
const problems = []
const copied = []

let rev = ''
try {
  rev = execFileSync('git', ['-C', upstream, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim()
} catch {
  // Report mode can still compare a source archive. Pinned mode records the
  // missing revision below because it must not execute code it cannot pin.
}

// In check mode, prove the pinned checkout before executing runtime code. In
// particular, a misplaced or moving OPENFLARE_DIR must fail as a pin mismatch
// rather than first running its Python compatibility-flag generator.
const pinFile = join(root, 'OPENFLARE_CONTRACT_REV')
const pin = existsSync(pinFile) ? readFileSync(pinFile, 'utf8').trim() : ''
let pinnedCheckoutMismatch = false
if (!write && !report) {
  if (!rev) {
    problems.push('cannot resolve the upstream git HEAD required by the pinned contract gate')
  } else if (pin !== rev) {
    pinnedCheckoutMismatch = true
    problems.push(`upstream checkout ${rev} does not match OPENFLARE_CONTRACT_REV ${pin}`)
  }
}

for (const name of FILES) {
  const src = join(upstreamDir, name)
  const dst = join(localDir, name)
  if (!existsSync(src)) {
    problems.push(`missing upstream fixture: fixtures/of-wire/${name}`)
    continue
  }
  if (!existsSync(dst)) {
    problems.push(`missing local fixture: ${name}`)
    continue
  }
  // Compare the JSON value, not bytes: Prettier formats the vendored copies and
  // must not fight the runtime's file layout.
  const a = JSON.parse(readFileSync(src, 'utf8'))
  const b = JSON.parse(readFileSync(dst, 'utf8'))
  if (isDeepStrictEqual(a, b)) continue
  if (write) {
    copyFileSync(src, dst)
    copied.push(dst)
    console.log(`updated ${name}`)
  } else {
    problems.push(`differs from OpenFlare: ${name}`)
  }
}

// Cross-repository limits and capability names. The runtime owns both. Until
// it publishes generated fixtures, derive the same values from the Rust
// constants and `AckCapabilities` struct; when the fixtures exist, require
// them to agree with the source and vendor them like every other wire file.
const generated = [
  {
    name: 'limits.json',
    normalize: (value) =>
      [...value].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    read: () => {
      const dst = join(localDir, 'limits.json')
      if (!existsSync(dst)) throw new Error('local limits.json is missing')
      const requested = JSON.parse(readFileSync(dst, 'utf8')).map(({ name, unit }) => ({
        name,
        unit,
      }))
      return readRuntimeLimits(upstream, requested)
    },
  },
  {
    name: 'capabilities.json',
    normalize: (value) => [...value].sort(),
    read: () => readRuntimeCapabilities(upstream),
  },
]

/** Name the concrete limit or capability that differs, not just the file. */
function generatedDiff(name, actual, expected) {
  if (name === 'limits.json') {
    const actualByName = new Map(actual.map((entry) => [entry.name, entry]))
    const expectedByName = new Map(expected.map((entry) => [entry.name, entry]))
    const messages = []
    for (const [limit, want] of expectedByName) {
      const got = actualByName.get(limit)
      if (!got) {
        messages.push(`limits.json: ${limit} (${want.value} ${want.unit}) is missing`)
      } else if (got.value !== want.value || got.unit !== want.unit) {
        messages.push(
          `limits.json: ${limit} is ${want.value} ${want.unit} in the runtime but ${got.value} ${got.unit} here`
        )
      }
    }
    for (const limit of actualByName.keys()) {
      if (!expectedByName.has(limit)) messages.push(`limits.json: ${limit} is not a runtime limit`)
    }
    return messages
  }
  const actualSet = new Set(actual)
  const expectedSet = new Set(expected)
  return [
    ...[...expectedSet]
      .filter((capability) => !actualSet.has(capability))
      .map((capability) => `capabilities.json: ${capability} is missing`),
    ...[...actualSet]
      .filter((capability) => !expectedSet.has(capability))
      .map((capability) => `capabilities.json: ${capability} is not a runtime capability`),
  ]
}

try {
  readHyperdrivePinnedTcpEgress(upstream)
} catch (error) {
  problems.push(`runtime Hyperdrive pinned TCP egress contract: ${error.message}`)
}

try {
  readEdgeSecurityHostOperators(upstream)
} catch (error) {
  problems.push(`runtime edge host operator contract: ${error.message}`)
}

for (const file of generated) {
  const dst = join(localDir, file.name)
  const src = join(upstreamDir, file.name)
  let expected
  try {
    expected = file.normalize(file.read())
  } catch (error) {
    problems.push(`could not derive fixtures/of-wire/${file.name}: ${error.message}`)
    continue
  }
  if (existsSync(src)) {
    const upstreamValue = file.normalize(JSON.parse(readFileSync(src, 'utf8')))
    const diff = generatedDiff(file.name, upstreamValue, expected)
    if (diff.length > 0) {
      problems.push(
        ...diff.map(
          (message) => `fixtures/of-wire/${message} (runtime fixture disagrees with the source)`
        )
      )
      continue
    }
    expected = upstreamValue
  }
  if (!existsSync(dst)) {
    problems.push(`missing local fixture: ${file.name}`)
    continue
  }
  const localValue = file.normalize(JSON.parse(readFileSync(dst, 'utf8')))
  const diff = generatedDiff(file.name, localValue, expected)
  if (diff.length === 0) continue
  if (write) {
    writeFileSync(dst, `${JSON.stringify(expected, null, 2)}\n`)
    copied.push(dst)
    console.log(`updated ${file.name}`)
  } else {
    problems.push(...diff.map((message) => `differs from OpenFlare: ${message}`))
  }
}

// The runtime also owns the workerd compatibility-flag snapshot. Keep the
// TypeScript validation copy generated from the exact pinned runtime: a
// runtime pin can move the workerd fork even when no wire fixture changes.
const compatGenerator = resolve(upstream, 'of-config/compat/gen_compat_flags.py')
const compatOut = join(root, 'packages/control/src/compatFlags.ts')
const canRunCompatGenerator = write || (rev !== '' && !pinnedCheckoutMismatch)
if (!report && canRunCompatGenerator) {
  if (!existsSync(compatGenerator)) {
    problems.push(
      'missing runtime compatibility flag generator: of-config/compat/gen_compat_flags.py'
    )
  } else {
    const before = existsSync(compatOut) ? readFileSync(compatOut, 'utf8') : null
    const args = [compatGenerator]
    if (!write) args.push('--check')
    args.push('--ts-only', '--ts-out', compatOut)
    const result = spawnSync('python3', args, { cwd: upstream, encoding: 'utf8' })
    if (result.error) {
      problems.push(`could not run runtime compatibility flag generator: ${result.error.message}`)
    } else if (result.status !== 0) {
      const detail = [result.stderr, result.stdout].filter(Boolean).join('\n').trim()
      problems.push(
        `runtime compatibility flag contract drift: ${detail || `generator exited ${result.status}`}`
      )
    } else if (write) {
      if (!existsSync(compatOut)) {
        problems.push('runtime compatibility flag generator did not write compatFlags.ts')
      } else {
        const after = readFileSync(compatOut, 'utf8')
        if (after !== before) {
          copied.push(compatOut)
          console.log('updated compatFlags.ts')
        }
      }
    }
  }
}

// The upstream file layout is the runtime's business, but CI runs
// `pnpm format:check` over this repository, so re-apply Prettier to whatever
// we copied. The comparison above stays JSON-value based, so formatting never
// counts as drift.
if (write && copied.length) {
  try {
    const require = createRequire(import.meta.url)
    const prettier = require.resolve('prettier/bin/prettier.cjs')
    execFileSync(process.execPath, [prettier, '--write', ...copied], { stdio: 'inherit' })
  } catch (error) {
    problems.push(`could not format the updated fixtures with Prettier: ${error.message}`)
  }
}

if (write && rev) {
  writeFileSync(pinFile, `${rev}\n`)
  console.log(`pinned OpenFlare contract at ${rev}`)
}

if (problems.length) {
  if (report) {
    console.log(
      `runtime-main contract report: ${problems.length} difference(s) between this ` +
        `repository and OpenFlare main ${rev.slice(0, 12) || 'unknown'} ` +
        `(pin assertion skipped; pinned compatibility is gated separately)`
    )
    for (const problem of problems) console.log(`- ${problem}`)
    process.exit(0)
  }
  console.error(problems.join('\n'))
  console.error(
    'run with --write against the intended OpenFlare revision to update the contract artifacts and the pin'
  )
  process.exit(1)
}
if (report) {
  console.log(
    `runtime-main contract report: no checked differences from OpenFlare main ` +
      `${rev.slice(0, 12) || 'unknown'} (compatibility flags are checked in pinned mode)`
  )
}
const checkedArtifacts = report
  ? 'wire contract files'
  : 'wire contract files and the compatibility flag contract'
console.log(
  `OK: ${FILES.length + generated.length} ${checkedArtifacts} ` +
    `match OpenFlare ${rev.slice(0, 12) || 'unknown'}`
)
