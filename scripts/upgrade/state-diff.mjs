// Non-database state parity between an upgraded install and a fresh install
// of the same candidate release (#2283).
//
// The upgrade e2e already proves that data survives an upgrade. This module
// answers the other half of the contract: after the upgrade, does the install
// look like a fresh install of the candidate? It compares four surfaces:
//
//   env        the rendered env file's key set, classified by
//              scripts/upgrade/env-sources.json so a key an existing install
//              legitimately lacks (a consumer default, an opt-in feature that
//              is off, installer bookkeeping) is not reported as drift
//   tree       the config root: file and directory set, permission bits and
//              group, plus normalized content of rendered config files
//   compose    the effective compose model: service set, images, mounted
//              secrets and volumes, and every service env value a fresh
//              install sets non-empty (the #2282 shape: a generated key that
//              an upgrade never backfilled turns into a silently disabled
//              feature through a `${X:-}` fallback)
//   volumes    the ownership and mode of each named volume root
//
// Findings carry a severity: `fail` is drift the upgrade must not leave
// behind, `info` is reported for the log but is a legitimate difference
// (runtime artifacts, legacy leftovers, operator-tuned values). The pure
// comparators are unit-tested with known-bad inputs in
// scripts/test/upgrade-state-diff.test.mjs; the e2e only collects snapshots.

import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** @typedef {{ surface: string, path: string, kind: string, severity: 'fail' | 'info', detail?: string }} Finding */

const ENV_LINE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/

function unquote(raw) {
  const value = raw.trim()
  if (value.length >= 2) {
    const first = value[0]
    if ((first === '"' || first === "'") && value.at(-1) === first) return value.slice(1, -1)
  }
  return value
}

/** Active assignments of a dotenv file; the last assignment of a key wins. */
export function parseEnvAssignments(text) {
  const values = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    if (!line || /^\s*#/.test(line)) continue
    const match = ENV_LINE.exec(line)
    if (match) values.set(match[1], unquote(match[2]))
  }
  return values
}

const TRUTHY = new Set(['1', 'true', 'yes', 'on'])
const FALSY = new Set(['0', 'false', 'no', 'off'])
const flagForm = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
const isTruthy = (value) => TRUTHY.has(flagForm(value))
/** Boolean flag values are not secret, and the feature gate in diffEnvKeys
 *  needs them, so the snapshot keeps them; every other value becomes 'set'. */
const snapshotValue = (value) => {
  if (value === '') return ''
  const flag = flagForm(value)
  return TRUTHY.has(flag) || FALSY.has(flag) ? flag : 'set'
}

/** Compare env key sets. `sources` is the candidate's parsed
 *  env-sources.json, or null when the candidate predates it; without a
 *  classification every missing key is only reported. */
export function diffEnvKeys({ upgraded, fresh, sources }) {
  /** @type {Finding[]} */
  const findings = []
  const keys = sources?.keys ?? null
  for (const [key, freshValue] of [...fresh].sort(([a], [b]) => a.localeCompare(b))) {
    const has = upgraded.has(key)
    const entry = keys?.[key]
    if (!has) {
      if (!keys) {
        findings.push({
          surface: 'env',
          path: key,
          kind: 'missing',
          severity: 'info',
          detail: 'candidate has no env-sources.json; unclassified',
        })
        continue
      }
      if (entry?.source === 'default' || entry?.source === 'installer') {
        findings.push({
          surface: 'env',
          path: key,
          kind: 'absent-by-contract',
          severity: 'info',
          detail: `source ${entry.source}`,
        })
        continue
      }
      if (entry?.source === 'feature' && !isTruthy(upgraded.get(entry.enabledBy))) {
        findings.push({
          surface: 'env',
          path: key,
          kind: 'absent-by-contract',
          severity: 'info',
          detail: `feature ${entry.enabledBy} is off`,
        })
        continue
      }
      findings.push({
        surface: 'env',
        path: key,
        kind: 'missing',
        severity: 'fail',
        detail: entry ? `source ${entry.source}` : 'not classified in env-sources.json',
      })
      continue
    }
    const value = upgraded.get(key)
    if (value === '' && freshValue !== '') {
      // Generated keys keep an explicit empty assignment as an operator
      // opt-out; anything else blank where a fresh install has a value is
      // drift the upgrade introduced or never repaired.
      findings.push({
        surface: 'env',
        path: key,
        kind: 'empty',
        severity: entry?.source === 'generated' ? 'info' : 'fail',
        detail:
          entry?.source === 'generated'
            ? 'explicit empty assignment is an operator opt-out'
            : 'fresh install sets a value',
      })
    }
  }
  for (const key of [...upgraded.keys()].sort()) {
    if (!fresh.has(key)) {
      findings.push({ surface: 'env', path: key, kind: 'extra', severity: 'info' })
    }
  }
  return findings
}

/** Replace every occurrence of each `from` string with its `to` label,
 *  longest first, so install-specific paths and secret values do not make
 *  two otherwise identical renderings differ. Values shorter than
 *  `minLength` are skipped: short values (ports, booleans) would rewrite
 *  unrelated text. */
export function makeNormalizer(pairs, { minLength = 6 } = {}) {
  const ordered = pairs
    .filter(([from]) => typeof from === 'string' && from.length >= minLength)
    .sort(([a], [b]) => b.length - a.length)
  return (text) => {
    let result = String(text)
    for (const [from, to] of ordered) result = result.split(from).join(to)
    return result
  }
}

/** Normalizer pairs for two env files: each value is replaced by its key
 *  name, so `PLANE_ADMIN_TOKEN=abc` on one side and `=def` on the other both
 *  render as `${PLANE_ADMIN_TOKEN}`. */
export function envValuePairs(values) {
  return [...values].map(([key, value]) => [value, `\${${key}}`])
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

/** Host-side snapshot of a directory tree without following symlinks.
 *  `contentFor(relativePath)` decides whether a regular file's normalized
 *  content digest is recorded; secret values are never digested so the
 *  snapshot cannot carry them. Unreadable files record `digest: null`.
 * @param {string} root
 * @param {{ contentFor?: (relative: string) => boolean, normalize?: (text: string) => string, skip?: (relative: string) => boolean }} [options]
 */
export function snapshotTree(
  root,
  { contentFor = () => false, normalize = (text) => text, skip = () => false } = {}
) {
  /** @type {Record<string, { type: string, mode: string, gid: number, uid: number, digest?: string | null }>} */
  const entries = {}
  const visit = (relative) => {
    const path = relative ? join(root, relative) : root
    let info
    try {
      info = lstatSync(path)
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    const type = info.isSymbolicLink()
      ? 'symlink'
      : info.isDirectory()
        ? 'directory'
        : info.isFile()
          ? 'file'
          : 'other'
    const entry = {
      type,
      mode: (info.mode & 0o7777).toString(8).padStart(4, '0'),
      gid: info.gid,
      uid: info.uid,
    }
    if (type === 'file' && contentFor(relative)) {
      try {
        entry.digest = sha256(normalize(readFileSync(path, 'utf8')))
      } catch {
        entry.digest = null
      }
    }
    entries[relative || '.'] = entry
    if (type !== 'directory') return
    let names
    try {
      names = readdirSync(path)
    } catch {
      return
    }
    for (const name of names.sort()) {
      const child = relative ? `${relative}/${name}` : name
      if (!skip(child)) visit(child)
    }
  }
  visit('')
  return entries
}

/** Compare two tree snapshots. Owner uid is not compared: it records which
 *  process wrote the file (installer, harness or updater), while storage-init
 *  pins the group and permission bits every consumer relies on. */
export function diffTrees({ upgraded, fresh, surface = 'tree' }) {
  /** @type {Finding[]} */
  const findings = []
  for (const path of Object.keys(fresh).sort()) {
    const want = fresh[path]
    const have = upgraded[path]
    if (!have) {
      findings.push({ surface, path, kind: 'missing', severity: 'fail', detail: want.type })
      continue
    }
    if (have.type !== want.type) {
      findings.push({
        surface,
        path,
        kind: 'type',
        severity: 'fail',
        detail: `${have.type}, fresh install has ${want.type}`,
      })
      continue
    }
    if (have.mode !== want.mode) {
      findings.push({
        surface,
        path,
        kind: 'mode',
        severity: 'fail',
        detail: `${have.mode}, fresh install has ${want.mode}`,
      })
    }
    if (have.gid !== want.gid) {
      findings.push({
        surface,
        path,
        kind: 'group',
        severity: 'fail',
        detail: `gid ${have.gid}, fresh install has gid ${want.gid}`,
      })
    }
    if (typeof want.digest === 'string' && have.digest !== want.digest) {
      findings.push({
        surface,
        path,
        kind: 'content',
        severity: 'fail',
        detail: 'rendered content differs after normalizing paths and env values',
      })
    }
  }
  for (const path of Object.keys(upgraded).sort()) {
    if (!fresh[path]) {
      findings.push({ surface, path, kind: 'extra', severity: 'info', detail: upgraded[path].type })
    }
  }
  return findings
}

function environmentMap(environment) {
  if (!environment) return new Map()
  if (Array.isArray(environment)) {
    return new Map(
      environment.map((item) => {
        const equals = String(item).indexOf('=')
        return equals < 0 ? [String(item), ''] : [item.slice(0, equals), item.slice(equals + 1)]
      })
    )
  }
  return new Map(Object.entries(environment).map(([key, value]) => [key, value ?? '']))
}

const names = (list, pick) => new Set((list ?? []).map(pick).filter(Boolean))

/** Compare two `docker compose config --format json` models. */
export function diffComposeModels({ upgraded, fresh }) {
  /** @type {Finding[]} */
  const findings = []
  const upServices = upgraded?.services ?? {}
  const freshServices = fresh?.services ?? {}
  for (const service of Object.keys(freshServices).sort()) {
    const want = freshServices[service]
    const have = upServices[service]
    if (!have) {
      findings.push({
        surface: 'compose',
        path: service,
        kind: 'missing-service',
        severity: 'fail',
      })
      continue
    }
    if ((have.image ?? '') !== (want.image ?? '')) {
      findings.push({
        surface: 'compose',
        path: `${service}.image`,
        kind: 'image',
        severity: 'fail',
        detail: `${have.image}, fresh install runs ${want.image}`,
      })
    }
    const upEnv = environmentMap(have.environment)
    for (const [key, value] of [...environmentMap(want.environment)].sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      if (value === '' || value === null) continue
      const current = upEnv.get(key)
      if (current === undefined || current === '' || current === null) {
        findings.push({
          surface: 'compose',
          path: `${service}.environment.${key}`,
          kind: current === undefined ? 'missing-env' : 'empty-env',
          severity: 'fail',
          detail: 'set on a fresh install; the feature behind it would be silently off',
        })
      }
    }
    const upSecrets = names(have.secrets, (s) => (typeof s === 'string' ? s : s?.source))
    for (const secret of names(want.secrets, (s) => (typeof s === 'string' ? s : s?.source))) {
      if (!upSecrets.has(secret)) {
        findings.push({
          surface: 'compose',
          path: `${service}.secrets.${secret}`,
          kind: 'missing-secret',
          severity: 'fail',
        })
      }
    }
    const upMounts = names(have.volumes, (v) =>
      typeof v === 'string' ? v.split(':')[1] : v?.target
    )
    for (const target of names(want.volumes, (v) =>
      typeof v === 'string' ? v.split(':')[1] : v?.target
    )) {
      if (!upMounts.has(target)) {
        findings.push({
          surface: 'compose',
          path: `${service}.volumes.${target}`,
          kind: 'missing-mount',
          severity: 'fail',
        })
      }
    }
  }
  for (const service of Object.keys(upServices).sort()) {
    if (!freshServices[service]) {
      findings.push({ surface: 'compose', path: service, kind: 'extra-service', severity: 'info' })
    }
  }
  return findings
}

/** Compare volume-root ownership keyed by the compose volume name
 *  (`com.docker.compose.volume`), not the project-prefixed docker name. */
export function diffVolumeRoots({ upgraded, fresh }) {
  /** @type {Finding[]} */
  const findings = []
  for (const volume of Object.keys(fresh).sort()) {
    const want = fresh[volume]
    const have = upgraded[volume]
    if (!have) {
      findings.push({ surface: 'volumes', path: volume, kind: 'missing', severity: 'fail' })
      continue
    }
    for (const field of ['uid', 'gid', 'mode']) {
      if (have[field] !== want[field]) {
        findings.push({
          surface: 'volumes',
          path: `${volume}.${field}`,
          kind: 'ownership',
          severity: 'fail',
          detail: `${have[field]}, fresh install has ${want[field]}`,
        })
      }
    }
  }
  return findings
}

/** Ownership and mode of each directory directly under `root`, keyed by
 *  name: the e2e mounts every named volume at <root>/<compose volume name>. */
export function snapshotVolumeRoots(root) {
  /** @type {Record<string, { uid: number, gid: number, mode: string }>} */
  const roots = {}
  let entries
  try {
    entries = readdirSync(root)
  } catch (error) {
    if (error?.code === 'ENOENT') return roots
    throw error
  }
  for (const name of entries.sort()) {
    const info = lstatSync(join(root, name))
    roots[name] = {
      uid: info.uid,
      gid: info.gid,
      mode: (info.mode & 0o7777).toString(8).padStart(4, '0'),
    }
  }
  return roots
}

/** Snapshot one install laid out as <root>/config (the config root, with
 *  its .env) and <root>/volumes/<name>. Runs as root inside a throwaway
 *  container so updater-owned files are readable; env values never leave
 *  it: the env surface records only whether each key is set (boolean flags
 *  keep their value, so feature gates still apply), and rendered
 *  config digests are taken after replacing every env value with its key. */
export function collectInstallSnapshot(root) {
  const configRoot = join(root, 'config')
  const values = parseEnvAssignments(readFileSync(join(configRoot, '.env'), 'utf8'))
  const normalize = makeNormalizer(envValuePairs(values))
  return {
    env: Object.fromEntries([...values].map(([key, value]) => [key, snapshotValue(value)])),
    tree: snapshotTree(configRoot, {
      contentFor: (relative) => relative.startsWith('config/'),
      normalize,
    }),
    volumes: snapshotVolumeRoots(join(root, 'volumes')),
  }
}

/** Compare two install snapshots (see collectInstallSnapshot). */
export function diffInstallSnapshots({ upgraded, fresh, sources, upgradedModel, freshModel }) {
  const asMap = (env) => new Map(Object.entries(env ?? {}))
  return [
    ...diffEnvKeys({ upgraded: asMap(upgraded.env), fresh: asMap(fresh.env), sources }),
    ...diffTrees({ upgraded: upgraded.tree, fresh: fresh.tree }),
    ...diffVolumeRoots({ upgraded: upgraded.volumes, fresh: fresh.volumes }),
    ...(freshModel ? diffComposeModels({ upgraded: upgradedModel, fresh: freshModel }) : []),
  ]
}

/**
 * @param {Finding[]} findings
 * @param {{ severity?: 'fail' | 'info' }} [options]
 */
export function formatFindings(findings, { severity } = {}) {
  return findings
    .filter((finding) => !severity || finding.severity === severity)
    .map(
      (finding) =>
        `  [${finding.severity}] ${finding.surface} ${finding.path}: ${finding.kind}${
          finding.detail ? ` (${finding.detail})` : ''
        }`
    )
    .join('\n')
}

/** Throw when any finding is a failure; the message lists every failure and
 *  how many informational differences were seen. */
export function assertStateConverged(findings, label = 'upgraded install') {
  const failures = findings.filter((finding) => finding.severity === 'fail')
  if (failures.length === 0) return { ok: true, info: findings.length }
  throw new Error(
    `${label} differs from a fresh install of the candidate in ${failures.length} place(s):\n${formatFindings(
      failures
    )}`
  )
}

/** Container entry point: `node state-diff.mjs snapshot <upgraded> <fresh>`
 *  prints `{ upgraded, fresh }` snapshots as JSON on stdout. */
export function main(argv = process.argv.slice(2)) {
  const [command, upgradedRoot, freshRoot] = argv
  if (command !== 'snapshot' || !upgradedRoot || !freshRoot) {
    throw new Error('usage: state-diff.mjs snapshot <upgraded-root> <fresh-root>')
  }
  process.stdout.write(
    JSON.stringify({
      upgraded: collectInstallSnapshot(upgradedRoot),
      fresh: collectInstallSnapshot(freshRoot),
    })
  )
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`state-diff: ${error instanceof Error ? error.message : error}\n`)
    process.exit(1)
  }
}
