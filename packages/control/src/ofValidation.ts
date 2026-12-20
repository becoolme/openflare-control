/**
 * Field-level validators mirroring `snapshot-protocol`'s `compute_desired.rs`
 * `validate()` rules. The control plane validates every value BEFORE it is
 * signed so an invalid desired snapshot can never be produced; the Rust side
 * re-validates everything again on receipt (fail closed at both ends).
 */
import { z } from 'zod'
import { OfControlError } from './errors.js'
import { routeLabelMatchesPolicy, type RouteBasePolicy } from './ofRouteBasePolicy.js'
import { WORKER_BINDING_NAME_MAX_LEN } from './bindingName.js'

// Bounds — identical to compute_desired.rs constants.
export const OF_MAX_TENANTS = 512
export const OF_MAX_WORKERS_PER_TENANT = 256
export const OF_MAX_BINDINGS_PER_WORKER = 64
export const OF_MAX_ROUTES_PER_WORKER = 64
export const OF_MAX_CRONS_PER_WORKER = 32
export const OF_MAX_COMPAT_FLAGS = 32
/** Bound for one `{"type":"json"}` literal binding (typed `[vars]`,
 * `[version_metadata]`) — same order as Cloudflare's value bound. */
export const OF_MAX_JSON_BINDING_BYTES = 16 * 1024
/** Array/object nesting bound for one `{"type":"json"}` literal binding.
 * The runtime parses the value with serde_json, whose recursion limit is 128
 * levels; this keeps a wide margin below it. */
export const OF_MAX_JSON_BINDING_DEPTH = 64
/** Deepest nesting the runtime parser itself accepts (serde_json fails at
 * 128 levels). Publication uses this bound so values stored before the
 * intake bound existed keep serving. */
export const OF_RUNTIME_JSON_BINDING_DEPTH = 127
/** Cloudflare-compatible per-Worker environment budget: text vars, JSON
 * vars and secrets share one namespace. The count prevents unbounded
 * render-inputs fanout even when every individual request body is small. */
export const OF_MAX_WORKER_ENV_ENTRIES = 128
/** Cloudflare-compatible byte bound for one text var or secret value. */
export const OF_MAX_WORKER_ENV_VALUE_BYTES = 5 * 1024
export const OF_MAX_IDENTIFIER_LEN = 128
export const OF_MAX_REF_LEN = 256
export const OF_MAX_WORKER_NAME_LEN = 63
export const OF_MAX_BINDING_NAME_LEN = WORKER_BINDING_NAME_MAX_LEN
export const OF_MAX_HOSTNAME_LEN = 253

/** workerd exposes one env slot per Secrets Store secret name inside each Worker. */
export function assertSecretsStoreBindings(
  bindings: readonly {
    type?: string
    storeId?: unknown
    secretName?: unknown
  }[]
): void {
  const stores = new Map<string, string>()
  for (const item of bindings) {
    if (
      item.type !== 'SECRETS_STORE' ||
      typeof item.secretName !== 'string' ||
      typeof item.storeId !== 'string'
    )
      continue
    const previous = stores.get(item.secretName)
    if (previous !== undefined && previous !== item.storeId)
      throw new OfControlError(
        422,
        `Secret "${item.secretName}" is bound from both "${previous}" and "${item.storeId}" in this Worker`,
        'OF_SECRETS_STORE_NAME_CONFLICT'
      )
    stores.set(item.secretName, item.storeId)
  }
}

/** Why a value cannot be a `{"type":"json"}` literal binding. */
export type OfJsonBindingIssue =
  'not-json' | 'non-finite' | 'too-deep' | 'lone-surrogate' | 'too-large'

export type OfJsonBindingCheck =
  | { readonly ok: true; readonly encoded: string }
  | { readonly ok: false; readonly issue: OfJsonBindingIssue }

// With the `u` flag a surrogate range matches only unpaired code units:
// a valid pair is one code point outside the range.
const LONE_SURROGATE = /[\uD800-\uDFFF]/u

function jsonBindingIssue(
  value: unknown,
  depth: number,
  maxDepth: number
): OfJsonBindingIssue | null {
  if (value === null || typeof value === 'boolean') return null
  if (typeof value === 'number') return Number.isFinite(value) ? null : 'non-finite'
  if (typeof value === 'string') return LONE_SURROGATE.test(value) ? 'lone-surrogate' : null
  if (typeof value !== 'object') return 'not-json'
  if (depth >= maxDepth) return 'too-deep'
  if (Array.isArray(value)) {
    for (const item of value) {
      const issue = jsonBindingIssue(item, depth + 1, maxDepth)
      if (issue) return issue
    }
    return null
  }
  for (const [key, item] of Object.entries(value)) {
    if (LONE_SURROGATE.test(key)) return 'lone-surrogate'
    const issue = jsonBindingIssue(item, depth + 1, maxDepth)
    if (issue) return issue
  }
  return null
}

/**
 * Validate one typed variable value and return the JSON text the cell will
 * receive. Mirrors the runtime parser's limits so a value it would refuse is
 * caught before it is stored: finite numbers only, at most
 * `OF_MAX_JSON_BINDING_DEPTH` nested arrays/objects, well-formed UTF-16 in
 * every key and string (JSON.stringify escapes a lone surrogate as `\ud800`,
 * which serde_json rejects), and `OF_MAX_JSON_BINDING_BYTES` of UTF-8.
 * The depth walk runs first so the encoder never sees unbounded nesting.
 * `maxDepth` defaults to the intake bound; publication passes
 * `OF_RUNTIME_JSON_BINDING_DEPTH`.
 */
export function checkOfJsonBindingValue(
  value: unknown,
  maxDepth: number = OF_MAX_JSON_BINDING_DEPTH
): OfJsonBindingCheck {
  const issue = jsonBindingIssue(value, 0, maxDepth)
  if (issue) return { ok: false, issue }
  const encoded = JSON.stringify(value)
  if (encoded === undefined) return { ok: false, issue: 'not-json' }
  if (Buffer.byteLength(encoded, 'utf8') > OF_MAX_JSON_BINDING_BYTES)
    return { ok: false, issue: 'too-large' }
  return { ok: true, encoded }
}

/**
 * R2M: shape of a Cloudflare R2 bucket name (3-63 chars, lowercase
 * letters/digits/hyphens, alphanumeric at both ends). A migrated
 * wrangler config keeps `bucket_name = "<cf bucket>"`; the storage
 * registry keys the bucket by that name (`cf-<name>`), so workers that
 * declare the same bucket share it as on Cloudflare (see
 * `resolveBindingStorage`). Every OF bucket storageId starts with `of-`, so a
 * name with that prefix is never treated as a Cloudflare name: a claim
 * on another team's platform bucket keeps failing closed.
 */
export function isCloudflareR2BucketName(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name) && !name.startsWith('of-')
}
export const OF_MAX_COMPAT_FLAG_LEN = 64
export const OF_MAX_CRON_EXPR_LEN = 128
export const OF_MIN_CPU_MS = 1
export const OF_MAX_CPU_MS = 300_000
export const OF_MIN_MEMORY_MB = 1
export const OF_MAX_MEMORY_MB = 4096
/** RV-R55: per-tenant effective committed memory — a tenant runs in ONE
 * workerd process whose RSS is capped by of-host `[limits] maxRssBytes`
 * (512 MiB), so its summed worker `memoryMb` never counts above this. */
export const OF_TENANT_MAX_COMMIT_MB = 512
/** RV-R55: default committed-memory budget per cell (sum of tenant effective
 * commits). Deliberately an OVERCOMMIT figure vs the 1 GiB of-host container
 * (quotas are ceilings, not usage); operators of a smaller host pass a lower
 * typed budget. Absent/invalid budget never means "unbounded" — see
 * resolveCellMemoryBudgetMb. */
export const OF_DEFAULT_CELL_MEMORY_BUDGET_MB = 32768
export const OF_MAX_CELL_MEMORY_BUDGET_MB = 1_048_576
export const OF_MAX_SUBREQUESTS = 10_000
// Matches snapshot-protocol MAX_OUTBOUND_CONNECTIONS — the pinned
// workerd itself rejects > 1000 at config load.
export const OF_MAX_OUTBOUND_CONNECTIONS = 1000

/** Identifier charset identical to the protocol's `valid_identifier`. */
export function validOfIdentifier(value: string, maxLen = OF_MAX_IDENTIFIER_LEN): boolean {
  return value.length > 0 && value.length <= maxLen && /^[A-Za-z0-9_.:-]+$/.test(value)
}

/** Lowercase DNS label without `--` (the `<worker>--<team>` separator). */
export function validOfWorkerName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= OF_MAX_WORKER_NAME_LEN &&
    /^[a-z0-9-]+$/.test(value) &&
    !value.startsWith('-') &&
    !value.endsWith('-') &&
    !value.includes('--')
  )
}

/** JS identifier for `env.<name>` bindings. */
export function validOfBindingName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= OF_MAX_BINDING_NAME_LEN &&
    /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value)
  )
}

/** Entrypoint-name prefixes reserved for platform-injected exports
 * (e.g. the `OfWaituntilProbe` drain probe). Reserved only as a whole
 * word — `offer` / `Office` stay available. Mirrors
 * `RESERVED_ENTRYPOINT_PREFIXES` / `is_reserved_entrypoint` in
 * snapshot-protocol. */
export const OF_RESERVED_ENTRYPOINT_PREFIXES = ['Of', 'of'] as const

/** Whether `value` starts with a reserved prefix not followed by a
 * lowercase ASCII letter. */
export function isOfReservedEntrypoint(value: string): boolean {
  return OF_RESERVED_ENTRYPOINT_PREFIXES.some(
    (p) => value.startsWith(p) && !/^[a-z]/.test(value.slice(p.length))
  )
}

/**
 * Named `WorkerEntrypoint` export a SERVICE binding targets. Same charset
 * and length as a binding name, never `default` (absent means the default
 * export), never a reserved platform prefix. Mirrors the protocol's
 * `valid_service_entrypoint`.
 */
export function validOfServiceEntrypoint(value: string): boolean {
  return validOfBindingName(value) && value !== 'default' && !isOfReservedEntrypoint(value)
}

/**
 * Back-compat re-export — the canonical schema lives in
 * `modules/workers/lib/bindingName.ts` under the runtime-neutral name
 * `workerBindingNameSchema` so shared route files never reference this
 * runtime's validator module (RV-R8 #0). It is the zod mirror of
 * `validOfBindingName` — the single write-path rule for var keys,
 * secret names and binding names (RV-R2 #1).
 */
export { workerBindingNameSchema as ofBindingNameSchema } from './bindingName.js'

/**
 * Per-worker write-path caps for locally stored vars and secrets (RV-R2 #1):
 * both land on the same env-binding surface that is already capped at deploy
 * by `OF_MAX_BINDINGS_PER_WORKER`, so writes are bounded to the same number.
 */
export const MAX_WORKER_VARS_PER_WORKER = OF_MAX_BINDINGS_PER_WORKER
export const MAX_WORKER_SECRETS_PER_WORKER = OF_MAX_BINDINGS_PER_WORKER

/** R2-style bucket name: lowercase DNS label, 3–63 chars. */
export function validOfBucketName(value: string): boolean {
  return (
    value.length >= 3 &&
    value.length <= 63 &&
    /^[a-z0-9-]+$/.test(value) &&
    !value.startsWith('-') &&
    !value.endsWith('-')
  )
}

/** Lowercase FQDN hostname — no wildcards, at least two labels, ASCII only.
 * Unicode/IDN input is rejected outright; callers must supply the A-label
 * (punycode `xn--` form) so a lookalike can never slip through. */
export function validOfHostname(value: string): boolean {
  if (value.length === 0 || value.length > OF_MAX_HOSTNAME_LEN) return false
  const labels = value.split('.')
  if (labels.length < 2) return false
  return labels.every(
    (label) =>
      label.length > 0 &&
      label.length <= 63 &&
      /^[a-z0-9-]+$/.test(label) &&
      !label.startsWith('-') &&
      !label.endsWith('-')
  )
}

/** Normalize + validate an operator-supplied hostname. Rejects uppercase
 * (normalized), Unicode (rejected — requires the caller-supplied A-label),
 * and surrounding whitespace; returns the canonical lowercase hostname. */
export function normalizeOfHostname(raw: string): string {
  const trimmed = raw.trim()
  if (/[^\x20-\x7e]/.test(trimmed)) {
    throw new OfControlError(400, 'Hostname must be ASCII (supply the punycode A-label form)')
  }
  const normalized = trimmed.toLowerCase()
  if (!validOfHostname(normalized)) {
    throw new OfControlError(400, 'Invalid hostname')
  }
  return normalized
}

export function isLowerHex(value: string, len = 64): boolean {
  return value.length === len && /^[0-9a-f]+$/.test(value)
}

const CRON_MONTH_NAMES = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
]
const CRON_DOW_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/** Standard 5-field cron expression: `minute hour day-of-month month
 * day-of-week`, supporting `*`, lists, ranges, steps and JAN–DEC / SUN–SAT
 * names plus the Cloudflare day modifiers (`L`/`LW`/`nW` in day-of-month,
 * `xL`/`x#n` in day-of-week). Day-of-week numbering is Cloudflare's
 * 1=Sunday..7=Saturday — mirrors `compute_desired.rs::valid_cron_expression`
 * exactly. */
export function validOfCronExpression(value: string): boolean {
  // RV-R69 #3: Rust measures BYTES and splits on ASCII whitespace only
  // (`split_ascii_whitespace`: space \t \n \f \r). Reject every non-ASCII
  // char outright (NBSP, U+3000, ...) so UTF-16 length == byte length and
  // `\s` Unicode splitting can never accept what Rust rejects. The value
  // is stored verbatim (validation is identical on both sides).
  if (value.length === 0 || value.length > OF_MAX_CRON_EXPR_LEN) return false
  for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) > 0x7f) return false
  const fields = value.split(/[ \t\n\f\r]+/).filter((f) => f.length > 0)
  if (fields.length !== 5) return false
  const spec: Array<[number, number, string[]]> = [
    [0, 59, []],
    [0, 23, []],
    [1, 31, []],
    [1, 12, CRON_MONTH_NAMES],
    [1, 7, CRON_DOW_NAMES],
  ]
  return fields.every((field, index) => {
    if (field.length === 0) return false
    if (index === 2) return validCronDomField(field)
    if (index === 4) return validCronDowField(field, CRON_DOW_NAMES)
    return field.split(',').every((part) => validCronPart(part, ...spec[index]!, false))
  })
}

/** Day-of-month field: plain cron parts plus the Cloudflare modifiers —
 * bare `L` (last day) and `LW` (last weekday), case-insensitive, and `nW`
 * (the weekday nearest day `n`, 1–31). */
function validCronDomField(field: string): boolean {
  return field.split(',').every((part) => {
    if (part.toLowerCase() === 'l' || part.toLowerCase() === 'lw') return true
    const day = stripAsciiModifier(part, 'W')
    if (day !== null) {
      if (!/^\d+$/.test(day)) return false
      const n = parseInt(day, 10)
      return n >= 1 && n <= 31
    }
    return validCronPart(part, 1, 31, [], false)
  })
}

/** Day-of-week field: plain cron parts plus `x#n` (the nth x-weekday,
 * n 1–5) and `xL` (the last x-weekday), where x is a day name or 1–7. */
function validCronDowField(field: string, names: string[]): boolean {
  return field.split(',').every((part) => {
    const hash = part.indexOf('#')
    if (hash >= 0) {
      const day = part.slice(0, hash)
      const occurrence = part.slice(hash + 1)
      if (!/^\d+$/.test(occurrence)) return false
      const n = parseInt(occurrence, 10)
      return validCronDowAtom(day, names) && n >= 1 && n <= 5
    }
    const day = stripAsciiModifier(part, 'L')
    if (day !== null) return validCronDowAtom(day, names)
    return validCronPart(part, 1, 7, names, true)
  })
}

function validCronDowAtom(value: string, names: string[]): boolean {
  if (names.some((n) => value.toLowerCase() === n)) return true
  if (!/^\d+$/.test(value)) return false
  const n = parseInt(value, 10)
  return n >= 1 && n <= 7
}

/** Strip exactly one trailing `modifier` (either case); null when absent. */
function stripAsciiModifier(value: string, modifier: string): string | null {
  if (value.endsWith(modifier) || value.endsWith(modifier.toLowerCase())) {
    return value.slice(0, -1)
  }
  return null
}

function validCronPart(
  part: string,
  min: number,
  max: number,
  names: string[],
  dow = false
): boolean {
  let base = part
  const slash = part.indexOf('/')
  if (slash >= 0) {
    const step = part.slice(slash + 1)
    base = part.slice(0, slash)
    if (step.length === 0 || step.includes('/')) return false
    if (!/^\d+$/.test(step)) return false
    const stepNum = parseInt(step, 10)
    if (stepNum < 1 || stepNum > max) return false
  }
  const atom = (value: string): boolean => {
    if (names.some((n) => value.toLowerCase() === n)) return true
    if (!/^\d+$/.test(value)) return false
    const n = parseInt(value, 10)
    return n >= min && n <= max
  }
  const atomValue = (value: string, rangeHi = false): number | null => {
    if (/^\d+$/.test(value)) {
      const n = parseInt(value, 10)
      if (n < min || n > max) return null
      // Numeric DOW atoms convert from Cloudflare's 1=Sunday..7=Saturday to
      // internal 0-based ordering; other fields order on the value itself.
      return dow ? n - 1 : n
    }
    const idx = names.indexOf(value.toLowerCase())
    if (idx < 0) return null
    // DOW range upper bound: name SUN reads as 7 (`FRI-SUN`). DOW names
    // otherwise order on their 0-based index; non-DOW names on idx + min.
    if (rangeHi && dow && idx === 0) return 7
    return dow ? idx : idx + min
  }
  const dash = base.indexOf('-')
  if (dash >= 0) {
    const lo = base.slice(0, dash)
    const hi = base.slice(dash + 1)
    if (lo.length === 0 || hi.length === 0 || !atom(lo) || !atom(hi)) return false
    const l = atomValue(lo)
    const h = atomValue(hi, true)
    return l !== null && h !== null && l <= h
  }
  return base === '*' || atom(base)
}

/** Strict `YYYY-MM-DD` (zero-padded, real calendar date). */
export function validOfCompatDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value
}

/** Compatibility-flag token (`[A-Za-z0-9_+.-]` ≤64). */
export function validOfCompatFlag(value: string): boolean {
  return (
    value.length > 0 && value.length <= OF_MAX_COMPAT_FLAG_LEN && /^[A-Za-z0-9_+.-]+$/.test(value)
  )
}

export const ofQuotaSchema = z
  .object({
    cpuMs: z.number().int().min(OF_MIN_CPU_MS).max(OF_MAX_CPU_MS),
    memoryMb: z.number().int().min(OF_MIN_MEMORY_MB).max(OF_MAX_MEMORY_MB),
    subrequests: z.number().int().min(0).max(OF_MAX_SUBREQUESTS),
    outboundConnections: z.number().int().min(0).max(OF_MAX_OUTBOUND_CONNECTIONS),
  })
  .strict()

export const OF_DEFAULT_QUOTAS = Object.freeze({
  cpuMs: 50,
  memoryMb: 128,
  subrequests: 50,
  outboundConnections: 16,
})

/**
 * Route-label blocklist for `of_runtime.routeBaseDomains` hostname claims.
 * Reserving obvious platform/infra labels prevents a tenant from squatting
 * names operators or customers would reasonably assume are ours.
 */
export const OF_ROUTE_LABEL_BLOCKLIST: ReadonlySet<string> = new Set([
  'www',
  'api',
  'admin',
  'dashboard',
  'console',
  'panel',
  'app',
  'mail',
  'smtp',
  'status',
  'cdn',
  'static',
  'assets',
  'media',
  'docs',
  'help',
  'support',
  'billing',
  'pay',
  'shop',
  'store',
  'blog',
  'forum',
  'wiki',
  'news',
  'dev',
  'staging',
  'prod',
  'production',
  'test',
  'demo',
  'beta',
  'canary',
  'internal',
  'intranet',
  'vpn',
  'ssh',
  'ftp',
  'git',
  'ci',
  'registry',
  'login',
  'auth',
  'oauth',
  'sso',
  'account',
  'accounts',
  'signup',
  'register',
  'metrics',
  'monitor',
  'grafana',
  'kibana',
  'logs',
  'log',
  'trace',
  'tracing',
  'db',
  'database',
  'sql',
  'redis',
  'cache',
  'queue',
  'backup',
  'backups',
  'download',
  'downloads',
  'upload',
  'uploads',
  'files',
  'storage',
  'img',
  'images',
  'video',
  'videos',
  'ns1',
  'ns2',
  'mx',
  'localhost',
  'root',
  'system',
  'kernel',
  'postmaster',
  'webmaster',
  'hostmaster',
  'abuse',
  'noc',
  'security',
  'openflare',
  'of',
  'wdl',
  'gateway',
  'proxy',
  'egress',
  'cell',
  'worker',
  'workers',
])

/**
 * Enforce the MVP route policy: `normalized` must be exactly
 * `<single-label>.<baseDomain>` for some configured base domain.
 *  - empty base list            → reject everything (fail closed)
 *  - the bare base domain       → rejected (it is the platform's own name)
 *  - deeper subdomains          → rejected (only one tenant label allowed)
 *  - blocklisted label          → rejected
 * All rejections are typed 403 `OF_HOSTNAME_NOT_ALLOWED`. The caller must
 * pass an already-normalized lowercase hostname (`normalizeOfHostname`).
 */
export function assertOfRouteHostnameAllowed(
  normalized: string,
  routeBases: ReadonlyArray<string | RouteBasePolicy>
): void {
  const denied = (detail: string) =>
    new OfControlError(403, `OF route hostname not allowed: ${detail}`, 'OF_HOSTNAME_NOT_ALLOWED')

  if (routeBases.length === 0) {
    throw denied('no route base domains configured')
  }
  const policies: RouteBasePolicy[] = routeBases.map((b) =>
    typeof b === 'string' ? { domain: b } : b
  )
  const labels = normalized.split('.')
  // Longest-suffix match (T9/M7): pick the configured base covering the
  // MOST labels so `x.apps.example.com` under bases
  // [example.com, apps.example.com] is judged against apps.example.com —
  // not rejected by the shorter first match. Any configured base itself
  // is never claimable (it is the platform's own name).
  let matched: { policy: RouteBasePolicy; labelCount: number } | null = null
  for (const policy of policies) {
    const baseLabels = policy.domain.split('.')
    if (normalized === policy.domain) {
      throw denied('the route base domain itself cannot be claimed')
    }
    if (
      labels.length > baseLabels.length &&
      labels.slice(-baseLabels.length).join('.') === policy.domain
    ) {
      if (!matched || baseLabels.length > matched.labelCount) {
        matched = { policy, labelCount: baseLabels.length }
      }
    }
  }
  if (!matched) {
    throw denied('hostname must be <label>.<baseDomain> under a configured route base domain')
  }
  if (labels.length !== matched.labelCount + 1) {
    throw denied('only a single label under the base domain is allowed')
  }
  const label = labels[0]!
  if (OF_ROUTE_LABEL_BLOCKLIST.has(label) || label.startsWith('_')) {
    throw denied(`label '${label}' is reserved`)
  }
  if (!routeLabelMatchesPolicy(label, matched.policy)) {
    throw denied(
      matched.policy.labelPrefix
        ? `label must match ${matched.policy.labelPrefix}<name> under ${matched.policy.domain}`
        : `label '${label}' is invalid`
    )
  }
}

/** Matches the locked snapshot protocol's `valid_email` and CLI translation. */
export function validOfEmailAddress(address: string): boolean {
  const at = address.indexOf('@')
  return (
    at > 0 &&
    at <= 64 &&
    address.length <= 254 &&
    address.slice(at + 1).includes('.') &&
    !/[^A-Za-z0-9@._+%-]/.test(address)
  )
}

/** Digest-pinned container image reference, mirroring the runtime validator. */
export function validContainerImageReference(value: string): boolean {
  if (
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > 512 ||
    value.includes('://') ||
    [...value].some((ch) => {
      const c = ch.charCodeAt(0)
      return c <= 0x20 || c === 0x7f || ch === '"' || ch === '\\'
    })
  ) {
    return false
  }
  const parts = value.split('@')
  if (parts.length !== 2 || parts[0]!.length === 0) return false
  return /^sha256:[0-9a-f]{64}$/.test(parts[1]!)
}

/** Display name of a container image, mirroring the runtime validator. */
export function validContainerImageName(value: string): boolean {
  return (
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 128 &&
    [...value].every((ch) => {
      const c = ch.charCodeAt(0)
      return c >= 0x20 && c !== 0x7f
    })
  )
}
