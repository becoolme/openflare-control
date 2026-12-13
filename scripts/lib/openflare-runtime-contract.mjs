/**
 * Read the cross-repository contract facts straight from an OpenFlare runtime
 * checkout.
 *
 * The runtime owns these values. Until `fixtures/of-wire/limits.json` and
 * `fixtures/of-wire/capabilities.json` are published upstream, this module
 * derives the same list from the Rust source at the pinned revision so the
 * control plane gate still fails on drift.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const CONSTANT_RE =
  /^\s*(?:pub\s+)?const\s+([A-Z][A-Z0-9_]*)\s*:\s*(?:usize|u64|u32|u16|u8|i64|i32)\s*=\s*([^;]+);/gm

function evaluateExpression(expression, lookup) {
  const replaced = expression.replace(/\b[A-Z][A-Z0-9_]*\b/g, (name) => {
    const value = lookup(name)
    if (value === undefined) throw new Error(`unknown runtime constant ${name}`)
    return String(value)
  })
  const numeric = replaced.replace(/_/g, '').trim()
  if (!/^[0-9+\-*/().\s]+$/.test(numeric)) {
    throw new Error(`unsupported numeric expression: ${expression}`)
  }
  const value = Number(new Function(`return (${numeric})`)())
  if (!Number.isSafeInteger(value)) {
    throw new Error(`runtime constant is not a safe integer: ${expression}`)
  }
  return value
}

/** Parse every numeric `const NAME: type = expression;` in Rust source. */
export function parseRuntimeNumericConstants(source) {
  const raw = new Map()
  for (const match of source.matchAll(CONSTANT_RE)) raw.set(match[1], match[2].trim())
  const resolved = new Map()
  const resolving = new Set()
  const value = (name) => {
    if (resolved.has(name)) return resolved.get(name)
    const expression = raw.get(name)
    if (expression === undefined) return undefined
    if (resolving.has(name)) throw new Error(`cyclic runtime constant ${name}`)
    resolving.add(name)
    let result
    try {
      result = evaluateExpression(expression, value)
    } finally {
      resolving.delete(name)
    }
    resolved.set(name, result)
    return result
  }
  for (const name of raw.keys()) {
    // Resolve eagerly so references are available, but ignore constants this
    // gate does not request: a future runtime-only expression must not break
    // the cross-repository check.
    try {
      value(name)
    } catch {
      // `readRuntimeLimits` reports a requested name that stayed unresolved.
    }
  }
  return resolved
}

function matchingBrace(source, open) {
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    const char = source[index]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  throw new Error('unbalanced Rust struct body')
}

function camelCase(snake) {
  return snake.replace(/_([a-z0-9])/g, (_, char) => char.toUpperCase())
}

/**
 * Read `AckCapabilities` wire names. Returns `{ name, boolean }` entries,
 * sorted by name. The struct is asserted to use camelCase serde renaming so a
 * casing change cannot silently pass.
 */
export function parseRuntimeCapabilities(source) {
  const start = source.search(/pub\s+struct\s+AckCapabilities\s*\{/)
  if (start === -1) throw new Error('AckCapabilities struct not found')
  if (!/rename_all\s*=\s*"camelCase"/.test(source.slice(Math.max(0, start - 500), start))) {
    throw new Error('AckCapabilities no longer uses serde rename_all = "camelCase"')
  }
  const open = source.indexOf('{', start)
  const body = source.slice(open + 1, matchingBrace(source, open))
  const fields = []
  for (const match of body.matchAll(/^\s*pub\s+([a-z][a-z0-9_]*)\s*:\s*([^,\n]+),/gm)) {
    fields.push({ name: camelCase(match[1]), boolean: match[2].trim() === 'bool' })
  }
  if (fields.length === 0) throw new Error('AckCapabilities has no fields')
  return fields.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** Read the requested runtime limits, preserving `unit` from the caller. */
export function readRuntimeLimits(upstream, requested) {
  const source = readFileSync(join(upstream, 'snapshot-protocol/src/compute_desired.rs'), 'utf8')
  const constants = parseRuntimeNumericConstants(source)
  const limits = requested.map(({ name, unit }) => {
    const value = constants.get(name)
    if (value === undefined) throw new Error(`runtime limit ${name} not found`)
    return { name, value, unit }
  })
  return limits.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** Read every `AckCapabilities` wire name from the runtime checkout. */
export function readRuntimeCapabilities(upstream) {
  const source = readFileSync(join(upstream, 'cell-controller/src/ack.rs'), 'utf8')
  return parseRuntimeCapabilities(source).map((field) => field.name)
}

const HYPERDRIVE_PGWIRE_REQUIREMENTS = [
  [
    /pub\s+async\s+fn\s+connect\s*\(\s*tcp:\s*&PgTcpCredential,\s*timeout:\s*Duration[\s\S]*?connect_with_policy\(tcp,\s*timeout,\s*true\)/,
    'pgwire.rs public connect entry no longer enforces the public egress policy',
  ],
  [
    /\bif\s+enforce_public\s*&&\s*!allow_private_pg_origin\(\)\s*\{[\s\S]*?crate::egress_guard::resolve_public_tcp\(host,\s*port\)/,
    'pgwire.rs does not resolve through egress_guard::resolve_public_tcp when public egress is enforced',
  ],
  [
    /\bfor\s+addr\s+in\s+addrs\s*\{[\s\S]*?TcpStream::connect\(addr\)\.await/,
    'pgwire.rs does not dial the vetted SocketAddr values returned by resolve_public_tcp',
  ],
  [
    /connect_rejects_loopback_imds_and_private_hosts_before_dial/,
    'pgwire.rs no longer carries the connect-time loopback/private/metadata regression test',
  ],
]

const HYPERDRIVE_EGRESS_GUARD_REQUIREMENTS = [
  [
    /resolver_refuses_non_public_answers/,
    'egress_guard.rs no longer carries the mixed/non-public answer regression test',
  ],
  [
    /pub\s+async\s+fn\s+resolve_public_tcp\s*\(\s*host:\s*&str,\s*port:\s*u16\s*\)/,
    'egress_guard.rs does not expose resolve_public_tcp(host, port)',
  ],
  [
    /tokio::net::lookup_host\(\(bare,\s*port\)\)[\s\S]*?addrs\.iter\(\)\.find_map\(\|a\|\s*deny_code\(a\.ip\(\)\)\)[\s\S]*?Ok\(addrs\)/,
    'egress_guard.rs does not reject every non-public resolved IP before returning those SocketAddr values for dialing',
  ],
]

function missingRequirements(source, requirements) {
  return requirements.filter(([pattern]) => !pattern.test(source)).map(([, message]) => message)
}

export function validateHyperdrivePinnedTcpEgressSource(pgwireSource, egressGuardSource) {
  const missing = [
    ...missingRequirements(pgwireSource, HYPERDRIVE_PGWIRE_REQUIREMENTS),
    ...missingRequirements(egressGuardSource, HYPERDRIVE_EGRESS_GUARD_REQUIREMENTS),
  ]
  if (missing.length > 0) throw new Error(missing.join('; '))
}

export function readHyperdrivePinnedTcpEgress(upstream) {
  validateHyperdrivePinnedTcpEgressSource(
    readFileSync(join(upstream, 'of-provider/src/pgwire.rs'), 'utf8'),
    readFileSync(join(upstream, 'of-provider/src/egress_guard.rs'), 'utf8')
  )
}
