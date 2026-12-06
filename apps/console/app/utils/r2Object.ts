export const maxR2ObjectBytes = 4 * 1024 * 1024

export async function encodeObject(file: Blob): Promise<string> {
  if (file.size > maxR2ObjectBytes) throw new Error('Maximum object size is 4 MiB')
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
export function parseCustomMetadata(
  input: string
): { ok: true; value: Record<string, string> | undefined } | { ok: false; error: string } {
  if (!input.trim()) return { ok: true, value: undefined }
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch {
    return { ok: false, error: 'Custom metadata must be valid JSON.' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return { ok: false, error: 'Custom metadata must be a JSON object, e.g. {"owner": "team-a"}.' }
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== 'string')
      return { ok: false, error: `Custom metadata value for "${k}" must be a string.` }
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

/** Content types worth fetching for an inline preview. */
export function r2Previewable(contentType: string | undefined, size: number | undefined): boolean {
  const type = (contentType ?? '').toLowerCase()
  if (type.startsWith('image/') || type.startsWith('text/')) return true
  if (/json|xml|javascript|yaml|toml|csv|svg/.test(type)) return true
  return (size ?? Infinity) <= 64 * 1024
}
