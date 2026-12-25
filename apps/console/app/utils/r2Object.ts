export const maxR2ObjectBytes = 4 * 1024 * 1024

export async function encodeObject(file: Blob, tooLargeMessage: string): Promise<string> {
  if (file.size > maxR2ObjectBytes) throw new Error(tooLargeMessage)
  const bytes = new Uint8Array(await file.arrayBuffer())
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += 32768) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 32768)))
  }
  return btoa(parts.join(''))
}

export function decodeObject(base64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
}

/** Public object URL served by the bucket's system Worker. Encode each key
 * segment so spaces, Unicode and delimiters survive while `/` keeps its key
 * hierarchy meaning. */
export function publicR2ObjectUrl(hostname: string, key: string): string {
  const path = key.split('/').map(encodeURIComponent).join('/')
  return `https://${hostname}/${path}`
}

/** Inline preview cap: the viewer decodes at most this many bytes. */
export const r2PreviewBytes = 32 * 1024

/**
 * Decode the head of an object as UTF-8 text for the inline preview, or
 * `null` when the bytes are not valid UTF-8 (binary). The slice can cut a
 * multi-byte character in half; `stream: true` keeps that incomplete tail
 * pending instead of rejecting the whole object as binary.
 */
export function previewText(
  bytes: Uint8Array,
  limit = r2PreviewBytes
): { text: string; truncated: boolean } | null {
  const truncated = bytes.length > limit
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, limit), {
      stream: truncated,
    })
    return { text, truncated }
  } catch {
    return null
  }
}

/**
 * Validate the upload dialog's custom-metadata JSON: R2 custom metadata is a
 * flat string→string map. Empty input means "no metadata".
 */
export interface R2CustomMetadataMessages {
  invalidJson: string
  notObject: string
  valueNotString: (key: string) => string
}

export function parseCustomMetadata(
  input: string,
  messages: R2CustomMetadataMessages
): { ok: true; value: Record<string, string> | undefined } | { ok: false; error: string } {
  if (!input.trim()) return { ok: true, value: undefined }
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch {
    return { ok: false, error: messages.invalidJson }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return { ok: false, error: messages.notObject }
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== 'string') return { ok: false, error: messages.valueNotString(k) }
  }
  return { ok: true, value: parsed as Record<string, string> }
}

/** Object-browser location for a folder prefix. Prefixes whose segments
 * are all non-empty use the readable path form; a prefix with empty
 * segments (`a//b/`, a leading `/`) cannot survive the router's path
 * splitting, and `.`/`..` segments get normalized away by the browser, so
 * those travel verbatim in `?prefix=`. */
export function r2PrefixLocation(bucket: string, prefix: string): string {
  const base = `/r2/${encodeURIComponent(bucket)}/objects`
  if (!prefix) return base
  const segments = prefix.endsWith('/') ? prefix.slice(0, -1).split('/') : null
  if (segments && segments.every((seg) => seg && seg !== '.' && seg !== '..'))
    return `${base}/${segments.map(encodeURIComponent).join('/')}`
  return `${base}?prefix=${encodeURIComponent(prefix)}`
}

/** Current folder prefix from the route: `?prefix=` wins, else the
 * catch-all path params (always ending in `/` when non-empty). */
export function r2PrefixFromRoute(
  path: string[] | string | undefined,
  queryPrefix: unknown
): string {
  if (typeof queryPrefix === 'string' && queryPrefix) return queryPrefix
  if (!path) return ''
  const parts = Array.isArray(path) ? path : String(path).split('/')
  const joined = parts.join('/')
  return joined ? (joined.endsWith('/') ? joined : joined + '/') : ''
}

/** Location of the object viewer as a shareable URL: keeps the current
 *  folder (including a `?prefix=` folder) and adds the object key. */
export function r2ObjectViewerLocation(
  bucket: string,
  prefix: string,
  key: string
): { path: string; query: Record<string, string> } {
  const folder = r2PrefixLocation(bucket, prefix)
  const queryAt = folder.indexOf('?')
  const path = queryAt === -1 ? folder : folder.slice(0, queryAt)
  const query: Record<string, string> = {}
  if (queryAt !== -1) query.prefix = prefix
  query.key = key
  return { path, query }
}

/** Breadcrumbs for a prefix, keeping empty segments (shown as `∅`). */
export function r2PrefixCrumbs(prefix: string): { label: string; prefix: string }[] {
  if (!prefix) return []
  const parts = (prefix.endsWith('/') ? prefix.slice(0, -1) : prefix).split('/')
  return parts.map((part, i) => ({
    label: part || '∅',
    prefix: parts.slice(0, i + 1).join('/') + '/',
  }))
}

/** Strip the current folder prefix from a key/prefix for display. */
export function r2RelativeName(key: string, prefix: string): string {
  return prefix && key.startsWith(prefix) ? key.slice(prefix.length) : key
}

/** Raster image types that may be inline-previewed. The stored content type
 *  is attacker-controlled, so this fixed list — never `image/*` — bounds what
 *  can become a same-origin preview blob: SVG/HTML is excluded because a
 *  top-level navigation to such a blob executes its inline script in the
 *  console origin. */
export const r2InlinePreviewImageTypes = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const

/** Blob type for downloads: always `application/octet-stream`, never the
 *  object's stored content type, so a download blob URL cannot be parsed as
 *  an HTML/SVG document if the browser navigates to it instead of saving. */
export const r2SafeDownloadContentType = 'application/octet-stream'

function mediaTypeOf(contentType: string | undefined): string {
  return (contentType ?? '').split(';', 1)[0]!.trim().toLowerCase()
}

/** The canonical inline-preview image type for a declared content type, or
 *  `null` when it is not on the fixed raster allowlist. Parameters, case and
 *  the common `image/jpg` alias are normalized; every other `image/*` type
 *  (notably `image/svg+xml`) is refused. */
export function r2PreviewImageType(contentType: string | undefined): string | null {
  const type = mediaTypeOf(contentType)
  const canonical = type === 'image/jpg' ? 'image/jpeg' : type
  return (r2InlinePreviewImageTypes as readonly string[]).includes(canonical) ? canonical : null
}

/** Markup types whose bytes must never be inline-previewed or turned into a
 *  typed blob: SVG and HTML carry executable script when parsed as a
 *  document. Matched on the normalized media type, so parameters and case
 *  cannot smuggle them past. */
export function r2ActiveMarkupType(contentType: string | undefined): boolean {
  const type = mediaTypeOf(contentType)
  return type.includes('svg') || type.includes('html')
}

function hasBytes(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  return expected.every((byte, i) => bytes[offset + i] === byte)
}

function hasAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  return [...text].every((ch, i) => bytes[offset + i] === ch.charCodeAt(0))
}

/** Sniff the raster image type from the leading magic bytes, or `null`. */
export function sniffR2PreviewImageType(bytes: Uint8Array): string | null {
  if (hasBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (hasBytes(bytes, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (hasAscii(bytes, 0, 'GIF87a') || hasAscii(bytes, 0, 'GIF89a')) return 'image/gif'
  if (hasAscii(bytes, 0, 'RIFF') && hasAscii(bytes, 8, 'WEBP')) return 'image/webp'
  return null
}

/** The inline-preview image type for an object body: the declared content
 *  type must be on the raster allowlist *and* the bytes must actually sniff
 *  as that type. A mislabelled body (e.g. SVG bytes declared `image/png`)
 *  returns `null`, so the caller falls back to a download-typed blob and
 *  never creates a same-origin preview URL for it. */
export function r2VerifiedInlineImageType(
  contentType: string | undefined,
  bytes: Uint8Array
): string | null {
  const declared = r2PreviewImageType(contentType)
  return declared !== null && sniffR2PreviewImageType(bytes) === declared ? declared : null
}

/** Content types worth fetching for an inline preview. Active markup (SVG,
 *  HTML) is never previewable; raster images are limited to the fixed
 *  allowlist, and the remaining text-like types are shown as escaped text,
 *  never as a typed blob URL. */
export function r2Previewable(contentType: string | undefined, size: number | undefined): boolean {
  const type = mediaTypeOf(contentType)
  if (r2ActiveMarkupType(type)) return false
  if (r2PreviewImageType(type) !== null || type.startsWith('text/')) return true
  if (/json|xml|javascript|yaml|toml|csv/.test(type)) return true
  return (size ?? Infinity) <= 64 * 1024
}
