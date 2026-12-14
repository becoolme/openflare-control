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

function missingRequirements(source, requirements) {
  return requirements.filter(([pattern]) => !pattern.test(source)).map(([, message]) => message)
}

/** Extract a Rust function body by balancing braces. The contract only needs
 * structural facts about one small function; regexes over the whole file
 * cannot tell enforced and fallback branches apart. */
function rustFunctionBody(source, name) {
  const match = new RegExp(`(?:pub\\s+)?(?:async\\s+)?fn\\s+${name}\\s*\\(`).exec(source)
  if (!match) throw new Error(`${name} function not found`)
  const open = source.indexOf('{', match.index)
  if (open === -1) throw new Error(`${name} function body not found`)
  return source.slice(open + 1, matchingBrace(source, open))
}

function rustBlockBody(source, start) {
  const open = source.indexOf('{', start)
  if (open === -1) throw new Error('Rust block body not found')
  return {
    body: source.slice(open + 1, matchingBrace(source, open)),
    end: matchingBrace(source, open),
  }
}

function validatePgwirePinnedDial(pgwireSource) {
  const missing = []
  try {
    const connectBody = rustFunctionBody(pgwireSource, 'connect')
    if (!/connect_with_policy\(tcp,\s*timeout,\s*true\)/.test(connectBody)) {
      missing.push('pgwire.rs public connect entry no longer enforces the public egress policy')
    }
  } catch {
    missing.push('pgwire.rs public connect entry not found')
  }
  if (!/connect_rejects_loopback_imds_and_private_hosts_before_dial/.test(pgwireSource)) {
    missing.push(
      'pgwire.rs no longer carries the connect-time loopback/private/metadata regression test'
    )
  }

  let dialBody
  try {
    dialBody = rustFunctionBody(pgwireSource, 'dial_tcp')
  } catch {
    missing.push('pgwire.rs dial_tcp function not found')
    return missing
  }
  const enforced = /if\s+enforce_public\s*&&\s*!allow_private_pg_origin\(\)\s*\{/.exec(dialBody)
  if (!enforced) {
    missing.push('pgwire.rs no longer has an enforced public-egress dial branch')
    return missing
  }
  const { body: enforcedBody } = rustBlockBody(dialBody, enforced.index)
  if (!/crate::egress_guard::resolve_public_tcp\(host,\s*port\)/.test(enforcedBody)) {
    missing.push(
      'pgwire.rs does not resolve through egress_guard::resolve_public_tcp when public egress is enforced'
    )
  }
  const loop = /for\s+addr\s+in\s+addrs\s*\{/.exec(enforcedBody)
  if (!loop) {
    missing.push('pgwire.rs does not iterate the vetted SocketAddr values')
  } else {
    const { body: loopBody, end } = rustBlockBody(enforcedBody, loop.index)
    if (!/TcpStream::connect\(addr\)\.await/.test(loopBody)) {
      missing.push(
        'pgwire.rs does not dial the vetted SocketAddr values returned by resolve_public_tcp'
      )
    }
    if (!/return\s+Err\(WireError::Connect\)\s*;/.test(enforcedBody.slice(end))) {
      missing.push('pgwire.rs can fall through after the vetted-address dials fail')
    }
  }
  if (
    /TcpStream::connect\s*\(\s*\(\s*host\s*,\s*port\s*\)\s*\)/.test(enforcedBody) ||
    /lookup_host\s*\(\s*\(\s*host\s*,\s*port\s*\)/.test(enforcedBody)
  ) {
    missing.push('pgwire.rs re-resolves the origin host inside the enforced public-egress branch')
  }
  return missing
}

function validateEgressGuardTcpResolver(egressGuardSource) {
  const missing = []
  if (!/resolver_refuses_non_public_answers/.test(egressGuardSource)) {
    missing.push('egress_guard.rs no longer carries the mixed/non-public answer regression test')
  }
  let resolverBody
  try {
    resolverBody = rustFunctionBody(egressGuardSource, 'resolve_public_tcp')
  } catch {
    missing.push('egress_guard.rs does not expose resolve_public_tcp(host, port)')
    return missing
  }
  const lookup = resolverBody.search(/tokio::net::lookup_host\(\(bare,\s*port\)\)/)
  const validation = resolverBody.search(
    /addrs\.iter\(\)\.find_map\(\|a\|\s*deny_code\(a\.ip\(\)\)\)/
  )
  const refusal = resolverBody.search(/return\s+Err\(EgressDenied\s*\{\s*code\s*\}\)/)
  const success = resolverBody.search(/Ok\(addrs\)/)
  if (lookup === -1)
    missing.push('egress_guard.rs no longer resolves the TCP origin at connect time')
  if (validation === -1 || refusal === -1) {
    missing.push('egress_guard.rs does not reject every non-public resolved IP')
  }
  if (
    lookup === -1 ||
    validation === -1 ||
    refusal === -1 ||
    success === -1 ||
    !(lookup < validation && validation < refusal && refusal < success)
  ) {
    missing.push(
      'egress_guard.rs does not reject non-public resolved IPs before returning SocketAddr values for dialing'
    )
  }
  return missing
}

function rustImplBody(source, pattern, label) {
  const match = pattern.exec(source)
  if (!match) throw new Error(`${label} impl not found`)
  return rustBlockBody(source, match.index).body
}

/** `PublicOnlyResolver` is the connect-time guard used by the sibling
 * PostgreSQL HTTP binding. Checking only its call site would miss a regression
 * inside the resolver itself, so validate the resolution ordering here too. */
export function validatePublicOnlyResolverSource(egressGuardSource) {
  const missing = []
  try {
    const systemImpl = rustImplBody(
      egressGuardSource,
      /impl\s+Resolve\s+for\s+SystemResolver\s*\{/,
      'SystemResolver'
    )
    const systemResolve = rustFunctionBody(systemImpl, 'resolve')
    if (!/tokio::net::lookup_host/.test(systemResolve)) {
      missing.push('egress_guard.rs SystemResolver no longer resolves through the system resolver')
    }
  } catch {
    missing.push('egress_guard.rs SystemResolver implementation not found')
  }
  try {
    const constructor = rustFunctionBody(egressGuardSource, 'system')
    if (!/Self::with_inner\(Arc::new\(SystemResolver\)\)/.test(constructor)) {
      missing.push('egress_guard.rs PublicOnlyResolver::system no longer wraps SystemResolver')
    }
  } catch {
    missing.push('egress_guard.rs PublicOnlyResolver::system not found')
  }

  let resolveBody
  try {
    const publicImpl = rustImplBody(
      egressGuardSource,
      /impl\s+Resolve\s+for\s+PublicOnlyResolver\s*\{/,
      'PublicOnlyResolver'
    )
    resolveBody = rustFunctionBody(publicImpl, 'resolve')
  } catch {
    missing.push('egress_guard.rs PublicOnlyResolver resolve implementation not found')
    return missing
  }
  const collect = resolveBody.search(/lookup\.await\?\s*\.collect\(\)/)
  const validation = resolveBody.search(
    /addrs\.iter\(\)\.find_map\(\|a\|\s*deny_code\(a\.ip\(\)\)\)/
  )
  if (collect === -1) missing.push('egress_guard.rs PublicOnlyResolver no longer collects answers')
  if (!/addrs\.is_empty\(\)/.test(resolveBody)) {
    missing.push('egress_guard.rs PublicOnlyResolver no longer rejects empty answers')
  }
  if (validation === -1) {
    missing.push('egress_guard.rs PublicOnlyResolver does not reject non-public resolved IPs')
  }
  if (
    collect === -1 ||
    validation === -1 ||
    collect > validation ||
    !/addrs\.iter\(\)\.find_map\(\|a\|\s*deny_code\(a\.ip\(\)\)\)[\s\S]*?return\s+Err\(Box::new\(EgressDenied[\s\S]*?Ok\(Box::new\(addrs\.into_iter\(\)\)\s+as\s+Addrs\)/.test(
      resolveBody
    )
  ) {
    missing.push(
      'egress_guard.rs PublicOnlyResolver does not reject non-public answers before returning them for dialing'
    )
  }
  if (missing.length > 0) throw new Error(missing.join('; '))
}

export function validateHyperdrivePinnedTcpEgressSource(pgwireSource, egressGuardSource) {
  const missing = [
    ...validatePgwirePinnedDial(pgwireSource),
    ...validateEgressGuardTcpResolver(egressGuardSource),
  ]
  if (missing.length > 0) throw new Error(missing.join('; '))
}

/** The two Hyperdrive TCP admission paths (pooled and direct) must both enter
 * the public `pgwire::connect` wrapper in production. Test-only unrestricted
 * connectors are not a production bypass. */
export function validateHyperdriveTcpCallersSource(pgpoolSource, pgproxySource) {
  const missing = []
  for (const [name, source] of [
    ['pgpool.rs', pgpoolSource],
    ['pgproxy.rs', pgproxySource],
  ]) {
    if (!/#\[cfg\(not\(test\)\)\]\s*let dialed = pgwire::connect\s*\(/.test(source)) {
      missing.push(`${name} no longer uses the enforcing pgwire::connect entry in production`)
    }
  }
  if (missing.length > 0) throw new Error(missing.join('; '))
}

/** The sibling PostgreSQL HTTP binding resolves tenant-controlled endpoints
 * through the connect-time public-only resolver. */
export function validatePostgresHttpPinnedEgressSource(pgSource) {
  const missing = []
  let buildClient
  try {
    buildClient = rustFunctionBody(pgSource, 'build_client')
  } catch {
    missing.push('pg.rs build_client function not found')
  }
  if (buildClient !== undefined) {
    missing.push(
      ...missingRequirements(buildClient, [
        [
          /\.redirect\(reqwest::redirect::Policy::none\(\)\)[\s\S]*?\.no_proxy\(\)/,
          'pg.rs HTTP client no longer disables redirects and ambient proxies',
        ],
        [
          /if\s+public_only\s*\{[\s\S]*?\.dns_resolver\(std::sync::Arc::new\([\s\S]*?PublicOnlyResolver::system\(\)/,
          'pg.rs HTTP client no longer uses the public-only connect-time resolver',
        ],
      ])
    )
  }
  let execute
  try {
    execute = rustFunctionBody(pgSource, 'execute')
  } catch {
    missing.push('pg.rs execute function not found')
  }
  if (execute !== undefined) {
    missing.push(
      ...missingRequirements(execute, [
        [
          /self\.enforce_public[\s\S]*?!pinned[\s\S]*?egress_guard::check_endpoint_host\(endpoint\)\.is_err\(\)/,
          'pg.rs no longer rejects non-public endpoint literals before dialing',
        ],
        [
          /let\s+client\s*=\s*if\s+pinned\s*\{\s*self\.gateway_client[\s\S]*?\}\s*else\s*\{\s*&self\.client\s*\}/,
          'pg.rs no longer keeps tenant-chosen endpoints on the enforcing HTTP client',
        ],
      ])
    )
  }
  if (!/Self::with_egress_policy\(creds,\s*true,\s*None\)/.test(pgSource)) {
    missing.push('pg.rs production constructor no longer enables public egress enforcement')
  }
  if (missing.length > 0) throw new Error(missing.join('; '))
}

export function readHyperdrivePinnedTcpEgress(upstream) {
  validateHyperdrivePinnedTcpEgressSource(
    readFileSync(join(upstream, 'of-provider/src/pgwire.rs'), 'utf8'),
    readFileSync(join(upstream, 'of-provider/src/egress_guard.rs'), 'utf8')
  )
  validateHyperdriveTcpCallersSource(
    readFileSync(join(upstream, 'of-provider/src/pgpool.rs'), 'utf8'),
    readFileSync(join(upstream, 'of-provider/src/pgproxy.rs'), 'utf8')
  )
  validatePostgresHttpPinnedEgressSource(
    readFileSync(join(upstream, 'of-provider/src/pg.rs'), 'utf8')
  )
  validatePublicOnlyResolverSource(
    readFileSync(join(upstream, 'of-provider/src/egress_guard.rs'), 'utf8')
  )
}
