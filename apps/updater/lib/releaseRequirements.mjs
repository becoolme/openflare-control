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
 *  an updater never silently ignores a requirement written by a newer release. */
export function parseReleaseRequirements(text, source = RELEASE_REQUIREMENTS_PATH) {
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    fail(source, `invalid JSON (${error instanceof Error ? error.message : String(error)})`)
  }
  if (!plainObject(raw)) fail(source, 'manifest must be a JSON object')
  exactKeys(raw, ['schemaVersion', 'requiredEnv', 'requiredFiles', 'reconcile'], source, 'manifest')
  if (raw.schemaVersion !== 1) fail(source, 'schemaVersion must be 1')

  const requiredEnv = []
  if (raw.requiredEnv !== undefined && !Array.isArray(raw.requiredEnv)) {
    fail(source, 'requiredEnv must be an array')
  }
  const seenEnv = new Set()
  for (const [index, entry] of (raw.requiredEnv ?? []).entries()) {
    const what = `requiredEnv[${index}]`
    if (!plainObject(entry)) fail(source, `${what} must be an object`)
    exactKeys(entry, ['key', 'secret', 'profiles'], source, what)
    if (typeof entry.key !== 'string' || !keyRe.test(entry.key)) {
      fail(source, `${what}.key must be an upper-case environment key`)
    }
    if (seenEnv.has(entry.key)) fail(source, `duplicate requiredEnv key ${entry.key}`)
    seenEnv.add(entry.key)
    if (entry.secret !== undefined && typeof entry.secret !== 'boolean') {
      fail(source, `${what}.secret must be a boolean`)
    }
    requiredEnv.push({
      key: entry.key,
      secret: entry.secret === true,
      profiles: parseProfiles(entry.profiles, source, what),
    })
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

  return { schemaVersion: 1, requiredEnv, requiredFiles, reconcile }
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

function problem(kind, message, details = {}) {
  return { kind, message, ...details }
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
    const values = readEnvValues(envText, entry.key)
    if (values.length > 1) {
      problems.push(
        problem(
          'env',
          `duplicate active ${entry.key} entries in ${envFile}; keep exactly one non-empty value${profileText(entry)}`,
          { key: entry.key, secret: entry.secret }
        )
      )
    } else if (values.length === 0 || values[0].trim() === '') {
      problems.push(
        problem('env', `missing non-empty ${entry.key} in ${envFile}${profileText(entry)}`, {
          key: entry.key,
          secret: entry.secret,
        })
      )
    }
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
