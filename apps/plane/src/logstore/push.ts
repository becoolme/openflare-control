import { internalPollKind } from './internal.js'
import { REQUEST_BODY_HARD_MAX_BYTES, sanitizeRequestBody } from './requestBody.js'
import type { LogWriteRecord, RequestBodyMode } from './types.js'

const HEADER_ALLOWLIST = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'content-type',
  'host',
  'referer',
  'user-agent',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-real-ip',
])

const URL_VALUED_HEADERS = new Set(['referer'])

const META_BYTES = 16 * 1024
const FIELDS_BYTES = 16 * 1024
const RECORD_BYTES = 8 * 1024
// A cell clock may run slightly ahead, but a timestamp far in the future (or
// past the JS Date range) would name a bogus day file or throw in
// toISOString() and fail the whole batch forever; such records are stamped
// with the ingest time instead.
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
// Matches the LogStore default retention (PLANE_LOG_RETENTION_DAYS=7). A
// caller that knows the configured retention passes it explicitly; 0 means
// keep forever and disables the lower bound here (the store still caps the
// distinct days and open handles per batch).
const DEFAULT_RETENTION_DAYS = 7

const cleanText = (value: unknown, max: number): string =>
  String(value ?? '')
    .slice(0, max)
    .replaceAll('\0', '�')

function objectSize(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

function redactUrlString(raw: string): string {
  if (!raw) return raw
  try {
    const url = new URL(raw, 'https://openflare.invalid')
    for (const key of url.searchParams.keys()) url.searchParams.set(key, '[REDACTED]')
    const rendered = url.toString()
    return raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('//')
      ? rendered.replace(/^https:\/\/openflare\.invalid/, '')
      : url.pathname + url.search + url.hash
  } catch {
    // ignore: an unparsable URL is reduced to its path without the query string
    return cleanText(raw, 2048).split('?')[0] ?? ''
  }
}

function redactUrl(raw: unknown): unknown {
  return typeof raw === 'string' ? redactUrlString(raw) : raw
}

function sanitizeMeta(
  input: unknown,
  requestBodyMode: RequestBodyMode = 'allow'
): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const source = input as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (key === 'requestBody') {
      // Opt-in masked request body capture: validated and re-masked in
      // requestBody.ts; unknown shapes are dropped, never stored raw.
      const requestBody = sanitizeRequestBody(value, requestBodyMode)
      if (requestBody) out.requestBody = requestBody
      continue
    }
    if (key === 'headers' && value && typeof value === 'object' && !Array.isArray(value)) {
      const headers: Record<string, unknown> = {}
      for (const [name, headerValue] of Object.entries(value as Record<string, unknown>)) {
        const lower = name.toLowerCase()
        if (!HEADER_ALLOWLIST.has(lower)) continue
        if (typeof headerValue !== 'string') {
          headers[lower] = headerValue
          continue
        }
        const bounded = headerValue.slice(0, 1024)
        headers[lower] = URL_VALUED_HEADERS.has(lower)
          ? redactUrlString(bounded).slice(0, 1024)
          : bounded
      }
      out.headers = headers
    } else if (key === 'url') {
      out.url = redactUrl(value)
    } else if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
      out[key] = typeof value === 'string' ? value.slice(0, 2048) : value
    } else if (key === 'geo' && value && typeof value === 'object' && !Array.isArray(value)) {
      out.geo = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).filter(
          ([, field]) => field === null || ['string', 'number', 'boolean'].includes(typeof field)
        )
      )
    }
  }
  // The generic meta cap still bounds everything except the request body,
  // which carries its own hard byte cap from sanitizeRequestBody.
  const { requestBody, ...rest } = out
  if (objectSize(rest) > META_BYTES) return null
  if (
    requestBody !== undefined &&
    objectSize(out) > META_BYTES + REQUEST_BODY_HARD_MAX_BYTES + 1024
  )
    return null
  return out
}

function sanitizeFieldValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return value.slice(0, 256)
  if (value === null || ['number', 'boolean'].includes(typeof value)) return value
  if (depth < 2 && value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 64)
        .map(([key, child]) => [key, sanitizeFieldValue(child, depth + 1)])
    )
  }
  return null
}

function sanitizeFields(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const out = Object.fromEntries(
    Object.entries(input as Record<string, unknown>)
      .slice(0, 64)
      .map(([key, value]) => [key, sanitizeFieldValue(value, 1)])
  )
  return objectSize(out) <= FIELDS_BYTES ? out : null
}

export function parsePushRecords(
  input: unknown,
  teamByWorker: (workerId: string) => string | undefined,
  opts: {
    requestBodyMode?: RequestBodyMode
    retentionDays?: number
    now?: () => number
  } = {}
) {
  const malformed: Array<{ index: number; reason: string }> = []
  const records: LogWriteRecord[] = []
  const list = Array.isArray(input) ? input.slice(0, 500) : []
  const nowMs = opts.now?.() ?? Date.now()
  const retentionDays =
    opts.retentionDays === undefined ||
    !Number.isSafeInteger(opts.retentionDays) ||
    opts.retentionDays < 0
      ? DEFAULT_RETENTION_DAYS
      : opts.retentionDays
  // Align the lower bound with maintenance, which deletes whole day files
  // strictly older than the cutoff day, so a record on the cutoff day is
  // still accepted. Without this bound a cell could name hundreds of
  // distinct past day files in one batch and force the store to create and
  // open a SQLite database (plus WAL/SHM sidecars) for each of them.
  const earliestMs =
    retentionDays > 0 ? Math.floor((nowMs - retentionDays * DAY_MS) / DAY_MS) * DAY_MS : null
  list.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      malformed.push({ index, reason: 'record must be an object' })
      return
    }
    const r = raw as Record<string, unknown>
    const workerId = typeof r.workerId === 'string' ? cleanText(r.workerId, 128) : ''
    const seq = Number(r.seq)
    const teamId = teamByWorker(workerId)
    if (!workerId || !teamId) {
      malformed.push({ index, reason: 'unknown or missing workerId' })
      return
    }
    if (!Number.isSafeInteger(seq) || seq < 0) {
      malformed.push({ index, reason: 'seq must be a non-negative integer' })
      return
    }
    const tsMs = Math.trunc(Number(r.tsMs))
    if (earliestMs !== null && Number.isSafeInteger(tsMs) && tsMs > 0 && tsMs < earliestMs) {
      malformed.push({ index, reason: 'tsMs is older than the log retention window' })
      return
    }
    const status = Number(r.status)
    const message = cleanText(r.message ?? '', 4096)
    const meta = sanitizeMeta(r.meta, opts.requestBodyMode ?? 'allow')
    const fields = sanitizeFields(r.fields)
    const bytes =
      new TextEncoder().encode(message).length +
      (meta ? objectSize(meta) : 0) +
      (fields ? objectSize(fields) : 0)
    // A record carrying a captured request body gets the body's own hard
    // cap on top of the generic record cap; every other record is bounded
    // by RECORD_BYTES exactly as before.
    const requestBody = meta?.requestBody as { captured?: unknown } | undefined
    const limit =
      requestBody?.captured === true
        ? RECORD_BYTES + REQUEST_BODY_HARD_MAX_BYTES + 2048
        : RECORD_BYTES
    if (bytes > limit) {
      malformed.push({ index, reason: `record exceeds ${limit} bytes` })
      return
    }
    records.push({
      workerId,
      teamId,
      bootId: '',
      seq,
      tsMs:
        Number.isSafeInteger(tsMs) && tsMs > 0 && tsMs <= nowMs + MAX_FUTURE_SKEW_MS ? tsMs : nowMs,
      level: cleanText(r.level ?? 'info', 16),
      // Internal runtime polls arrive as outcome rows; relabel them at
      // ingest so stored rows (and the queries over them) can tell them
      // apart from application traffic without matching URL text.
      kind: internalPollKind(cleanText(r.kind ?? '', 32), { message, meta }),
      message,
      outcome: typeof r.outcome === 'string' ? cleanText(r.outcome, 32) : null,
      status:
        Number.isInteger(status) && status >= -2147483648 && status <= 2147483647 ? status : null,
      code: typeof r.code === 'string' ? cleanText(r.code, 64) : null,
      truncated: r.truncated === true,
      invocationId: typeof r.invocationId === 'string' ? cleanText(r.invocationId, 128) : null,
      meta,
      fields,
    })
  })
  return { records, malformed }
}
