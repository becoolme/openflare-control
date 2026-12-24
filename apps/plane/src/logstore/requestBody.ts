import type { RequestBodyMode } from './types.js'

/**
 * `meta.requestBody` ingest handling: shape validation, size caps and a
 * defence-in-depth masking re-run.
 *
 * The runtime masks bodies on the host before a record leaves the worker
 * (opt-in capture, `PLANE_LOGS_REQUEST_BODY` honoured per worker), but the
 * plane never trusts that: every captured body is re-masked here with the
 * same key/pattern rules before it is stored, so a planted secret is caught
 * even if the runtime (or a forged carrier record) did not mask it. Unknown
 * shapes are rejected outright (the field is dropped, never stored), and a
 * remask failure drops the body with `reason: "mask_error"` — fail closed.
 *
 * Counts returned by the remask pass only count values this pass actually
 * changed, so they merge with the runtime's `masked` counts without double
 * counting values the runtime already redacted.
 */

/** Hard upper bound for a stored request body, matching the runtime cap. */
export const REQUEST_BODY_HARD_MAX_BYTES = 16_384

const REQUEST_BODY_KEYS = new Set([
  'contentType',
  'size',
  'truncated',
  'captured',
  'reason',
  'masked',
  'body',
])

export const REQUEST_BODY_REASONS = new Set([
  'disabled',
  'too_large',
  'unsupported_content_type',
  'mask_error',
  'read_error',
  'read_timeout',
])

const MASK_KINDS = new Set([
  'key',
  'pem',
  'jwt',
  'bearer',
  'aws_key',
  'github_key',
  'stripe_key',
  'slack_key',
  'sk_key',
  'card',
  'email',
  'phone',
  'high_entropy',
])

export interface StoredRequestBody {
  contentType: string | null
  size: number | null
  truncated: boolean
  captured: boolean
  reason?: string
  masked?: Record<string, number>
  body?: string
}

// Key-name matching is case/separator-insensitive: a key matches when any
// alphanumeric segment (camelCase split, non-alphanumerics dropped) is
// sensitive, or when the joined segments are. Keep this set in step with the
// runtime capture module (`of-config/src/request_body.rs`).
const SENSITIVE_KEYS = new Set([
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authorization',
  'auth',
  'apikey',
  'accesskey',
  'clientsecret',
  'privatekey',
  'cookie',
  'session',
  'sessionid',
  'csrf',
  'otp',
  'pin',
  'card',
  'cardnumber',
  'cc',
  'cvv',
  'cvc',
  'ssn',
  'iban',
])

export function isSensitiveKey(key: unknown): boolean {
  if (typeof key !== 'string') return false
  const segs = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  if (!segs.length) return false
  for (const seg of segs) if (SENSITIVE_KEYS.has(seg)) return true
  return SENSITIVE_KEYS.has(segs.join(''))
}

const MAX_DEPTH = 64

function bump(counts: Record<string, number>, kind: string): void {
  counts[kind] = (counts[kind] ?? 0) + 1
}

function luhn(digits: string): boolean {
  let sum = 0
  let dbl = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48
    if (dbl) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    dbl = !dbl
  }
  return digits.length > 0 && sum % 10 === 0
}

function entropy(s: string): number {
  const freq = new Map<string, number>()
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1)
  let e = 0
  for (const n of freq.values()) {
    const p = n / s.length
    e -= p * Math.log2(p)
  }
  return e
}

function replaceAll(
  out: string,
  re: RegExp,
  kind: string,
  counts: Record<string, number>,
  make?: (m: string) => string
): string {
  return out.replace(re, (m) => {
    const r = make ? make(m) : `[REDACTED:${kind}]`
    if (r !== m) bump(counts, kind)
    return r
  })
}

// A value that is only redaction markers (an earlier pass already replaced
// it) is left alone so its kind stays visible and is not double counted.
function alreadyMasked(v: string): boolean {
  return v.replace(/\[REDACTED(?::[a-z_]+)?\]/g, '').replace(/["'\s]/g, '') === ''
}

// End index of the value starting at i: a quoted string up to its closing
// unescaped quote, a {...} / [...] group up to its balanced close (strings
// inside skipped), or a bare scalar up to the first stop character.
function valueEnd(text: string, i: number, stop: RegExp): number {
  const n = text.length
  const c = text.charAt(i)
  if (c === '"' || c === "'") {
    let j = i + 1
    while (j < n) {
      const d = text.charAt(j)
      if (d === '\\') {
        j += 2
        continue
      }
      if (d === c) return j + 1
      j += 1
    }
    return n
  }
  if (c === '{' || c === '[') {
    let depth = 0
    let j = i
    while (j < n) {
      const d = text.charAt(j)
      if (d === '"') {
        j += 1
        while (j < n && text.charAt(j) !== '"') j += text.charAt(j) === '\\' ? 2 : 1
      } else if (d === '{' || d === '[') {
        depth += 1
      } else if (d === '}' || d === ']') {
        depth -= 1
        if (depth === 0) return j + 1
      }
      j += 1
    }
    return n
  }
  let j = i
  while (j < n && !stop.test(text.charAt(j))) j += 1
  return j
}

function redactAt(
  text: string,
  valueStart: number,
  valueEndIndex: number,
  counts: Record<string, number>
): string | null {
  const v = text.slice(valueStart, valueEndIndex)
  if (v === '' || alreadyMasked(v)) return null
  bump(counts, 'key')
  const q = v.charAt(0)
  return q === '"' || q === "'" ? q + '[REDACTED]' + q : '[REDACTED]'
}

// JSON-shaped `"key": value` pairs in text that was not parsed structurally.
function maskJsonKeys(text: string, counts: Record<string, number>): string {
  const strRe = /"((?:[^"\\]|\\[\s\S])*)("?)/g
  const colonRe = /\s*:\s*/y
  let out = ''
  let last = 0
  let m: RegExpExecArray | null
  while ((m = strRe.exec(text)) !== null) {
    if (m[2] !== '"') break
    colonRe.lastIndex = strRe.lastIndex
    const c = colonRe.exec(text)
    if (!c) continue
    let key = m[1]!
    try {
      key = JSON.parse('"' + m[1] + '"') as string
    } catch {
      // ignore: an unparsable escaped key keeps its raw text for matching
    }
    if (!isSensitiveKey(key)) continue
    const valueStart = colonRe.lastIndex
    const end = valueEnd(text, valueStart, /[,}\]\r\n]/)
    const r = redactAt(text, valueStart, end, counts)
    strRe.lastIndex = Math.max(end, valueStart)
    if (r === null) continue
    out += text.slice(last, valueStart) + r
    last = end
  }
  return last === 0 ? text : out + text.slice(last)
}

// Free-text `key=value` and `key: value` pairs.
function maskPairs(text: string, counts: Record<string, number>): string {
  const re = /(?<![A-Za-z0-9_])["']?([A-Za-z0-9_.-]{1,128})["']?[ \t]*([:=])[ \t]*/g
  let out = ''
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (!isSensitiveKey(m[1])) continue
    const valueStart = re.lastIndex
    const stop = m[2] === '=' ? /[&\s;,"}\]]/ : /[\r\n,}\]"]/
    const end = valueEnd(text, valueStart, stop)
    const r = redactAt(text, valueStart, end, counts)
    re.lastIndex = Math.max(end, valueStart)
    if (r === null) continue
    out += text.slice(last, valueStart) + r
    last = end
  }
  return last === 0 ? text : out + text.slice(last)
}

function maskText(text: string, counts: Record<string, number>): string {
  let out = text
  out = replaceAll(
    out,
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    'pem',
    counts
  )
  out = replaceAll(out, /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g, 'pem', counts)
  out = replaceAll(
    out,
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g,
    'jwt',
    counts
  )
  out = replaceAll(
    out,
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?$/g,
    'jwt',
    counts
  )
  out = replaceAll(out, /(?<![A-Za-z0-9])Bearer[ \t]+[A-Za-z0-9._~+\-/]+=*/gi, 'bearer', counts)
  out = replaceAll(
    out,
    /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
    'aws_key',
    counts
  )
  out = replaceAll(
    out,
    /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})(?![A-Za-z0-9_])/g,
    'github_key',
    counts
  )
  out = replaceAll(
    out,
    /(?<![A-Za-z0-9_])(?:sk|rk)_live_[A-Za-z0-9]{10,}(?![A-Za-z0-9_])/g,
    'stripe_key',
    counts
  )
  out = replaceAll(out, /(?<![A-Za-z0-9_])xox[bpras]-[A-Za-z0-9-]{10,}/g, 'slack_key', counts)
  out = replaceAll(out, /(?<![A-Za-z0-9_])sk-(?:ant-)?[A-Za-z0-9_-]{20,}/g, 'sk_key', counts)
  out = replaceAll(out, /(?<![0-9])[0-9](?:[ -]?[0-9]){12,18}(?![0-9])/g, 'card', counts, (m) => {
    const digits = m.replace(/[^0-9]/g, '')
    return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? '[REDACTED:card]' : m
  })
  out = replaceAll(
    out,
    /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g,
    'email',
    counts,
    (m) => m.charAt(0) + '***@' + m.slice(m.indexOf('@') + 1)
  )
  out = replaceAll(
    out,
    /(?:\+\d{1,3}[ .-]?\(?\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}|\(\d{3}\)[ .-]?\d{3}[ .-]?\d{4}|\d{3}([ .-])\d{3}\1\d{4})/g,
    'phone',
    counts,
    (m) => {
      let digitsFromEnd = 0
      let res = ''
      for (let i = m.length - 1; i >= 0; i--) {
        const ch = m[i]!
        if (ch >= '0' && ch <= '9') {
          res = (digitsFromEnd < 2 ? ch : '*') + res
          digitsFromEnd += 1
        } else {
          res = ch + res
        }
      }
      return res
    }
  )
  out = replaceAll(out, /[A-Za-z0-9_+/-]{32,}={0,2}/g, 'high_entropy', counts, (m) => {
    const tok = m.replace(/=+$/, '')
    if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(tok))
      return m
    if (/^[0-9]+$/.test(tok)) return m
    let classes = 0
    if (/[a-z]/.test(tok)) classes += 1
    if (/[A-Z]/.test(tok)) classes += 1
    if (/[0-9]/.test(tok)) classes += 1
    if (classes < 2) return m
    if (new Set(tok).size < 8) return m
    const hexOnly = /^[0-9a-fA-F]+$/.test(tok)
    const threshold = hexOnly ? 3.7 : 4.3
    return entropy(tok) >= threshold ? '[REDACTED:high_entropy]' : m
  })
  out = maskJsonKeys(out, counts)
  out = maskPairs(out, counts)
  return out
}

function maskValue(v: unknown, counts: Record<string, number>, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new Error('mask depth exceeded')
  if (typeof v === 'string') return maskText(v, counts)
  if (Array.isArray(v)) return v.map((item) => maskValue(item, counts, depth + 1))
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as Record<string, unknown>)) {
      const value = (v as Record<string, unknown>)[k]
      if (isSensitiveKey(k)) {
        // A value that is only redaction markers was already masked (and
        // counted) by the earlier pass; keep its kind visible.
        if (typeof value === 'string' && alreadyMasked(value)) {
          out[k] = value
        } else {
          bump(counts, 'key')
          out[k] = '[REDACTED]'
        }
      } else {
        out[k] = maskValue(value, counts, depth + 1)
      }
    }
    return out
  }
  return v
}

/**
 * Re-run the masking rules over a captured body. The returned counts only
 * cover values this pass changed, so callers can merge them with the
 * counts the runtime already reported.
 */
export function remaskRequestBody(
  text: string,
  contentType: string | null
): { body: string; masked: Record<string, number> } {
  const counts: Record<string, number> = {}
  const ct = contentType ?? ''
  if (ct === 'application/json' || ct.endsWith('+json')) {
    let parsed: unknown
    let ok: boolean
    try {
      parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
      ok = true
    } catch {
      // ignore: unparseable JSON falls through to the text masking pass
      ok = false
    }
    if (ok) return { body: JSON.stringify(maskValue(parsed, counts, 0)), masked: counts }
    return { body: maskText(text, counts), masked: counts }
  }
  if (ct === 'application/x-www-form-urlencoded') {
    const params = new URLSearchParams(text)
    const out = new URLSearchParams()
    for (const [k, v] of params) {
      if (isSensitiveKey(k)) {
        if (alreadyMasked(v)) {
          out.append(k, v)
        } else {
          bump(counts, 'key')
          out.append(k, '[REDACTED]')
        }
      } else {
        out.append(k, maskText(v, counts))
      }
    }
    return { body: out.toString().replaceAll('%5BREDACTED%5D', '[REDACTED]'), masked: counts }
  }
  return { body: maskText(text, counts), masked: counts }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * Validate one `meta.requestBody` value and return the record to store, or
 * `undefined` when the shape is unknown and must be rejected. Applies the
 * instance kill switch and the masking re-run for captured bodies.
 */
export function sanitizeRequestBody(
  input: unknown,
  mode: RequestBodyMode
): StoredRequestBody | undefined {
  if (!isPlainObject(input)) return undefined
  for (const key of Object.keys(input)) if (!REQUEST_BODY_KEYS.has(key)) return undefined

  let contentType: string | null = null
  if (input.contentType != null) {
    if (typeof input.contentType !== 'string' || input.contentType.length > 128) return undefined
    contentType = input.contentType
  }
  let size: number | null = null
  if (input.size != null) {
    if (typeof input.size !== 'number' || !Number.isSafeInteger(input.size) || input.size < 0)
      return undefined
    size = input.size
  }
  if (input.truncated !== undefined && typeof input.truncated !== 'boolean') return undefined
  if (typeof input.captured !== 'boolean') return undefined
  const truncated = input.truncated === true

  if (!input.captured) {
    // An uncaptured record must never carry a body or masked counts.
    if (input.body !== undefined || input.masked !== undefined) return undefined
    if (typeof input.reason !== 'string' || !REQUEST_BODY_REASONS.has(input.reason))
      return undefined
    return { contentType, size, truncated: false, captured: false, reason: input.reason }
  }

  if (input.reason !== undefined) return undefined
  if (typeof input.body !== 'string') return undefined
  if (Buffer.byteLength(input.body, 'utf8') > REQUEST_BODY_HARD_MAX_BYTES) return undefined

  const masked: Record<string, number> = {}
  if (input.masked !== undefined) {
    if (!isPlainObject(input.masked)) return undefined
    for (const [kind, count] of Object.entries(input.masked)) {
      if (!MASK_KINDS.has(kind)) return undefined
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > 100_000)
        return undefined
      if (count > 0) masked[kind] = count
    }
  }

  if (mode === 'off') {
    return { contentType, size, truncated: false, captured: false, reason: 'disabled' }
  }

  try {
    const text = input.body.replaceAll('\0', '�')
    const remasked = remaskRequestBody(text, contentType)
    const merged: Record<string, number> = { ...masked }
    for (const [kind, count] of Object.entries(remasked.masked))
      merged[kind] = (merged[kind] ?? 0) + count
    let body = remasked.body
    let wasTruncated = truncated
    if (Buffer.byteLength(body, 'utf8') > REQUEST_BODY_HARD_MAX_BYTES) {
      body = Buffer.from(body, 'utf8').subarray(0, REQUEST_BODY_HARD_MAX_BYTES).toString('utf8')
      wasTruncated = true
    }
    return { contentType, size, truncated: wasTruncated, captured: true, masked: merged, body }
  } catch {
    // ignore: fail closed — a body we cannot prove is masked is never stored
    return { contentType, size, truncated, captured: false, reason: 'mask_error' }
  }
}
