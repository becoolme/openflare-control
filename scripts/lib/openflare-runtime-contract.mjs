/**
 * Read the cross-repository contract facts straight from an OpenFlare runtime
 * checkout.
 *
 * The runtime owns these values. Until `fixtures/of-wire/limits.json` and
 * `fixtures/of-wire/capabilities.json` are published upstream, this module
 * derives the same list from the Rust source at the pinned revision so the
 * control plane gate still fails on drift.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const COMPUTE_DESIRED_PATH = 'snapshot-protocol/src/compute_desired.rs'
const COMPUTE_DESIRED_DIR = 'snapshot-protocol/src/compute_desired'

/**
 * Production files of the runtime's `compute_desired` module, given every
 * file path under `snapshot-protocol/src/compute_desired/`. The runtime split
 * compute_desired.rs into submodules (constants such as the queue delay limit
 * now live in `compute_desired/bindings.rs`), so read the root file plus its
 * non-test submodules. Older pins have no directory and yield the root only.
 */
export function computeDesiredSourcePaths(submodulePaths) {
  const production = submodulePaths
    .filter((path) => path.startsWith(`${COMPUTE_DESIRED_DIR}/`) && path.endsWith('.rs'))
    .filter((path) => {
      const rest = path.slice(COMPUTE_DESIRED_DIR.length + 1)
      return !rest.startsWith('tests/') && !/(?:^|_)tests\.rs$/.test(rest)
    })
    .sort()
  return [COMPUTE_DESIRED_PATH, ...production]
}

/** Concatenated production source of `compute_desired` in a runtime checkout. */
export function readComputeDesiredSource(upstream) {
  let entries = []
  try {
    entries = readdirSync(join(upstream, COMPUTE_DESIRED_DIR), { recursive: true }).map(
      (entry) => `${COMPUTE_DESIRED_DIR}/${String(entry).split('\\').join('/')}`
    )
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  return computeDesiredSourcePaths(entries)
    .map((path) => readFileSync(join(upstream, path), 'utf8'))
    .join('\n')
}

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
  const constants = parseRuntimeNumericConstants(readComputeDesiredSource(upstream))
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

function matchingParen(source, open) {
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    const char = source[index]
    if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  throw new Error('unbalanced Rust call arguments')
}

/** Return the argument text of every direct call to `name` in `source`. */
function rustCallArguments(source, name) {
  const calls = []
  const pattern = new RegExp(`\\b${name}\\s*\\(`, 'g')
  for (const match of source.matchAll(pattern)) {
    const open = source.indexOf('(', match.index)
    calls.push(source.slice(open + 1, matchingParen(source, open)))
  }
  return calls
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

  try {
    const withPolicyBody = rustFunctionBody(pgwireSource, 'connect_with_policy')
    const innerCalls = rustCallArguments(withPolicyBody, 'connect_inner')
    if (innerCalls.length !== 1 || !/^\s*tcp,\s*enforce_public\s*$/.test(innerCalls[0] ?? '')) {
      missing.push('pgwire.rs does not thread the public egress policy into connect_inner')
    }
  } catch {
    missing.push('pgwire.rs connect_with_policy function not found')
  }
  try {
    const innerBody = rustFunctionBody(pgwireSource, 'connect_inner')
    const plainCalls = rustCallArguments(innerBody, 'connect_plain')
    const sslCalls = rustCallArguments(innerBody, 'connect_ssl')
    if (
      plainCalls.length === 0 ||
      plainCalls.some((args) => !/^\s*tcp,\s*enforce_public\s*$/.test(args)) ||
      sslCalls.length === 0 ||
      sslCalls.some((args) => !/^\s*tcp,/.test(args) || !/\s*enforce_public\s*$/.test(args))
    ) {
      missing.push('pgwire.rs does not thread the public egress policy through every dial mode')
    }
  } catch {
    missing.push('pgwire.rs connect_inner function not found')
  }
  for (const dialMode of ['connect_plain', 'connect_ssl']) {
    try {
      const modeBody = rustFunctionBody(pgwireSource, dialMode)
      const dialCalls = rustCallArguments(modeBody, 'dial_tcp')
      if (
        dialCalls.length !== 1 ||
        !/^\s*tcp\.host\.as_str\(\),\s*tcp\.port,\s*enforce_public\s*$/.test(dialCalls[0] ?? '')
      ) {
        missing.push(`pgwire.rs ${dialMode} does not pass the public egress policy to dial_tcp`)
      }
    } catch {
      missing.push(`pgwire.rs ${dialMode} function not found`)
    }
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

/** Endpoint literals bypass DNS resolution, so the HTTP binding also needs a
 * direct host classifier before dialing. Validate the implementation, not only
 * its call site. */
export function validateEndpointHostGuardSource(egressGuardSource) {
  let body
  try {
    body = rustFunctionBody(egressGuardSource, 'check_endpoint_host')
  } catch {
    throw new Error('egress_guard.rs check_endpoint_host function not found')
  }
  const missing = missingRequirements(body, [
    [
      /if\s+let\s+Ok\(ip\)\s*=\s*bare\.parse::<IpAddr>\(\)\s*\{[\s\S]*?deny_code\(ip\)[\s\S]*?Some\(code\)\s*=>\s*Err\(EgressDenied\s*\{\s*code\s*\}\)/,
      'egress_guard.rs check_endpoint_host does not reject non-public IP literals',
    ],
    [
      /name\s*==\s*"localhost"\s*\|\|\s*name\.ends_with\("\.localhost"\)[\s\S]*?ip_loopback/,
      'egress_guard.rs check_endpoint_host does not reject localhost names',
    ],
  ])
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
  let backendImpl
  try {
    backendImpl = rustImplBody(pgSource, /impl\s+PgBackend\s*\{/, 'PgBackend')
  } catch {
    missing.push('pg.rs PgBackend implementation not found')
  }
  const backendSource = backendImpl ?? ''
  let buildClient
  try {
    buildClient = rustFunctionBody(backendSource, 'build_client')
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
    execute = rustFunctionBody(backendSource, 'execute')
  } catch {
    missing.push('pg.rs execute function not found')
  }
  if (execute !== undefined) {
    missing.push(
      ...missingRequirements(execute, [
        [
          /let\s+pinned\s*=\s*self\.pinned_gateway\.as_deref\(\)\s*==\s*Some\(endpoint\)\s*;/,
          'pg.rs no longer limits the private-gateway exception to an exact endpoint match',
        ],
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
  for (const [constructor, expectedArgs] of [
    ['new', 'creds, true, None'],
    ['new_with_pinned_gateway', 'creds, true, pinned_gateway'],
  ]) {
    try {
      const body = rustFunctionBody(backendSource, constructor)
      if (
        !new RegExp(`Self::with_egress_policy\\(${expectedArgs.replaceAll(' ', '\\s*')}\\)`).test(
          body
        )
      ) {
        missing.push(`pg.rs ${constructor} no longer enables public egress enforcement`)
      }
    } catch {
      missing.push(`pg.rs ${constructor} constructor not found`)
    }
  }
  try {
    const withPolicy = rustFunctionBody(backendSource, 'with_egress_policy')
    if (!/Self::build_client\(enforce_public\)/.test(withPolicy)) {
      missing.push('pg.rs does not thread public egress enforcement into the tenant HTTP client')
    }
  } catch {
    missing.push('pg.rs with_egress_policy function not found')
  }
  if (missing.length > 0) throw new Error(missing.join('; '))
}

/** Edge host equality is the one place where a leading `*.` means wildcard
 * matching. Prefix and contains must stay literal string operations even for
 * wildcard-looking values; otherwise a literal `*.example.org` prefix rule
 * silently becomes a subdomain equality rule. */
export function validateEdgeSecurityHostOperatorsSource(edgeSecuritySource) {
  const missing = []
  if (
    !/edge_security_host_operators_are_explicit_for_wildcards_and_literals/.test(edgeSecuritySource)
  ) {
    missing.push(
      'edge_security.rs no longer carries the wildcard/literal host operator regression test'
    )
  }

  let hostEquals
  try {
    hostEquals = rustFunctionBody(edgeSecuritySource, 'host_equals')
  } catch {
    missing.push('edge_security.rs host_equals function not found')
  }
  if (hostEquals !== undefined) {
    missing.push(
      ...missingRequirements(hostEquals, [
        [
          /value\.strip_prefix\("\*\."\)/,
          'edge_security.rs host equality no longer recognizes the explicit *. wildcard form',
        ],
        [
          /host\s*\.strip_suffix\(suffix\)[\s\S]*?ends_with\('\.'\)/,
          'edge_security.rs wildcard host equality no longer requires a subdomain boundary',
        ],
        [/host\s*==\s*value/, 'edge_security.rs non-wildcard host equality is no longer exact'],
      ])
    )
  }

  let matches
  try {
    matches = rustFunctionBody(edgeSecuritySource, 'matches')
  } catch {
    missing.push('edge_security.rs Visitor::matches function not found')
  }
  if (matches !== undefined) {
    missing.push(
      ...missingRequirements(matches, [
        [
          /Field::Host\s*=>\s*Some\(if\s+matches!\(c\.op,\s*Op::Is\s*\|\s*Op::Not\)/,
          'edge_security.rs no longer limits wildcard host equality to the is/not operators',
        ],
        [
          /host_equals\(self\.host,\s*value\)/,
          'edge_security.rs host is/not no longer uses the explicit wildcard equality helper',
        ],
        [
          /Op::Prefix\s*=>\s*s\.starts_with\(value\)/,
          'edge_security.rs text prefix matching is no longer a literal starts_with operation',
        ],
        [
          /Op::Contains\s*=>\s*s\.contains\(value\)/,
          'edge_security.rs text contains matching is no longer a literal contains operation',
        ],
        [
          /else\s*\{\s*text\(self\.host\)\s*\}/,
          'edge_security.rs host prefix/contains no longer falls back to literal string matching',
        ],
      ])
    )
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
  const egressGuardSource = readFileSync(join(upstream, 'of-provider/src/egress_guard.rs'), 'utf8')
  validatePublicOnlyResolverSource(egressGuardSource)
  validateEndpointHostGuardSource(egressGuardSource)
}

export function readEdgeSecurityHostOperators(upstream) {
  validateEdgeSecurityHostOperatorsSource(
    readFileSync(join(upstream, 'of-host/src/edge_security.rs'), 'utf8')
  )
}
