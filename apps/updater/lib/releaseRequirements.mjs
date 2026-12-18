import { randomBytes } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { readEnvValues, readEnvValue } from './envFile.mjs'

export const RELEASE_REQUIREMENTS_PATH = 'apps/updater/release-requirements.json'
export const DEFAULT_RECONCILE_SCRIPT = 'scripts/all-in-one-reconcile.mjs'

const keyRe = /^[A-Z][A-Z0-9_]*$/
const profileRe = /^[a-z0-9][a-z0-9_.-]*$/
const pathPlaceholderRe = /\$\{([A-Z][A-Z0-9_]*)\}/g

function fail(source, message) {
  throw new Error(`${source}: ${message}`)
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(value, allowed, source, what) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
  if (unknown.length) fail(source, `${what} has unknown field(s): ${unknown.join(', ')}`)
}

function parseProfiles(value, source, what) {
  if (value === undefined) return []
  if (!Array.isArray(value)) fail(source, `${what}.profiles must be an array`)
  const profiles = []
  for (const profile of value) {
    if (typeof profile !== 'string' || !profileRe.test(profile)) {
      fail(source, `${what}.profiles contains an invalid compose profile name`)
    }
    if (!profiles.includes(profile)) profiles.push(profile)
  }
  return profiles
}

function parseAliases(value, primaryKey, source, what) {
  if (value === undefined) return []
  if (!Array.isArray(value)) fail(source, `${what}.aliases must be an array`)
  const aliases = []
  for (const alias of value) {
    if (typeof alias !== 'string' || !keyRe.test(alias)) {
      fail(source, `${what}.aliases must contain upper-case environment keys`)
    }
    if (alias === primaryKey) {
      fail(source, `${what}.aliases must not repeat the primary key ${primaryKey}`)
    }
    if (aliases.includes(alias)) fail(source, `${what}.aliases contains duplicate ${alias}`)
    aliases.push(alias)
  }
  return aliases
}

function parseWhen(value, primaryKey, source, what) {
  if (value === undefined) return null
  if (!plainObject(value)) fail(source, `${what}.when must be an object`)
  exactKeys(value, ['key', 'in'], source, `${what}.when`)
  if (typeof value.key !== 'string' || !keyRe.test(value.key)) {
    fail(source, `${what}.when.key must be an upper-case environment key`)
  }
  if (value.key === primaryKey) {
    fail(source, `${what}.when.key must not be the required key itself`)
  }
  if (!Array.isArray(value.in) || value.in.length === 0) {
    fail(source, `${what}.when.in must be a non-empty array`)
  }
  const accepted = []
  for (const item of value.in) {
    if (typeof item !== 'string' || item.length === 0) {
      fail(source, `${what}.when.in must contain non-empty strings`)
    }
    if (accepted.includes(item)) {
      fail(source, `${what}.when.in contains duplicate value ${item}`)
    }
    accepted.push(item)
  }
  return { key: value.key, in: accepted }
}

function validateManifestPath(value, source, what) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    fail(source, `${what}.path must be a non-empty path string`)
  }
  const withoutPlaceholders = value.replace(pathPlaceholderRe, 'placeholder')
  if (withoutPlaceholders.includes('$')) {
    fail(source, `${what}.path may use only deterministic ${'$'}{KEY} placeholders`)
  }
  const segments = value.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    fail(source, `${what}.path must not contain empty, dot, or dot-dot segments`)
  }
}

function validateScriptPath(value, source) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.startsWith('/') ||
    value.includes('\0') ||
    value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    fail(source, 'reconcile.script must be a safe relative path inside the release checkout')
  }
}

/** Parse and validate the target release's required-configuration manifest.
 *  The schema is intentionally small and strict: unknown fields are errors so
 *  an updater never silently ignores a requirement written by a newer release.
 *  Schema v1 optional requiredEnv extensions, additive only:
 *    aliases — legacy env keys accepted in place of the primary key, mirroring
 *      the reconcile hook's aliased-env contract (disagreeing values conflict).
 *    when — { key, in } makes the requirement conditional on another required
 *      key's active value, e.g. trusted proxy CIDRs only for proxied/mixed
 *      edge modes. The condition key must itself be required, or an absent
 *      condition could silently disable the check.
 *  Schema v1 optional top-level extension, additive only:
 *    generatedSecrets — env keys the updater may fill with a fresh random hex
 *      value of the declared length when no active value exists. Generation is
 *      add-only: an active assignment, including an explicit empty one, is
 *      never overwritten. */
export function parseReleaseRequirements(text, source = RELEASE_REQUIREMENTS_PATH) {
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    fail(source, `invalid JSON (${error instanceof Error ? error.message : String(error)})`)
  }
  if (!plainObject(raw)) fail(source, 'manifest must be a JSON object')
  exactKeys(
    raw,
    ['schemaVersion', 'requiredEnv', 'generatedSecrets', 'requiredFiles', 'reconcile'],
    source,
    'manifest'
  )
  if (raw.schemaVersion !== 1) fail(source, 'schemaVersion must be 1')

  const requiredEnv = []
  if (raw.requiredEnv !== undefined && !Array.isArray(raw.requiredEnv)) {
    fail(source, 'requiredEnv must be an array')
  }
  const seenEnv = new Set()
  const seenAliases = new Set()
  for (const [index, entry] of (raw.requiredEnv ?? []).entries()) {
    const what = `requiredEnv[${index}]`
    if (!plainObject(entry)) fail(source, `${what} must be an object`)
    exactKeys(entry, ['key', 'secret', 'profiles', 'aliases', 'when'], source, what)
    if (typeof entry.key !== 'string' || !keyRe.test(entry.key)) {
      fail(source, `${what}.key must be an upper-case environment key`)
    }
    if (seenEnv.has(entry.key)) fail(source, `duplicate requiredEnv key ${entry.key}`)
    seenEnv.add(entry.key)
    if (entry.secret !== undefined && typeof entry.secret !== 'boolean') {
      fail(source, `${what}.secret must be a boolean`)
    }
    const aliases = parseAliases(entry.aliases, entry.key, source, what)
    for (const alias of aliases) {
      if (seenAliases.has(alias)) {
        fail(source, `${what}.aliases reuses ${alias}, already an alias of another required key`)
      }
      seenAliases.add(alias)
    }
    requiredEnv.push({
      key: entry.key,
      secret: entry.secret === true,
      profiles: parseProfiles(entry.profiles, source, what),
      aliases,
      when: parseWhen(entry.when, entry.key, source, what),
    })
  }
  // Cross-entry consistency: an alias must never shadow another requirement's
  // primary key, and a conditional requirement is meaningless unless the key
  // it depends on is itself required — otherwise an absent condition key would
  // silently disable the conditional check.
  for (const [index, entry] of requiredEnv.entries()) {
    const what = `requiredEnv[${index}]`
    for (const alias of entry.aliases) {
      if (seenEnv.has(alias)) {
        fail(
          source,
          `${what}.aliases must not use ${alias}, the primary key of another requirement`
        )
      }
    }
    if (entry.when && !seenEnv.has(entry.when.key)) {
      fail(
        source,
        `${what}.when.key ${entry.when.key} must itself be a requiredEnv primary key; otherwise the conditional requirement can never fail closed`
      )
    }
  }

  const generatedSecrets = []
  if (raw.generatedSecrets !== undefined && !Array.isArray(raw.generatedSecrets)) {
    fail(source, 'generatedSecrets must be an array')
  }
  const seenGenerated = new Set()
  for (const [index, entry] of (raw.generatedSecrets ?? []).entries()) {
    const what = `generatedSecrets[${index}]`
    if (!plainObject(entry)) fail(source, `${what} must be an object`)
    exactKeys(entry, ['key', 'length', 'profiles'], source, what)
    if (typeof entry.key !== 'string' || !keyRe.test(entry.key)) {
      fail(source, `${what}.key must be an upper-case environment key`)
    }
    if (seenGenerated.has(entry.key)) fail(source, `duplicate generatedSecrets key ${entry.key}`)
    seenGenerated.add(entry.key)
    if (
      typeof entry.length !== 'number' ||
      !Number.isInteger(entry.length) ||
      entry.length < 32 ||
      entry.length > 512 ||
      entry.length % 2 !== 0
    ) {
      fail(source, `${what}.length must be an even integer between 32 and 512`)
    }
    generatedSecrets.push({
      key: entry.key,
      length: entry.length,
      profiles: parseProfiles(entry.profiles, source, what),
    })
  }
  // Generation must not create an aliased-env disagreement: the generated key
  // may be the primary key of a required entry (the normal new-secret case)
  // or an optional non-required key, but it may not be the legacy alias of a
  // different primary key.
  for (const [index, entry] of generatedSecrets.entries()) {
    if (seenAliases.has(entry.key)) {
      fail(
        source,
        `generatedSecrets[${index}].key ${entry.key} must not be a requiredEnv alias; generate the primary key instead`
      )
    }
  }

  const requiredFiles = []
  if (raw.requiredFiles !== undefined && !Array.isArray(raw.requiredFiles)) {
    fail(source, 'requiredFiles must be an array')
  }
  const seenFiles = new Set()
  for (const [index, entry] of (raw.requiredFiles ?? []).entries()) {
    const what = `requiredFiles[${index}]`
    if (!plainObject(entry)) fail(source, `${what} must be an object`)
    exactKeys(entry, ['path', 'type', 'secret', 'profiles'], source, what)
    validateManifestPath(entry.path, source, what)
    if (seenFiles.has(entry.path)) fail(source, `duplicate requiredFiles path ${entry.path}`)
    seenFiles.add(entry.path)
    if (entry.type !== undefined && entry.type !== 'file' && entry.type !== 'directory') {
      fail(source, `${what}.type must be file or directory`)
    }
    if (entry.secret !== undefined && typeof entry.secret !== 'boolean') {
      fail(source, `${what}.secret must be a boolean`)
    }
    requiredFiles.push({
      path: entry.path,
      type: entry.type ?? 'file',
      secret: entry.secret === true,
      profiles: parseProfiles(entry.profiles, source, what),
    })
  }

  let reconcile = null
  if (raw.reconcile !== undefined) {
    if (!plainObject(raw.reconcile)) fail(source, 'reconcile must be an object')
    exactKeys(raw.reconcile, ['script', 'required'], source, 'reconcile')
    const script = raw.reconcile.script ?? DEFAULT_RECONCILE_SCRIPT
    validateScriptPath(script, source)
    if (raw.reconcile.required !== undefined && typeof raw.reconcile.required !== 'boolean') {
      fail(source, 'reconcile.required must be a boolean')
    }
    reconcile = { script, required: raw.reconcile.required === true }
  }

  return { schemaVersion: 1, requiredEnv, generatedSecrets, requiredFiles, reconcile }
}

/** Read the requirements manifest directly from a target tag without checking
 *  it out. `git` is the already-scoped executor used by the update workflow. */
export async function readTargetReleaseRequirements({
  git,
  target,
  path = RELEASE_REQUIREMENTS_PATH,
}) {
  const revision = `refs/tags/${target}:${path}`
  try {
    await git(['cat-file', '-e', revision])
  } catch {
    throw new Error(`target release ${target} does not contain required-config manifest ${path}`)
  }
  const { stdout } = await git(['show', revision])
  return parseReleaseRequirements(stdout, `${target}:${path}`)
}

export async function readCheckedOutReleaseRequirements(repoDir, path = RELEASE_REQUIREMENTS_PATH) {
  let text
  try {
    text = await readFile(join(repoDir, path), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  return parseReleaseRequirements(text, path)
}

function appliesToProfiles(entry, activeProfiles) {
  if (entry.profiles.length === 0) return true
  const active = new Set(activeProfiles)
  return entry.profiles.some((profile) => active.has(profile))
}

function appliesToCondition(entry, envText) {
  if (!entry.when) return true
  const value = readEnvValue(envText, entry.when.key)
  return value !== null && entry.when.in.includes(value)
}

function appendEnvLine(text, key, value) {
  const prefix = text.length === 0 ? '' : text.endsWith('\n') ? text : `${text}\n`
  return `${prefix}${key}=${value}\n`
}

/** Generated-secret entries that are absent from the active dotenv surface.
 *  Presence is deliberately broader than the generated key itself when the
 *  key is a required-env primary with aliases: any active alias already
 *  satisfies the operator-visible configuration group, so adding an
 *  independent random primary value would create the very disagreement the
 *  requirement evaluator is meant to reject. Explicit empty assignments count
 *  as presence; they are operator state and are never overwritten. */
export function planGeneratedSecrets(manifest, envText, { activeProfiles = [] } = {}) {
  const requiredByKey = new Map((manifest?.requiredEnv ?? []).map((entry) => [entry.key, entry]))
  const additions = []
  for (const entry of manifest?.generatedSecrets ?? []) {
    if (!appliesToProfiles(entry, activeProfiles)) continue
    const required = requiredByKey.get(entry.key)
    const groupKeys = [entry.key, ...(required?.aliases ?? [])]
    const present = groupKeys.some((key) => readEnvValues(envText, key).length > 0)
    if (!present) additions.push(entry)
  }
  return additions
}

function randomHex(length, randomBytesImpl) {
  return randomBytesImpl(Math.ceil(length / 2))
    .toString('hex')
    .slice(0, length)
}

/** Return env text with newly generated secrets appended. Only keys selected
 *  by planGeneratedSecrets are written, and each value is a fresh lowercase
 *  hex string of exactly the declared length. The returned `added` list carries
 *  key names and lengths only — never values — so it is safe to log. */
export function provisionGeneratedSecrets(
  envText,
  manifest,
  { activeProfiles = [], randomBytesImpl = randomBytes } = {}
) {
  let text = envText
  const added = []
  for (const entry of planGeneratedSecrets(manifest, envText, { activeProfiles })) {
    text = appendEnvLine(text, entry.key, randomHex(entry.length, randomBytesImpl))
    added.push({ key: entry.key, length: entry.length })
  }
  return { text, added }
}

function problem(kind, message, details = {}) {
  return { kind, message, ...details }
}

/** Evaluate one required-env entry against the dotenv text. Entries may name
 *  legacy aliases accepted in place of the primary key, mirroring the
 *  aliased-env contract of the reconcile hook: any single non-empty value in
 *  the group satisfies the requirement, while disagreeing values are a
 *  conflict the operator must resolve explicitly. Values are never copied
 *  into messages — keys may carry secrets. */
function evaluateEnvEntry(entry, { envText, envFile, profileText }) {
  const problems = []
  const keys = [entry.key, ...entry.aliases]
  const valuesByKey = new Map()
  let duplicated = false
  for (const key of keys) {
    const values = readEnvValues(envText, key)
    valuesByKey.set(key, values)
    if (values.length > 1) {
      duplicated = true
      problems.push(
        problem(
          'env',
          `duplicate active ${key} entries in ${envFile}; keep exactly one non-empty value${profileText}`,
          { key, secret: entry.secret }
        )
      )
    }
  }
  // A duplicated key makes the group ambiguous; reconcile's dotenv parser
  // already fails closed on it, so further group analysis would only add noise.
  if (duplicated) return problems

  const present = keys.filter((key) => valuesByKey.get(key).length === 1)
  const nonEmpty = present.filter((key) => valuesByKey.get(key)[0].trim() !== '')
  if (nonEmpty.length === 0) {
    const aliasText = entry.aliases.length
      ? ` (or alias${entry.aliases.length === 1 ? '' : 'es'} ${entry.aliases.join(', ')})`
      : ''
    const whenText = entry.when
      ? `; required when ${entry.when.key} is ${entry.when.in.join(' or ')}`
      : ''
    problems.push(
      problem(
        'env',
        `missing non-empty ${entry.key}${aliasText} in ${envFile}${profileText}${whenText}`,
        {
          key: entry.key,
          secret: entry.secret,
        }
      )
    )
    return problems
  }

  const distinctValues = new Set(nonEmpty.map((key) => valuesByKey.get(key)[0]))
  const emptyPresent = present.filter((key) => !nonEmpty.includes(key))
  // Mirror the reconcile hook's aliased-env disagreement rules exactly:
  // distinct non-empty values conflict, and so does an explicitly emptied
  // key next to a non-empty one (an empty assignment is not an absent key).
  if (distinctValues.size > 1 || (emptyPresent.length > 0 && nonEmpty.length > 0)) {
    problems.push(
      problem(
        'env',
        `${keys.join(' and ')} disagree in ${envFile}; reconcile the env file explicitly so exactly one consistent non-empty value remains${profileText}`,
        { key: entry.key, secret: entry.secret }
      )
    )
  }
  return problems
}

function expandPath(rawPath, envText) {
  const missing = []
  const expanded = rawPath.replace(pathPlaceholderRe, (_all, key) => {
    const value = readEnvValue(envText, key)
    if (value === null || value.trim() === '') {
      missing.push(key)
      return ''
    }
    return value
  })
  return { expanded, missing }
}

/** Evaluate a manifest against the authoritative env file and the mounted
 *  config root. Secret values are never copied into the returned problems. */
export async function evaluateReleaseRequirements(
  manifest,
  { envText, envFile, configRoot, activeProfiles = [], lstatImpl = lstat }
) {
  const problems = []
  const profileText = (entry) =>
    entry.profiles.length ? ` for profile ${entry.profiles.join(', ')}` : ''

  for (const entry of manifest.requiredEnv) {
    if (!appliesToProfiles(entry, activeProfiles)) continue
    if (!appliesToCondition(entry, envText)) continue
    problems.push(...evaluateEnvEntry(entry, { envText, envFile, profileText: profileText(entry) }))
  }

  for (const entry of manifest.requiredFiles) {
    if (!appliesToProfiles(entry, activeProfiles)) continue
    const { expanded, missing } = expandPath(entry.path, envText)
    if (missing.length) {
      problems.push(
        problem(
          'file',
          `cannot resolve required path ${entry.path}: missing non-empty ${missing.join(', ')} in ${envFile}${profileText(entry)}`,
          { path: entry.path, secret: entry.secret }
        )
      )
      continue
    }
    const hostPath = isAbsolute(expanded) ? expanded : join(configRoot, expanded)
    let info
    try {
      info = await lstatImpl(hostPath)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        problems.push(
          problem(
            'file',
            `cannot inspect required ${entry.type} ${hostPath}${profileText(entry)}: ${error instanceof Error ? error.message : String(error)}`,
            { path: hostPath, secret: entry.secret }
          )
        )
      } else {
        problems.push(
          problem('file', `missing required ${entry.type} ${hostPath}${profileText(entry)}`, {
            path: hostPath,
            secret: entry.secret,
          })
        )
      }
      continue
    }
    if (info.isSymbolicLink()) {
      problems.push(
        problem(
          'file',
          `required ${entry.type} ${hostPath} must not be a symlink${profileText(entry)}`,
          { path: hostPath, secret: entry.secret }
        )
      )
    } else if (entry.type === 'file' && !info.isFile()) {
      problems.push(
        problem('file', `required path ${hostPath} is not a regular file${profileText(entry)}`, {
          path: hostPath,
          secret: entry.secret,
        })
      )
    } else if (entry.type === 'directory' && !info.isDirectory()) {
      problems.push(
        problem('file', `required path ${hostPath} is not a directory${profileText(entry)}`, {
          path: hostPath,
          secret: entry.secret,
        })
      )
    } else if (entry.secret && entry.type === 'file' && info.size === 0) {
      problems.push(
        problem('file', `required secret file ${hostPath} is empty${profileText(entry)}`, {
          path: hostPath,
          secret: true,
        })
      )
    }
  }

  return problems
}

export function formatRequirementProblems(
  problems,
  heading = 'target release required-configuration preflight failed; refusing to modify the checkout:'
) {
  const lines = problems.map((entry) => `- ${entry.message}`)
  return [
    heading,
    ...lines,
    'Repair these values/files outside the release checkout with the release installer/reconcile command, then retry the upgrade. Secret values are intentionally not printed.',
  ].join('\n')
}

export function pathsEqual(left, right) {
  return resolve(left) === resolve(right)
}
