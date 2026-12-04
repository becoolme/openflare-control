/**
 * Parser/validator for the plane-owned Hyperdrive TCP origin shape.
 *
 * The runtime understands exactly two libpq connection parameters today:
 * `sslmode` and `sslrootcert`. Accepting any other parameter would create a
 * configuration the runtime silently cannot honor, so unknown keys are a
 * write-time error rather than a stored no-op. Values are percent-decoded
 * with RFC 3986 semantics (not HTML form semantics): `+` remains a plus,
 * which matters for PEM base64 inside an sslrootcert parameter.
 */

export const HYPERDRIVE_ORIGIN_MAX_LENGTH = 64 * 1024
export const HYPERDRIVE_SSLROOTCERT_MAX_BYTES = 64 * 1024

export const HYPERDRIVE_SSLMODES = [
  'disable',
  'allow',
  'prefer',
  'require',
  'verify-ca',
  'verify-full',
] as const

export interface HyperdriveTcpOrigin {
  host: string
  port: number
  database: string
  sslmode?: string
  sslrootcert?: string
}

export type HyperdriveTcpOriginParse =
  { ok: true; tcp: HyperdriveTcpOrigin } | { ok: false; error: string }

const SHAPE_ERROR =
  'Hyperdrive origin must be postgres://host[:port]/database or postgresql://host[:port]/database'

function decodeQueryPart(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw)
    // NUL cannot be represented safely in the downstream PEM/string channel;
    // libpq rejects percent-encoded NUL for the same reason.
    if (decoded.includes('\0')) return null
    return decoded
  } catch {
    return null
  }
}

function parseQuery(search: string): { params: Map<string, string>; error: string | null } {
  const params = new Map<string, string>()
  const rawQuery = search.startsWith('?') ? search.slice(1) : search
  if (!rawQuery) return { params, error: null }

  for (const part of rawQuery.split('&')) {
    const separator = part.indexOf('=')
    if (separator < 0) {
      return {
        params,
        error: 'Hyperdrive origin query parameters must use name=value encoding',
      }
    }
    if (part.indexOf('=', separator + 1) >= 0) {
      return {
        params,
        error:
          'Hyperdrive origin query parameter values must percent-encode embedded "=" characters',
      }
    }
    const name = decodeQueryPart(part.slice(0, separator))
    const value = decodeQueryPart(part.slice(separator + 1))
    if (name === null || value === null || name.length === 0) {
      return {
        params,
        error: 'Hyperdrive origin query string contains invalid percent-encoding',
      }
    }
    if (name !== 'sslmode' && name !== 'sslrootcert') {
      return {
        params,
        error: `Hyperdrive origin query parameter "${name}" is not supported — only sslmode and sslrootcert are honored; remove unsupported parameters instead of letting them be silently ignored`,
      }
    }
    if (params.has(name)) {
      return {
        params,
        error: `Hyperdrive origin query parameter "${name}" is duplicated`,
      }
    }
    params.set(name, value)
  }
  return { params, error: null }
}

/** Parse and validate a Hyperdrive TCP origin, including its supported TLS
 *  connection parameters. Error strings are safe to return to API callers:
 *  they describe the constraint without echoing potentially huge pin material. */
export function parseHyperdriveTcpOrigin(origin: string): HyperdriveTcpOriginParse {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return { ok: false, error: SHAPE_ERROR }
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    return { ok: false, error: SHAPE_ERROR }
  }
  if (!url.hostname || !url.pathname || url.pathname === '/') {
    return { ok: false, error: SHAPE_ERROR }
  }
  if (url.hash) {
    return { ok: false, error: 'Hyperdrive origin must not include a fragment (#…)' }
  }

  const { params, error } = parseQuery(url.search)
  if (error) return { ok: false, error }

  const sslmode = params.get('sslmode')
  if (sslmode !== undefined && !(HYPERDRIVE_SSLMODES as readonly string[]).includes(sslmode)) {
    return {
      ok: false,
      error: `Hyperdrive sslmode must be one of ${HYPERDRIVE_SSLMODES.join(', ')}`,
    }
  }
  const sslrootcert = params.get('sslrootcert')
  if (sslrootcert !== undefined) {
    if (
      sslrootcert.length === 0 ||
      Buffer.byteLength(sslrootcert, 'utf8') > HYPERDRIVE_SSLROOTCERT_MAX_BYTES
    ) {
      return {
        ok: false,
        error: `Hyperdrive sslrootcert must be non-empty and at most ${HYPERDRIVE_SSLROOTCERT_MAX_BYTES} bytes`,
      }
    }
  }

  let database: string
  try {
    database = decodeURIComponent(url.pathname.slice(1))
  } catch {
    return { ok: false, error: SHAPE_ERROR }
  }
  if (!database) return { ok: false, error: SHAPE_ERROR }

  const tcp: HyperdriveTcpOrigin = {
    host: url.hostname,
    port: url.port ? Number(url.port) : 5432,
    database,
  }
  if (sslmode !== undefined) tcp.sslmode = sslmode
  if (sslrootcert !== undefined) tcp.sslrootcert = sslrootcert
  return { ok: true, tcp }
}
