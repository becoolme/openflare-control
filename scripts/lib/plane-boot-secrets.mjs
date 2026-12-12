// Derived plane boot-secret probe (issue #812).
//
// The v0.15 plane crash-looped on installs whose GitHub App private key was
// root-owned 0600: the plane runs as uid 1000 and compose bind-mounts file
// secrets with host ownership intact. No CI lane booted the plane with git
// deploy enabled, and the one key-readability probe that existed covered a
// single hand-picked secret on the disabled-placeholder branch only.
//
// This module derives the probe list from the rendered compose model instead:
// every secret mounted into the service, matched to the `<NAME>_FILE`
// environment variable the plane reads it through (`envSecret`). A mounted
// secret whose file variable is empty is a disabled placeholder and must stay
// empty; a mounted secret the plane is configured to read must be readable
// and non-empty from inside the container (i.e. as the plane uid). Adding a
// new boot secret to compose therefore adds it to the probe automatically.
//
// One mount is exempt from the readable requirement: `github_app_private_key`
// is read at boot only inside `importLegacyGitHubApp`, which deliberately
// catches unreadable/empty credentials and skips the import (the secret
// reference fallback keeps git deploy working). For that mount an unreadable
// result is reported as `guarded-unreadable` rather than a probe failure;
// callers that provision a fresh install assert readability separately by
// requiring the PEM to parse.

import { createPrivateKey } from 'node:crypto'

export const GUARDED_BOOT_SECRET_SOURCES = new Set(['github_app_private_key'])

const upperSnake = (name) =>
  String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()

function mountOf(entry) {
  if (typeof entry === 'string') {
    return { source: entry, target: entry }
  }
  const source = entry?.source ?? entry?.target ?? entry?.file ?? entry?.environment
  const target = entry?.target ?? source
  return { source, target }
}

/**
 * Every secret mounted into `service`, normalised to the container path the
 * service sees. Compose renders short syntax (`- name`) and long syntax
 * (`{source, target}`) both to objects; raw and rendered models are handled.
 */
export function secretMounts(model, service = 'plane') {
  const svc = model?.services?.[service]
  if (!svc) throw new Error(`compose model has no service ${service}`)
  const mounts = []
  const seen = new Set()
  for (const entry of svc.secrets ?? []) {
    const { source, target } = mountOf(entry)
    if (!source) continue
    const containerPath = String(target).startsWith('/') ? String(target) : `/run/secrets/${target}`
    if (seen.has(containerPath)) continue
    seen.add(containerPath)
    mounts.push({ source: String(source), target: String(target), containerPath })
  }
  return mounts.sort((a, b) => a.source.localeCompare(b.source))
}

function environmentMap(serviceDef) {
  const env = new Map()
  const raw = serviceDef?.environment ?? {}
  if (Array.isArray(raw)) {
    for (const line of raw) {
      const text = String(line)
      const eq = text.indexOf('=')
      if (eq === -1) env.set(text, '')
      else env.set(text.slice(0, eq), text.slice(eq + 1))
    }
  } else {
    for (const [key, value] of Object.entries(raw)) {
      env.set(key, value === null || value === undefined ? '' : String(value))
    }
  }
  return env
}

// A raw (unrendered) compose value such as `${GITHUB_APP_PRIVATE_KEY_FILE:-}`.
function interpolationOf(value) {
  const match = /^\$\{([A-Za-z0-9_]+)(?::-([^}]*))?\}$/.exec(value ?? '')
  return match ? { variable: match[1], defaultValue: match[2] ?? '' } : null
}

/**
 * Pair each mounted secret with the `<NAME>_FILE` variable that points the
 * service at it. Matching, in order: the literal container path (rendered
 * models), a self-referencing interpolation (raw models), then the
 * name-derived variable (`<MOUNT>_FILE`, optionally prefixed, e.g.
 * `PLANE_GIT_RUNNER_TOKEN_FILE` for the `git_runner_token` mount). A pair is
 * enabled when the variable points at a non-empty path; an empty variable is
 * the disabled-placeholder state, where the plane never reads the mount.
 * A mount with no matching variable is treated as boot-read at its mount path.
 */
export function bootSecretRefs(model, service = 'plane') {
  const svc = model?.services?.[service]
  if (!svc) throw new Error(`compose model has no service ${service}`)
  const env = environmentMap(svc)
  const fileVars = [...env.entries()]
    .filter(([name]) => name.endsWith('_FILE'))
    .sort(([a], [b]) => a.localeCompare(b))

  return secretMounts(model, service).map((mount) => {
    let match = null
    for (const [name, value] of fileVars) {
      if (value && (value === mount.containerPath || value.endsWith(mount.containerPath))) {
        match = { envName: name, readPath: value, enabled: true }
        break
      }
    }
    const bySource = `${upperSnake(mount.source)}_FILE`
    const byTarget = `${upperSnake(mount.target)}_FILE`
    const nameMatchesMount = (name) =>
      name === bySource || name === byTarget || name.endsWith(bySource) || name.endsWith(byTarget)
    if (!match) {
      for (const [name, value] of fileVars) {
        const interp = interpolationOf(value)
        if (interp && interp.variable === name && nameMatchesMount(name)) {
          const enabled =
            interp.defaultValue === mount.containerPath ||
            interp.defaultValue.endsWith(mount.containerPath)
          match = { envName: name, readPath: mount.containerPath, enabled }
          break
        }
      }
    }
    if (!match) {
      for (const [name, value] of fileVars) {
        if (nameMatchesMount(name)) {
          match = {
            envName: name,
            readPath: value && !interpolationOf(value) ? value : mount.containerPath,
            enabled: Boolean(value) && !interpolationOf(value),
          }
          break
        }
      }
    }
    if (!match) {
      match = { envName: null, readPath: mount.containerPath, enabled: true }
    }
    return {
      source: mount.source,
      containerPath: mount.containerPath,
      readPath: match.readPath,
      envName: match.envName,
      enabled: match.enabled,
      guarded: GUARDED_BOOT_SECRET_SOURCES.has(mount.source),
      pemRequired:
        Boolean(match.envName?.endsWith('_PRIVATE_KEY_FILE')) || /private_key/.test(mount.source),
    }
  })
}

function resultsByPath(results) {
  if (!results) return new Map()
  if (results instanceof Map) return results
  const map = new Map()
  const entries = Array.isArray(results) ? results : Object.entries(results)
  for (const entry of entries) {
    if (Array.isArray(entry)) map.set(entry[0], entry[1])
    else if (entry && typeof entry === 'object') map.set(entry.containerPath ?? entry.path, entry)
  }
  return map
}

/**
 * Judge in-container probe results against the derived refs. Result entries
 * carry booleans only (`readable`, `nonEmpty`, `pemOk`) — never contents.
 * Returns `{ ok, entries, failures }` where each entry is
 * `{ source, envName, containerPath, status }`.
 */
export function evaluateBootSecretProbe({ refs, results }) {
  const byPath = resultsByPath(results)
  const entries = []
  const failures = []
  for (const ref of refs) {
    const result = byPath.get(ref.readPath) ?? byPath.get(ref.containerPath)
    const fail = (status, detail) => {
      entries.push({ ...ref, status })
      failures.push(`${ref.source}: ${detail}`)
    }
    if (!ref.enabled) {
      if (result?.readable && result.nonEmpty) {
        fail('failed', 'disabled placeholder secret must be empty')
      } else {
        entries.push({ ...ref, status: 'disabled' })
      }
      continue
    }
    if (!result) {
      fail('failed', 'no probe result for boot secret')
      continue
    }
    if (!result.readable || !result.nonEmpty) {
      if (ref.guarded) {
        entries.push({ ...ref, status: 'guarded-unreadable' })
      } else {
        fail(
          'failed',
          result.readable
            ? 'boot secret is empty as read by the plane uid'
            : 'boot secret is unreadable by the plane uid (ownership/mode)'
        )
      }
      continue
    }
    if (ref.pemRequired && result.pemOk === false) {
      fail('failed', 'private key secret does not parse as a PEM private key')
      continue
    }
    entries.push({ ...ref, status: 'ok' })
  }
  return { ok: failures.length === 0, entries, failures }
}

/**
 * JavaScript to run inside the service container (`node -e`). Reads every
 * derived ref path, reports readability/non-emptiness and private-key
 * parseability as one JSON line. Secret contents never leave the container.
 */
export function buildInContainerProbeScript(refs) {
  const payload = refs.map((ref) => ({
    source: ref.source,
    envName: ref.envName,
    containerPath: ref.containerPath,
    readPath: ref.readPath,
    pemRequired: ref.pemRequired,
  }))
  return [
    "const fs=require('node:fs')",
    "const {createPrivateKey}=require('node:crypto')",
    `const refs=${JSON.stringify(payload)}`,
    'const results=refs.map((ref)=>{',
    '  let readable=false,nonEmpty=false,pemOk=null,mode=null,uid=null',
    '  try{const st=fs.statSync(ref.readPath);mode=st.mode&0o777;uid=st.uid}catch{}',
    '  try{const value=fs.readFileSync(ref.readPath,"utf8");readable=true;nonEmpty=value.trim().length>0;',
    '    if(readable&&nonEmpty&&ref.pemRequired){try{createPrivateKey(value);pemOk=true}catch{pemOk=false}}}catch{}',
    '  return {source:ref.source,envName:ref.envName,containerPath:ref.containerPath,readable,nonEmpty,pemOk,mode,uid}',
    '})',
    "process.stdout.write(JSON.stringify({results})+'\\n')",
  ].join('\n')
}

export function parseBootSecretProbeOutput(stdout) {
  const lines = String(stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index])
      if (Array.isArray(parsed?.results)) return parsed.results
    } catch {
      // Keep scanning older lines for the JSON report.
    }
  }
  throw new Error('boot secret probe produced no JSON report')
}

/** Derive refs from a compose model, probe inside the container, judge. */
export async function probePlaneBootSecrets({ model, service = 'plane', execInService }) {
  const refs = bootSecretRefs(model, service)
  const script = buildInContainerProbeScript(refs)
  const stdout = await execInService(script)
  const results = parseBootSecretProbeOutput(stdout)
  return { refs, results, evaluation: evaluateBootSecretProbe({ refs, results }) }
}

export function parsePlaneRestartCount(inspect) {
  const parsed = typeof inspect === 'string' ? JSON.parse(inspect) : inspect
  const item = Array.isArray(parsed) ? parsed[0] : parsed
  const count = item?.RestartCount
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`docker inspect report has no valid RestartCount (got ${String(count)})`)
  }
  return count
}

/** Assert a container did not crash-loop: its restart count must be zero. */
export function assertZeroRestarts(inspect, label = 'plane') {
  const count = parsePlaneRestartCount(inspect)
  if (count !== 0) {
    throw new Error(`${label} restart count is ${count}, expected 0 (crash-loop suspected)`)
  }
  return count
}

export function isValidPrivateKeyPem(value) {
  try {
    createPrivateKey(String(value))
    return true
  } catch {
    return false
  }
}
