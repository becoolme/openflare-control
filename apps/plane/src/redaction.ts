/**
 * The plane's secret redaction for text and structured data that leaves it
 * through an operator-visible channel: audit-log details (audit.ts
 * `sanitizeDetails`), notification bodies and webhook payloads, error
 * strings. Two complementary layers:
 *
 *  - known-secret masking: exact secrets the caller knows about (worker
 *    secrets, backup keys, a channel's own signing secret, SMTP password) are
 *    replaced in their raw, URL-encoded, JSON-escaped and base64 forms, and a
 *    multiline secret is also masked line by line;
 *  - pattern masking: credential shapes that are dangerous regardless of
 *    origin (URL userinfo, OpenFlare `ofk_/ofm_/ofp_/ofs_/ofw_` tokens, GitHub tokens,
 *    JWTs, Bearer/Basic headers, PEM private keys, AWS access key ids).
 *
 * `sanitizeJson` walks a JSON value: values under credential-named keys
 * (`isSensitiveKey`) are replaced wholesale, strings go through a caller
 * chosen string policy, and depth / fan-out / string length are bounded. The
 * audit log drops any credential-shaped string outright
 * (`looksLikeCredential`); notifications (`redactJson`) mask in place so the
 * surrounding text stays readable.
 *
 * The runners ship as their own images and use the shared JavaScript runner
 * redactor in packages/runner-core/src/redaction.mjs.
 */

export const REDACTED = '[redacted]'

/** Exact secrets shorter than this are ignored: masking "abc" everywhere
 *  would mangle ordinary text without protecting anything real. */
const MIN_SECRET_LENGTH = 6

function base64Forms(secret: string): string[] {
  const out = new Set<string>()
  const buf = Buffer.from(secret, 'utf8')
  const std = buf.toString('base64')
  out.add(std)
  out.add(std.replace(/=+$/, ''))
  out.add(buf.toString('base64url'))
  // Offset-stable core: the same secret embedded at another byte offset in a
  // larger base64 blob still produces these characters (whole 3-byte groups).
  for (let offset = 0; offset < 3; offset++) {
    const core = Buffer.concat([Buffer.alloc(offset), buf]).toString('base64')
    const skip = Math.ceil((offset * 4) / 3) + 1
    const trimmed = core.slice(skip, core.length - 4)
    if (trimmed.length >= 12) out.add(trimmed)
  }
  return [...out].filter((form) => form.length >= MIN_SECRET_LENGTH && form !== secret)
}

/** Every representation of a known secret that should be masked. */
export function secretForms(secret: string): string[] {
  const value = secret.trim()
  if (value.length < MIN_SECRET_LENGTH) return []
  const forms = new Set<string>([value])
  const encoded = encodeURIComponent(value)
  if (encoded !== value) forms.add(encoded)
  const jsonEscaped = JSON.stringify(value).slice(1, -1)
  if (jsonEscaped !== value) forms.add(jsonEscaped)
  for (const form of base64Forms(value)) forms.add(form)
  if (value.includes('\n')) {
    for (const line of value.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.length >= 16) forms.add(trimmed)
    }
  }
  return [...forms]
}

const PATTERNS: ReadonlyArray<[RegExp, string]> = [
  // Private keys first: the body spans lines and contains base64.
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    '[redacted-private-key]',
  ],
  // scheme://user:pass@host — keep the scheme and host for debuggability.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:'"<>]+(?::[^\s/@'"<>]*)?@/gi, '$1[redacted]@'],
  [/\bof[kmpsw]_[0-9a-f]{16,}\b/g, '[redacted-openflare-token]'],
  [/\bwhsec_[A-Za-z0-9_-]{16,}\b/g, '[redacted-webhook-secret]'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, '[redacted-github-token]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[redacted-github-token]'],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted-jwt]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted-aws-key-id]'],
  [/\b(bearer\s+)[^\s,;'"]+/gi, `$1${REDACTED}`],
  // Header-cased, base64-looking (a digit, +/=, or mixed case): "Basic
  // authentication" is prose, "Basic dXNlcjpwYXNz" is a credential.
  [/\b(Basic\s+)(?=[A-Za-z0-9+/=]*(?:[0-9+/=]|[a-z][A-Z]))[A-Za-z0-9+/=]{8,}/g, `$1${REDACTED}`],
  // key=value / "key": "value" pairs whose key names a credential.
  [
    /\b((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?)[^\s"',;&]{4,}/gi,
    `$1${REDACTED}`,
  ],
]

export class Redactor {
  private readonly forms: string[]

  constructor(secrets: Iterable<string | null | undefined> = []) {
    const all = new Set<string>()
    for (const secret of secrets) {
      if (typeof secret !== 'string') continue
      for (const form of secretForms(secret)) all.add(form)
    }
    // Longest first so a secret containing another one is masked whole.
    this.forms = [...all].sort((a, b) => b.length - a.length)
  }

  redact(input: unknown): string {
    let out = String(input ?? '')
    for (const form of this.forms) out = out.split(form).join(REDACTED)
    for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement)
    return out
  }
}

export function redactText(
  input: unknown,
  secrets: Iterable<string | null | undefined> = []
): string {
  return new Redactor(secrets).redact(input)
}

/** True when `text` contains any credential shape from the pattern layer. */
export function looksLikeCredential(text: string): boolean {
  return PATTERNS.some(([pattern]) => {
    pattern.lastIndex = 0
    const hit = pattern.test(text)
    pattern.lastIndex = 0
    return hit
  })
}

const SENSITIVE_KEY =
  /(password|passwd|secret|token|credential|private_?key|access_?key|authorization|cookie|api_?key|verifier|signature|^value$|^code$)/i
// Names that merely *refer* to a credential (tokenId, secretKeys, credentialRef…).
const IDENTIFIER_KEY = /(id|ids|ref|refs|name|names|keys|kind|count|hash|prefix|label)$/i

/** Key names whose values are credentials. Identifier-shaped keys
 *  (`tokenId`, `secretKeys`, `credentialRef`…) name a credential, not carry
 *  one, and stay. */
export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key) && !IDENTIFIER_KEY.test(key)
}

export interface SanitizeLimits {
  maxDepth: number
  maxEntries: number
  maxString: number
}

export interface SanitizeJsonOptions extends SanitizeLimits {
  /** Applied to every string before truncation. */
  redactString: (text: string) => string
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…[truncated]` : text
}

function walk(value: unknown, options: SanitizeJsonOptions, depth: number): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'string') return truncate(options.redactString(value), options.maxString)
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (depth >= options.maxDepth) return '[truncated]'
  if (Array.isArray(value)) {
    const items = value.slice(0, options.maxEntries).map((item) => walk(item, options, depth + 1))
    if (value.length > options.maxEntries) items.push(`[${value.length - options.maxEntries} more]`)
    return items
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue
      if (count++ >= options.maxEntries) break
      out[key.slice(0, 64)] =
        isSensitiveKey(key) && entry !== null && entry !== ''
          ? REDACTED
          : walk(entry, options, depth + 1)
    }
    return out
  }
  return null
}

/**
 * Bounded, secret-free copy of a JSON-ish value: credential-named keys are
 * replaced wholesale, strings pass `options.redactString` and are truncated,
 * nesting and fan-out are capped. Callers apply their own total-size policy.
 */
export function sanitizeJson(value: unknown, options: SanitizeJsonOptions): unknown {
  return walk(value, options, 0)
}

export const NOTIFICATION_LIMITS: SanitizeLimits & { maxBytes: number } = {
  maxDepth: 5,
  maxEntries: 50,
  maxString: 2048,
  maxBytes: 16 * 1024,
}

/**
 * Notification flavor: strings are pattern- and known-secret masked in place,
 * and an oversized result is re-walked with tighter bounds rather than cut
 * mid-token, so a runaway error message cannot balloon a delivery.
 */
export function redactJson(
  value: unknown,
  secrets: Iterable<string | null | undefined> = []
): unknown {
  const redactor = new Redactor(secrets)
  const redactString = (text: string): string => redactor.redact(text)
  const out = sanitizeJson(value, { ...NOTIFICATION_LIMITS, redactString })
  if (Buffer.byteLength(JSON.stringify(out) ?? '', 'utf8') <= NOTIFICATION_LIMITS.maxBytes) {
    return out
  }
  return sanitizeJson(value, { maxString: 256, maxEntries: 20, maxDepth: 3, redactString })
}
