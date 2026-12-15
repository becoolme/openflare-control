/**
 * Parsing and validation for hyperdrive TCP origins, shared between the
 * creation-time validation boundary (admin service) and the render-inputs
 * credential builder. The two must agree exactly: an origin the admin API
 * accepts must render, and an origin it rejects must never render — otherwise
 * a TLS posture could be dropped or reinterpreted silently between the two.
 *
 * Query-string policy: libpq connection parameters are part of real-world
 * provider connection strings, and the runtime implements exactly two of
 * them — `sslmode` (the libpq vocabulary, verbatim) and `sslrootcert`
 * (PEM-encoded CA content, libpq semantics but with content in place of a
 * client filesystem path). Those two are accepted here and threaded into the
 * rendered credential. Everything else is rejected loudly at creation time:
 * silently dropping `sslmode=verify-full` would downgrade transport security
 * below what the user asked for, and silently dropping anything else would
 * pretend a parameter applies when it does not.
 */

/** The libpq `sslmode` wire vocabulary — the runtime fails closed on any
 *  other string (including case variations), so validation must too. */
export const SSLMODE_VALUES = new Set([
  'disable',
  'allow',
  'prefer',
  'require',
  'verify-ca',
  'verify-full',
])

/** Query parameters the runtime understands and the render path threads. */
const SUPPORTED_PARAMS = new Set(['sslmode', 'sslrootcert'])

export interface HyperdriveTcpOrigin {
  host: string
  port: number
  database: string
  /** libpq sslmode value copied verbatim from the origin query string. */
  sslmode?: string
  /** PEM-encoded CA certificate content copied verbatim from the query. */
  sslrootcert?: string
}

export type TcpOriginParse = { ok: true; parts: HyperdriveTcpOrigin } | { ok: false; error: string }

export function parseTcpOrigin(origin: string): TcpOriginParse {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return {
      ok: false,
      error: 'Hyperdrive origin must be a postgres URL of the form postgres://host[:port]/database',
    }
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:')
    return {
      ok: false,
      error: 'Hyperdrive origin must be postgres://host[:port]/database',
    }
  if (!url.hostname) return { ok: false, error: 'Hyperdrive origin is missing a host' }
  if (!url.pathname || url.pathname === '/')
    return { ok: false, error: 'Hyperdrive origin is missing a database path' }
  let database: string
  try {
    database = decodeURIComponent(url.pathname.slice(1))
  } catch {
    return { ok: false, error: 'Hyperdrive origin database is not valid percent-encoding' }
  }
  if (!database) return { ok: false, error: 'Hyperdrive origin is missing a database path' }
  if (url.hash)
    return {
      ok: false,
      error:
        'Hyperdrive origin must not carry a fragment (#…) — fragments are not part of a postgres connection string',
    }
  const port = url.port ? Number(url.port) : 5432
  // Port 0 survives URL parsing but is never a connectable TCP port; storing
  // it would fail every runtime connection far from the cause. (Ports above
  // 65535 already fail URL parsing above.)
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    return {
      ok: false,
      error: 'Hyperdrive origin port must be between 1 and 65535',
    }
  const parts: HyperdriveTcpOrigin = {
    host: url.hostname,
    port,
    database,
  }
  const seen = new Set<string>()
  for (const [key, value] of url.searchParams) {
    if (!SUPPORTED_PARAMS.has(key))
      return {
        ok: false,
        error: `Hyperdrive origin query parameter ${JSON.stringify(key)} is not supported — the runtime applies sslmode and sslrootcert only, so this parameter would be silently ineffective; remove it before submitting`,
      }
    if (seen.has(key))
      return {
        ok: false,
        error: `Hyperdrive origin carries the query parameter ${JSON.stringify(key)} twice — a TLS posture must be unambiguous`,
      }
    seen.add(key)
    if (key === 'sslmode') {
      if (!SSLMODE_VALUES.has(value))
        return {
          ok: false,
          error: `Hyperdrive origin sslmode ${JSON.stringify(value)} is invalid — expected one of disable/allow/prefer/require/verify-ca/verify-full`,
        }
      parts.sslmode = value
    } else {
      // The runtime consumes sslrootcert as PEM content, not a client
      // filesystem path — a value that is not even shaped like PEM would
      // fail the connection closed far from its cause, so reject it here.
      if (!value.includes('-----BEGIN CERTIFICATE-----'))
        return {
          ok: false,
          error:
            'Hyperdrive origin sslrootcert must be percent-encoded PEM certificate content (-----BEGIN CERTIFICATE-----…), not a file path — the runtime has no client filesystem to read paths from',
        }
      parts.sslrootcert = value
    }
  }
  return { ok: true, parts }
}
