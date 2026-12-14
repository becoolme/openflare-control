/** Helpers for the queue detail page: message body rendering, send-dialog
 *  validation and duration hints. Pure functions so they are unit-tested. */

/** Per-message body limit enforced by the plane (`body` max length). */
export const QUEUE_MESSAGE_MAX_BYTES = 128 * 1024

export type QueueBodyView = { kind: 'json' | 'text' | 'binary'; label: string; text: string }

export function base64ToBytes(value: string): Uint8Array | null {
  const clean = value.replace(/\s+/g, '')
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null
  try {
    const raw = atob(clean)
    const out = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

function hexDump(bytes: Uint8Array, limit = 4096): string {
  const shown = bytes.subarray(0, limit)
  const lines: string[] = []
  for (let i = 0; i < shown.length; i += 16) {
    const row = Array.from(shown.subarray(i, i + 16), (b) => b.toString(16).padStart(2, '0'))
    lines.push(i.toString(16).padStart(6, '0') + '  ' + row.join(' '))
  }
  if (bytes.length > limit) lines.push(`… ${bytes.length - limit} more bytes`)
  return lines.join('\n')
}

/**
 * Render a pulled message body by its content type: JSON pretty-printed,
 * text as-is, binary (`bytes`/`v8`, delivered base64-encoded) as a hex dump.
 * Anything that does not parse as its declared type falls back to raw text.
 */
export function queueBodyView(body: string, contentType: string | undefined): QueueBodyView {
  const type = (contentType ?? '').toLowerCase()
  if (type === 'json') {
    try {
      return { kind: 'json', label: 'JSON', text: JSON.stringify(JSON.parse(body), null, 2) }
    } catch {
      return { kind: 'text', label: 'JSON (unparsed)', text: body }
    }
  }
  if (type === 'bytes' || type === 'v8') {
    const bytes = base64ToBytes(body)
    if (bytes)
      return {
        kind: 'binary',
        label: `${type} · ${bytes.length} B · hex`,
        text: hexDump(bytes),
      }
    return { kind: 'text', label: `${type} · as delivered`, text: body }
  }
  return { kind: 'text', label: type ? type : 'text', text: body }
}

export function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length
}

export type QueueSendContentType = 'text' | 'json' | 'bytes'
/** How the send-dialog body is typed: UTF-8 text, or base64 (bytes only). */
export type QueueSendEncoding = 'utf8' | 'base64'

/** Payload size of the send-dialog body in bytes as the queue will store it. */
export function sendPayloadBytes(body: string, encoding: QueueSendEncoding = 'utf8'): number {
  if (encoding === 'base64') return base64ToBytes(body)?.length ?? 0
  return utf8Length(body)
}

/** Inline validation for the send dialog; '' means valid. */
export function sendBodyError(
  body: string,
  contentType: QueueSendContentType,
  encoding: QueueSendEncoding = 'utf8'
): string {
  if (!body.trim()) return ''
  // The plane caps the wire string at 128 KiB; base64 is ASCII so this is its length.
  if (utf8Length(body) > QUEUE_MESSAGE_MAX_BYTES) return 'Body exceeds the 128 KiB message limit'
  if (encoding === 'base64') {
    if (contentType !== 'bytes') return 'Base64 input is only for bytes messages'
    if (!base64ToBytes(body)) return 'Invalid base64'
    return ''
  }
  if (contentType === 'json') {
    try {
      JSON.parse(body)
    } catch (e) {
      return 'Invalid JSON: ' + (e instanceof Error ? e.message : String(e))
    }
  }
  return ''
}

/** Integer-in-range check for numeric inputs bound with v-model.number
 *  (an emptied input yields ''). */
export function intInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

/** "90 s (1 min 30 s)" style hint for second-valued settings. */
export function secondsHint(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return ''
  if (seconds < 60) return `${seconds} s`
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60
  const parts = [h ? `${h} h` : '', m ? `${m} min` : '', s ? `${s} s` : ''].filter(Boolean)
  return `${seconds} s (${parts.join(' ')})`
}
