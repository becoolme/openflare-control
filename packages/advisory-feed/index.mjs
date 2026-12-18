/**
 * Signed release-advisory feed.
 *
 * This module is the single executable definition of the feed document, its
 * signature envelope and the version/digest matching rules. The plane and the
 * updater both consume it so an advisory cannot mean two different things to
 * the two surfaces that display it.
 */
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto'

export const ADVISORY_SEVERITIES = ['info', 'low', 'medium', 'high', 'critical']
export const ADVISORY_ANNOUNCE = ['none', 'banner', 'modal']

/**
 * A feed is deliberately short-lived. `expiresAt - issuedAt` may never exceed
 * the lifetime cap, and clients independently reject a feed issued longer ago
 * than the maximum age even when its own `expiresAt` claims otherwise. CI
 * re-signs daily, so the four-day age leaves three missed runs of slack while
 * bounding how long a frozen (but correctly signed) document stays accepted.
 */
export const MAX_FEED_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000
export const MAX_FEED_AGE_MS = 4 * 24 * 60 * 60 * 1000
/** Tolerated clock skew for a feed issued a little in the future. */
export const FEED_CLOCK_SKEW_MS = 5 * 60 * 1000
export const MAX_ADVISORIES = 1000

export const OFFICIAL_ADVISORY_FEED_URL =
  'https://github.com/becoolme/openflare-control/releases/download/security-feed/signed-advisories.json'

/**
 * Public keys shipped in the plane and updater images. Key ids are part of the
 * signed envelope, so rotating a key only requires publishing a feed signed
 * by the next key while both keys remain trusted.
 *
 * The matching private key is an offline/CI secret and is intentionally not
 * in this repository. See docs/security/release-advisories.md.
 */
/** @type {Readonly<Record<string, string>>} */
export const BUNDLED_ADVISORY_KEYS = Object.freeze({
  'of-advisory-2026-01': 'MCowBQYDK2VwAyEAGgh+rtVOetyv/Qz2oyfvm9jkLE/jgHPSO0X4aY5p8xY=',
})

export class AdvisoryFeedError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AdvisoryFeedError'
    this.code = code
  }
}

const fail = (code, message) => {
  throw new AdvisoryFeedError(code, message)
}

/** Deterministic, locale-independent JSON used as the signing preimage. */
export function canonicalJson(value) {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('ADVISORY_FEED_INVALID', 'non-finite number')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    return `{${entries.join(',')}}`
  }
  fail('ADVISORY_FEED_INVALID', `unsupported value type in signed document: ${typeof value}`)
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function boundedString(value, field, { min = 1, max = 256 } = {}) {
  if (typeof value !== 'string') fail('ADVISORY_FEED_INVALID', `${field} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length < min || value.length > max) {
    fail('ADVISORY_FEED_INVALID', `${field} must be ${min}..${max} characters`)
  }
  return value
}

function optionalString(value, field, max) {
  if (value === undefined || value === null) return null
  return boundedString(value, field, { min: 0, max })
}

function parseTimestamp(value, field) {
  if (typeof value !== 'string') fail('ADVISORY_FEED_INVALID', `${field} must be an ISO timestamp`)
  const millis = Date.parse(value)
  if (!Number.isFinite(millis)) fail('ADVISORY_FEED_INVALID', `${field} is not a timestamp`)
  return millis
}

const ADVISORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const DIGEST = /^sha256:[0-9a-f]{64}$/i
const SAFE_URL = /^https:\/\/[^\s]+$/i

const ADVISORY_FIELDS = new Set([
  'id',
  'title',
  'summary',
  'severity',
  'announce',
  'affects',
  'digests',
  'fixedIn',
  'remediation',
  'url',
  'publishedAt',
])

/** Validate one advisory object and return its normalized shape. */
export function validateAdvisoryAdvisory(raw, index = 0) {
  if (!isPlainObject(raw)) fail('ADVISORY_FEED_INVALID', `advisories[${index}] must be an object`)
  for (const key of Object.keys(raw)) {
    if (!ADVISORY_FIELDS.has(key)) {
      fail('ADVISORY_FEED_INVALID', `advisories[${index}] has unknown field ${key}`)
    }
  }
  if (typeof raw.id !== 'string' || !ADVISORY_ID.test(raw.id)) {
    fail('ADVISORY_FEED_INVALID', `advisories[${index}].id is not a valid advisory id`)
  }
  if (!ADVISORY_SEVERITIES.includes(raw.severity)) {
    fail('ADVISORY_FEED_INVALID', `${raw.id}.severity is not a supported severity`)
  }
  if (!ADVISORY_ANNOUNCE.includes(raw.announce)) {
    fail('ADVISORY_FEED_INVALID', `${raw.id}.announce is not a supported announcement mode`)
  }
  const affects = boundedString(raw.affects, `${raw.id}.affects`, { max: 512 })
  compileSemverRange(affects)

  let digests = []
  if (raw.digests !== undefined && raw.digests !== null) {
    if (!Array.isArray(raw.digests) || raw.digests.length > 100) {
      fail('ADVISORY_FEED_INVALID', `${raw.id}.digests must contain at most 100 entries`)
    }
    digests = raw.digests.map((digest) => {
      if (typeof digest !== 'string' || !DIGEST.test(digest)) {
        fail('ADVISORY_FEED_INVALID', `${raw.id}.digests contains an invalid sha256 digest`)
      }
      return digest.toLowerCase()
    })
    if (new Set(digests).size !== digests.length) {
      fail('ADVISORY_FEED_INVALID', `${raw.id}.digests contains duplicates`)
    }
  }

  let fixedIn = null
  if (raw.fixedIn !== undefined && raw.fixedIn !== null) {
    fixedIn = boundedString(raw.fixedIn, `${raw.id}.fixedIn`, { max: 64 })
    if (!parseSemver(fixedIn)) fail('ADVISORY_FEED_INVALID', `${raw.id}.fixedIn is not semver`)
  }
  let url = null
  if (raw.url !== undefined && raw.url !== null) {
    url = boundedString(raw.url, `${raw.id}.url`, { max: 2048 })
    if (!SAFE_URL.test(url)) fail('ADVISORY_FEED_INVALID', `${raw.id}.url must be https`)
  }
  let publishedAt = null
  if (raw.publishedAt !== undefined && raw.publishedAt !== null)
    publishedAt = boundedString(raw.publishedAt, 'publishedAt', { max: 64 })

  return {
    id: raw.id,
    title: boundedString(raw.title, `${raw.id}.title`, { max: 200 }),
    summary: boundedString(raw.summary, `${raw.id}.summary`, { max: 2000 }),
    severity: raw.severity,
    announce: raw.announce,
    affects,
    digests,
    fixedIn,
    remediation: optionalString(raw.remediation, `${raw.id}.remediation`, 20_000),
    url,
    publishedAt,
  }
}

/** Validate the unsigned feed payload (not the signature envelope). */
export function validateAdvisoryFeedPayload(raw) {
  if (!isPlainObject(raw)) fail('ADVISORY_FEED_INVALID', 'feed payload must be an object')
  if (raw.schemaVersion !== 1) fail('ADVISORY_FEED_INVALID', 'unsupported feed schemaVersion')
  if (!Number.isSafeInteger(raw.revision) || raw.revision < 1) {
    fail('ADVISORY_FEED_INVALID', 'revision must be a positive integer')
  }
  const issuedAtMs = parseTimestamp(raw.issuedAt, 'issuedAt')
  const expiresAtMs = parseTimestamp(raw.expiresAt, 'expiresAt')
  if (expiresAtMs <= issuedAtMs) fail('ADVISORY_FEED_INVALID', 'expiresAt must be after issuedAt')
  if (!Array.isArray(raw.advisories) || raw.advisories.length > MAX_ADVISORIES) {
    fail('ADVISORY_FEED_INVALID', `advisories must be an array of at most ${MAX_ADVISORIES}`)
  }
  const advisories = raw.advisories.map((advisory, index) =>
    validateAdvisoryAdvisory(advisory, index)
  )
  const ids = new Set()
  for (const advisory of advisories) {
    if (ids.has(advisory.id)) fail('ADVISORY_FEED_INVALID', `duplicate advisory id ${advisory.id}`)
    ids.add(advisory.id)
  }
  return {
    schemaVersion: 1,
    revision: raw.revision,
    issuedAt: raw.issuedAt,
    expiresAt: raw.expiresAt,
    advisories,
    issuedAtMs,
    expiresAtMs,
  }
}

/**
 * Stable identity of a feed payload: SHA-256 (hex) of its canonical JSON.
 * Clients persist it with the highest accepted revision so a different
 * document that reuses that revision is rejected.
 */
export function advisoryPayloadDigest(payload) {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex')
}

/** Bytes covered by the Ed25519 signature: the envelope without `signature`. */
export function advisoryFeedSigningBytes(envelope) {
  const signed = { ...envelope }
  delete signed.signature
  return Buffer.from(canonicalJson(signed), 'utf8')
}

function decodeBase64(value, what) {
  if (typeof value !== 'string' || value.length === 0) {
    fail('ADVISORY_FEED_INVALID', `${what} must be base64`)
  }
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    fail('ADVISORY_FEED_INVALID', `${what} must be base64`)
  }
  return Buffer.from(normalized, 'base64')
}

/**
 * Verify the signature and freshness of a signed feed envelope.
 *
 * Checks deliberately run in this order: shape, trusted key, signature,
 * payload, freshness, revision floor. A caller must never act on partially
 * validated data from an invalid envelope.
 *
 * A revision equal to `revisionFloor` is accepted only when its payload digest
 * equals `acceptedPayloadDigest` (the digest of the document accepted at that
 * revision): re-reading the same document is fine, but a different document
 * must carry a strictly higher revision.
 */
export function verifySignedAdvisoryFeed(
  raw,
  {
    trustedKeys = BUNDLED_ADVISORY_KEYS,
    now = Date.now(),
    revisionFloor = 0,
    acceptedPayloadDigest = null,
    maxLifetimeMs = MAX_FEED_LIFETIME_MS,
    maxAgeMs = MAX_FEED_AGE_MS,
  } = {}
) {
  if (!isPlainObject(raw)) fail('ADVISORY_FEED_INVALID', 'signed feed must be an object')
  if (raw.schemaVersion !== 1) fail('ADVISORY_FEED_INVALID', 'unsupported envelope schemaVersion')
  if (raw.algorithm !== 'ed25519') fail('ADVISORY_FEED_INVALID', 'unsupported signature algorithm')
  // The keyId is embedded in error messages that updaters log verbatim, so
  // it must never carry control characters — this allowlist matches the
  // shape the signing tooling already enforces when issuing feeds.
  if (typeof raw.keyId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(raw.keyId)) {
    fail('ADVISORY_FEED_INVALID', 'missing or malformed keyId')
  }
  const trusted = trustedKeys?.[raw.keyId]
  if (typeof trusted !== 'string' || !trusted) {
    fail('ADVISORY_FEED_UNKNOWN_KEY', `feed is signed by an untrusted key: ${raw.keyId}`)
  }
  const signature = decodeBase64(raw.signature, 'signature')
  if (signature.length !== 64) fail('ADVISORY_FEED_INVALID', 'signature must be 64 bytes')

  let publicKey
  try {
    publicKey = createPublicKey({
      key: decodeBase64(trusted, 'trusted public key'),
      format: 'der',
      type: 'spki',
    })
  } catch {
    fail('ADVISORY_FEED_UNKNOWN_KEY', `trusted key ${raw.keyId} is not a valid public key`)
  }
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    fail('ADVISORY_FEED_UNKNOWN_KEY', `trusted key ${raw.keyId} is not an Ed25519 key`)
  }
  if (!cryptoVerify(null, advisoryFeedSigningBytes(raw), publicKey, signature)) {
    fail('ADVISORY_FEED_BAD_SIGNATURE', 'feed signature does not verify')
  }

  const feed = validateAdvisoryFeedPayload(raw.payload)
  const lifetime = feed.expiresAtMs - feed.issuedAtMs
  if (lifetime > maxLifetimeMs) {
    fail('ADVISORY_FEED_TOO_LONG_LIVED', 'feed lifetime exceeds the maximum')
  }
  if (now > feed.expiresAtMs) fail('ADVISORY_FEED_EXPIRED', 'feed expiresAt has passed')
  if (now - feed.issuedAtMs > maxAgeMs) {
    fail('ADVISORY_FEED_STALE', 'feed is older than the maximum accepted age')
  }
  if (feed.issuedAtMs - now > FEED_CLOCK_SKEW_MS) {
    fail('ADVISORY_FEED_NOT_YET_VALID', 'feed issuedAt is too far in the future')
  }
  if (feed.revision < revisionFloor) {
    fail('ADVISORY_FEED_ROLLBACK', 'feed revision is below the highest accepted revision')
  }
  const payloadDigest = advisoryPayloadDigest(raw.payload)
  if (feed.revision === revisionFloor && payloadDigest !== acceptedPayloadDigest) {
    fail(
      'ADVISORY_FEED_ROLLBACK',
      'feed reuses the highest accepted revision for a different document'
    )
  }
  return {
    feed,
    payloadDigest,
    keyId: raw.keyId,
    revision: feed.revision,
    issuedAt: feed.issuedAt,
    expiresAt: feed.expiresAt,
  }
}

/** Parse and verify a JSON envelope. */
export function parseAndVerifyAdvisoryFeed(text, options = {}) {
  let raw
  try {
    raw = JSON.parse(String(text))
  } catch {
    fail('ADVISORY_FEED_INVALID', 'signed feed is not valid JSON')
  }
  return verifySignedAdvisoryFeed(raw, options)
}

/* ------------------------------------------------------------------ semver */

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseSemver(value) {
  if (typeof value !== 'string') return null
  const match = SEMVER.exec(value.trim())
  if (!match) return null
  const prerelease = match[4] ? match[4].split('.') : []
  if (prerelease.some((part) => part.length === 0)) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  }
}

function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) {
      const diff = Number(a) - Number(b)
      if (diff !== 0) return diff
    } else if (aNumeric !== bNumeric) return aNumeric ? -1 : 1
    else if (a !== b) return a < b ? -1 : 1
  }
  return 0
}

export function compareSemver(left, right) {
  const a = typeof left === 'string' ? parseSemver(left) : left
  const b = typeof right === 'string' ? parseSemver(right) : right
  if (!a || !b) fail('ADVISORY_RANGE_INVALID', 'comparison requires semver values')
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] - b[key]
  }
  return comparePrerelease(a.prerelease, b.prerelease)
}

const PART =
  /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parsePartial(value) {
  const match = PART.exec(String(value).trim())
  if (!match) return null
  const parts = [match[1], match[2], match[3]].map((part) =>
    part === undefined || part === 'x' || part === 'X' || part === '*' ? null : Number(part)
  )
  const prerelease = match[4] ? match[4].split('.') : []
  if (prerelease.some((part) => part.length === 0)) return null
  if (prerelease.length > 0 && parts.some((part) => part === null)) return null
  return { parts, prerelease }
}

const version = (major, minor = 0, patch = 0, prerelease = []) => ({
  major,
  minor,
  patch,
  prerelease,
})

function partialFloor(partial) {
  const [major, minor, patch] = partial.parts
  return version(major ?? 0, minor ?? 0, patch ?? 0, partial.prerelease)
}

function isComplete(partial) {
  return partial.parts.every((part) => part !== null)
}

/** First specified position is bumped, matching npm's partial-range rules. */
function incrementPartial(partial) {
  const [major, minor, patch] = partial.parts
  if (major === null) return version(Infinity)
  if (minor === null) return version(major + 1, 0, 0)
  if (patch === null) return version(major, minor + 1, 0)
  return version(major, minor, patch, partial.prerelease)
}

function comparatorsForToken(operator, value) {
  const partial = parsePartial(value)
  if (!partial) fail('ADVISORY_RANGE_INVALID', `invalid semver comparator: ${value}`)
  const floor = partialFloor(partial)
  const complete = isComplete(partial)
  if (partial.parts[0] === null) {
    if (operator === '<' || operator === '>') return []
    return [{ op: 'always' }]
  }

  switch (operator) {
    case '^': {
      if (floor.major > 0) {
        return [
          { op: '>=', version: floor },
          { op: '<', version: version(floor.major + 1) },
        ]
      }
      if (partial.parts[1] === null) {
        return [
          { op: '>=', version: floor },
          { op: '<', version: version(1) },
        ]
      }
      if (floor.minor > 0) {
        return [
          { op: '>=', version: floor },
          { op: '<', version: version(0, floor.minor + 1) },
        ]
      }
      if (partial.parts[2] === null) {
        return [
          { op: '>=', version: floor },
          { op: '<', version: version(0, 1, 0) },
        ]
      }
      if (floor.patch > 0) {
        return [
          { op: '>=', version: floor },
          { op: '<', version: version(0, 0, floor.patch + 1) },
        ]
      }
      return [
        { op: '>=', version: floor },
        { op: '<', version: version(0, 0, 1) },
      ]
    }
    case '~':
      return [
        { op: '>=', version: floor },
        {
          op: '<',
          version:
            partial.parts[0] === null
              ? version(Infinity)
              : partial.parts[1] === null
                ? version(floor.major + 1)
                : version(floor.major, floor.minor + 1),
        },
      ]
    case '>':
      return complete
        ? [{ op: '>', version: floor }]
        : [{ op: '>=', version: incrementPartial(partial) }]
    case '>=':
      return [{ op: '>=', version: floor }]
    case '<':
      return [{ op: '<', version: floor }]
    case '<=':
      return complete
        ? [{ op: '<=', version: floor }]
        : [{ op: '<', version: incrementPartial(partial) }]
    case '=':
    case '':
    default:
      if (complete) return [{ op: '=', version: floor }]
      return [
        { op: '>=', version: floor },
        { op: '<', version: incrementPartial(partial) },
      ]
  }
}

const RANGE_CACHE = new Map()

/** Compile a semver range into a predicate, rejecting unsupported syntax. */
export function compileSemverRange(range) {
  if (typeof range !== 'string' || range.trim().length === 0) {
    fail('ADVISORY_RANGE_INVALID', 'affects must be a non-empty semver range')
  }
  const cached = RANGE_CACHE.get(range)
  if (cached) return cached
  const groups = range.split('||').map((group) => group.trim())
  if (groups.some((group) => group.length === 0)) {
    fail('ADVISORY_RANGE_INVALID', 'empty alternative in semver range')
  }
  const compiled = groups.map((group) => {
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(group)
    if (hyphen) {
      const lower = parsePartial(hyphen[1])
      const upper = parsePartial(hyphen[2])
      if (!lower || !upper) fail('ADVISORY_RANGE_INVALID', `invalid hyphen range: ${group}`)
      return [
        { op: '>=', version: partialFloor(lower) },
        { op: '<=', version: isComplete(upper) ? partialFloor(upper) : incrementPartial(upper) },
      ]
    }
    const tokens = group.split(/\s+/).filter(Boolean)
    const comparators = []
    for (const token of tokens) {
      const match = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(token)
      if (!match) fail('ADVISORY_RANGE_INVALID', `invalid comparator: ${token}`)
      comparators.push(...comparatorsForToken(match[1] ?? '', match[2] ?? ''))
    }
    return comparators
  })
  const predicate = (input) => {
    const parsed = typeof input === 'string' ? parseSemver(input) : input
    if (!parsed) return false
    return compiled.some((comparators) =>
      comparators.every((comparator) => {
        if (comparator.op === 'always') return true
        const cmp = compareSemver(parsed, comparator.version)
        if (comparator.op === '>=') return cmp >= 0
        if (comparator.op === '>') return cmp > 0
        if (comparator.op === '<=') return cmp <= 0
        if (comparator.op === '<') return cmp < 0
        return cmp === 0
      })
    )
  }
  RANGE_CACHE.set(range, predicate)
  return predicate
}

export function semverSatisfies(candidate, range) {
  return compileSemverRange(range)(candidate)
}

/* --------------------------------------------------------------- evaluation */

function normalizeDigests(input) {
  if (!input) return []
  const values = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\s,]+/)
      : typeof input === 'object'
        ? Object.values(input)
        : []
  return [
    ...new Set(
      values
        .filter((value) => typeof value === 'string')
        .map((value) => value.trim().toLowerCase())
        .filter((value) => DIGEST.test(value))
    ),
  ]
}

/**
 * Advisories that actually affect this installation. Version and digest
 * selectors are ANDed when both are present, so a digest-targeted advisory can
 * describe one bad build of an otherwise-fixed version.
 */
export function evaluateAdvisories(
  feed,
  { version: installedVersion = undefined, digests = [] } = {}
) {
  const parsedVersion = parseSemver(installedVersion ?? '')
  const installedDigests = normalizeDigests(digests)
  const installed = new Set(installedDigests)
  return feed.advisories
    .filter((advisory) => {
      const versionMatches =
        advisory.affects === '*' ||
        (parsedVersion !== null && semverSatisfies(parsedVersion, advisory.affects))
      if (!versionMatches) return false
      if (advisory.digests.length === 0) return true
      return advisory.digests.some((digest) => installed.has(digest))
    })
    .map((advisory) => {
      const matchedByDigest = advisory.digests.some((digest) => installed.has(digest))
      return {
        ...advisory,
        matchedBy:
          advisory.digests.length > 0 && matchedByDigest
            ? parsedVersion
              ? 'version+digest'
              : 'digest'
            : 'version',
      }
    })
}

export function normalizeAdvisoryDigests(input) {
  return normalizeDigests(input)
}

const ADVISORY_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const DEFAULT_MAX_REDIRECTS = 5
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

function normalizeAllowedHosts(allowedHosts) {
  if (allowedHosts === null || allowedHosts === undefined) return null
  if (!Array.isArray(allowedHosts)) throw new Error('allowedHosts must be an array of hostnames')
  const normalized = new Set()
  for (const host of allowedHosts) {
    if (typeof host !== 'string' || host.length === 0 || host.trim() !== host) {
      throw new Error('allowedHosts entries must be non-empty hostnames')
    }
    normalized.add(host.toLowerCase())
  }
  return normalized
}

function credentialFreeHttpsUrl(
  raw,
  base,
  initial,
  { allowLoopbackHttp = false, allowedHosts = null, label = 'advisory feed' } = {}
) {
  let url
  try {
    url = base === undefined ? new URL(raw) : new URL(raw, base)
  } catch {
    throw new Error(initial ? `${label} URL is invalid` : `${label} redirect target is invalid`)
  }
  // Loopback HTTP exists only for local updater drills whose URL contract
  // already permits it. It applies to the operator-supplied initial URL alone:
  // redirect targets are validated with initial=false and therefore remain
  // strictly HTTPS even when this exception is enabled.
  const loopbackHttpInitial =
    initial && allowLoopbackHttp && url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname)
  if (url.protocol !== 'https:' && !loopbackHttpInitial) {
    throw new Error(
      initial ? `${label} URL must use https` : `${label} redirected to a non-https URL`
    )
  }
  if (url.username || url.password) {
    throw new Error(
      initial
        ? `${label} URL must not embed credentials`
        : `${label} redirect target must not embed credentials`
    )
  }
  if (allowedHosts && !allowedHosts.has(url.hostname)) {
    throw new Error(
      initial
        ? `${label} URL host is not on the host allowlist`
        : `${label} redirect target host is not on the host allowlist`
    )
  }
  return url.toString()
}

async function cancelResponseBody(response) {
  const body = response.body
  if (body && typeof body.cancel === 'function') await body.cancel().catch(() => undefined)
}

export async function fetchWithValidatedHttpsRedirects(
  fetchImpl,
  feedUrl,
  init = {},
  {
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    allowedHosts = null,
    allowLoopbackHttp = false,
    label = 'advisory feed',
  } = {}
) {
  if (typeof fetchImpl !== 'function') throw new Error('a fetch implementation is required')
  if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0) {
    throw new Error('maxRedirects must be a non-negative integer')
  }
  const hostAllowlist = normalizeAllowedHosts(allowedHosts)
  const validation = { allowLoopbackHttp, allowedHosts: hostAllowlist, label }
  let url = credentialFreeHttpsUrl(feedUrl, undefined, true, validation)
  for (let redirects = 0; ; redirects++) {
    const response = await fetchImpl(url, { ...init, redirect: 'manual' })
    if (!ADVISORY_REDIRECT_STATUSES.has(response.status)) {
      // A compliant manual redirect response still carries the URL we just
      // validated. If a non-compliant implementation followed a redirect on
      // its own, a different final URL is visible here and must pass the same
      // redirect-target checks before its content is trusted.
      if (response.url && response.url !== url) {
        credentialFreeHttpsUrl(response.url, undefined, false, validation)
      }
      return response
    }
    await cancelResponseBody(response)
    if (redirects >= maxRedirects) throw new Error(`${label} exceeded the redirect limit`)
    const location = response.headers?.get?.('location')
    if (!location) throw new Error(`${label} redirect is missing a location`)
    url = credentialFreeHttpsUrl(location, url, false, validation)
  }
}
