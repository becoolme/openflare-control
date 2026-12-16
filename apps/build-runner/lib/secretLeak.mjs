/**
 * Build-secret leak scan for pushed image metadata (docs/build-cache.md §6.3).
 *
 * The runner scans the image configuration, history, environment, labels and
 * the public build arguments for every claimed secret and a small set of
 * common encodings. Only fixed locations and encoding names are returned so
 * a caller can report the match without ever repeating the matched value.
 */

export const SECRET_LEAK_ERROR_CODE = 'BUILD_SECRET_LEAK'
export const SECRET_SCAN_ERROR_CODE = 'BUILD_SECRET_SCAN_FAILED'
export const SECRET_LEAK_MESSAGE =
  'the pushed image metadata contains a build secret; the candidate image was discarded'

/** Match the redactor minimum so degenerate short values are not reported. */
const MIN_SECRET_LENGTH = 8
const MAX_FINDINGS = 64
const MAX_MATCHES = 10_000

/**
 * @typedef {'plain' | 'base64' | 'base64-no-pad' | 'base64url' | 'hex' | 'hex-uppercase' | 'url' | 'json'} SecretEncoding
 * @typedef {{ encoding: SecretEncoding, value: string }} SecretVariant
 * @typedef {{ location: string, field: string, encoding: SecretEncoding }} SecretLeakFinding
 * @typedef {{ leaked: false, matches: 0, findings: [], fields: [], encodings: [], truncated: false }} CleanScan
 * @typedef {{ leaked: true, matches: number, findings: SecretLeakFinding[], fields: string[], encodings: SecretEncoding[], truncated: boolean }} LeakScan
 * @typedef {CleanScan | LeakScan} SecretLeakScan
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Every representation the runner searches for. Values are never logged or
 * returned to the plane; they only travel inside this scan.
 *
 * @param {unknown} input secret value from the build environment
 * @returns {SecretVariant[]}
 */
export function secretEncodings(input) {
  if (typeof input !== 'string') return []
  const secret = input.trim()
  if (secret.length < MIN_SECRET_LENGTH) return []
  const bytes = Buffer.from(secret, 'utf8')
  const base64 = bytes.toString('base64')
  /** @type {[SecretEncoding, string][]} */
  const candidates = [
    ['plain', secret],
    ['base64', base64],
    ['base64-no-pad', base64.replace(/=+$/, '')],
    ['base64url', bytes.toString('base64url')],
    ['hex', bytes.toString('hex')],
    ['hex-uppercase', bytes.toString('hex').toUpperCase()],
    ['url', encodeURIComponent(secret)],
    ['json', JSON.stringify(secret).slice(1, -1)],
  ]
  /** @type {SecretVariant[]} */
  const variants = []
  const seen = new Set()
  for (const [encoding, value] of candidates) {
    if (value.length < MIN_SECRET_LENGTH || seen.has(value)) continue
    seen.add(value)
    variants.push({ encoding, value })
  }
  return variants
}

/**
 * @param {string} text
 * @param {string} needle
 * @returns {number}
 */
function countOccurrences(text, needle) {
  if (needle.length === 0) return 0
  let count = 0
  let index = text.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = text.indexOf(needle, index + needle.length)
  }
  return count
}

/** @param {string} location */
function fieldOf(location) {
  if (location.startsWith('config.Env')) return 'env'
  if (location.startsWith('config.Labels')) return 'labels'
  if (location.startsWith('history')) return 'history'
  if (location.startsWith('buildArgs')) return 'buildArgs'
  return 'config'
}

/**
 * Scan one already-serialized fragment. The caller supplies a fixed location;
 * arbitrary object keys are never copied into the result.
 *
 * @param {string} text
 * @param {string} location
 * @param {SecretVariant[]} variants
 * @param {{ matches: number, findings: SecretLeakFinding[], seen: Set<string>, truncated: boolean }} state
 */
function scanText(text, location, variants, state) {
  for (const variant of variants) {
    const count = countOccurrences(text, variant.value)
    if (count === 0) continue
    state.matches = Math.min(MAX_MATCHES, state.matches + count)
    const key = `${location}\u0000${variant.encoding}`
    if (state.seen.has(key)) continue
    state.seen.add(key)
    if (state.findings.length < MAX_FINDINGS) {
      state.findings.push({
        location,
        field: fieldOf(location),
        encoding: variant.encoding,
      })
    } else {
      state.truncated = true
    }
  }
}

/**
 * Known OCI image-config fields. The values are scanned through JSON so
 * arrays, maps and strings all take the same path.
 */
const CONFIG_FIELDS = [
  'User',
  'ExposedPorts',
  'Entrypoint',
  'Cmd',
  'Volumes',
  'WorkingDir',
  'StopSignal',
  'ArgsEscaped',
  'OnBuild',
  'Shell',
]

/**
 * @param {unknown} config
 * @param {SecretVariant[]} variants
 * @param {{ matches: number, findings: SecretLeakFinding[], seen: Set<string>, truncated: boolean }} state
 */
function scanImageConfigObject(config, variants, state) {
  if (!isRecord(config)) return
  if (Array.isArray(config.Env)) {
    config.Env.forEach((entry, index) => {
      scanText(
        typeof entry === 'string' ? entry : JSON.stringify(entry),
        `config.Env[${index}]`,
        variants,
        state
      )
    })
  } else if (config.Env !== undefined) {
    scanText(JSON.stringify(config.Env), 'config.Env', variants, state)
  }
  if (config.Labels !== undefined) {
    scanText(JSON.stringify(config.Labels), 'config.Labels', variants, state)
  }
  for (const name of CONFIG_FIELDS) {
    if (config[name] === undefined) continue
    scanText(JSON.stringify(config[name]), `config.${name}`, variants, state)
  }
  // Unknown fields are still part of the image config, but their names are
  // attacker-controlled. Report one fixed location instead of the key.
  for (const [name, value] of Object.entries(config)) {
    if (name === 'Env' || name === 'Labels' || CONFIG_FIELDS.includes(name)) continue
    if (value === undefined) continue
    scanText(JSON.stringify(value), 'config', variants, state)
  }
}

/**
 * Scan one pushed image configuration plus the public build arguments.
 *
 * @param {{
 *   imageConfig: unknown,
 *   buildArgs?: Record<string, string>,
 *   secretValues: readonly string[],
 * }} input
 * @returns {SecretLeakScan}
 */
export function findImageSecretLeaks(input) {
  /** @type {SecretVariant[]} */
  const variants = []
  for (const secret of input.secretValues) {
    for (const variant of secretEncodings(secret)) {
      if (variants.some((existing) => existing.value === variant.value)) continue
      variants.push(variant)
    }
  }
  /** @type {{ matches: number, findings: SecretLeakFinding[], seen: Set<string>, truncated: boolean }} */
  const state = { matches: 0, findings: [], seen: new Set(), truncated: false }
  if (variants.length === 0) {
    return { leaked: false, matches: 0, findings: [], fields: [], encodings: [], truncated: false }
  }

  const imageConfig = isRecord(input.imageConfig) ? input.imageConfig : {}
  scanImageConfigObject(imageConfig.config, variants, state)
  if (imageConfig.author !== undefined) {
    scanText(
      typeof imageConfig.author === 'string'
        ? imageConfig.author
        : JSON.stringify(imageConfig.author),
      'author',
      variants,
      state
    )
  }
  if (Array.isArray(imageConfig.history)) {
    imageConfig.history.forEach((entry, index) => {
      scanText(JSON.stringify(entry), `history[${index}]`, variants, state)
    })
  }
  for (const [name, value] of Object.entries(input.buildArgs ?? {})) {
    // The name is validated by the plane; both keys and values can carry a
    // secret, so scan the pair but report only the fixed location.
    scanText(`${name}=${String(value)}`, 'buildArgs', variants, state)
  }

  if (state.findings.length === 0) {
    return { leaked: false, matches: 0, findings: [], fields: [], encodings: [], truncated: false }
  }
  const fields = [...new Set(state.findings.map((finding) => finding.field))].sort()
  const encodings = [...new Set(state.findings.map((finding) => finding.encoding))].sort()
  return {
    leaked: true,
    matches: state.matches,
    findings: state.findings,
    fields,
    encodings,
    truncated: state.truncated,
  }
}

/**
 * The subset of a scan report that is safe to send to the plane. Fixed
 * locations, encoding names and counts only.
 *
 * @param {SecretLeakScan} scan
 * @returns {{ matches: number, fields: string[], encodings: SecretEncoding[], truncated: boolean }}
 */
export function redactedLeakReport(scan) {
  return {
    matches: scan.matches,
    fields: [...scan.fields],
    encodings: [...scan.encodings],
    truncated: scan.truncated,
  }
}
