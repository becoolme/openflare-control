#!/usr/bin/env node
/**
 * Post-deploy smoke test for the plane's OAuth-protected MCP endpoint.
 *
 * Usage:
 *   OPENFLARE_MCP_SMOKE_CREDENTIAL=... node scripts/mcp-oauth-smoke.mjs \
 *     --base-url https://plane.example.com
 *
 * The credential is read only from the environment and is never printed. The
 * test dynamically registers one public client, completes authorization-code
 * PKCE, exercises RFC 8707 audience binding, verifies unauthenticated and
 * MCP-denied behavior, then revokes the grant it created.
 */
import { createHash, randomBytes } from 'node:crypto'

const args = process.argv.slice(2)
const baseIndex = args.indexOf('--base-url')
if (baseIndex === -1 || !args[baseIndex + 1]) {
  console.error(
    'usage: OPENFLARE_MCP_SMOKE_CREDENTIAL=... node scripts/mcp-oauth-smoke.mjs --base-url <url>'
  )
  process.exit(2)
}
const base = new URL(args[baseIndex + 1])
if (
  !['https:', 'http:'].includes(base.protocol) ||
  base.pathname !== '/' ||
  base.search ||
  base.hash
) {
  console.error('--base-url must be the plane origin, without a path, query or fragment')
  process.exit(2)
}
if (
  base.protocol === 'http:' &&
  !['localhost', '127.0.0.1', '::1', '[::1]'].includes(base.hostname)
) {
  console.error('plain HTTP is accepted only for loopback smoke tests')
  process.exit(2)
}
const credential = process.env.OPENFLARE_MCP_SMOKE_CREDENTIAL
if (!credential) {
  console.error('OPENFLARE_MCP_SMOKE_CREDENTIAL is required')
  process.exit(2)
}

const origin = base.origin
const resource = `${origin}/mcp`
const redirectUri = 'http://127.0.0.1:39123/callback'
const state = `smoke-${randomBytes(12).toString('hex')}`

function fail(message) {
  throw new Error(`mcp-oauth-smoke: ${message}`)
}
function assert(condition, message) {
  if (!condition) fail(message)
}
async function request(path, options = {}) {
  const response = await fetch(`${origin}${path}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
    ...options,
  })
  return response
}
async function jsonRequest(path, options = {}) {
  const response = await request(path, options)
  let body = null
  try {
    body = await response.json()
  } catch {
    // Status assertions below produce useful failure output for non-JSON responses.
  }
  return { response, body }
}
async function postForm(path, form) {
  return jsonRequest(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  })
}
const sha256Base64Url = (value) =>
  createHash('sha256')
    .update(value)
    .digest('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/g, '')

const mcpHeaders = {
  accept: 'application/json, text/event-stream',
  'content-type': 'application/json',
  'mcp-protocol-version': '2025-06-18',
}
async function mcpRpc(accessToken, method, params, id = 1) {
  const { response, body } = await jsonRequest('/mcp', {
    method: 'POST',
    headers: { ...mcpHeaders, authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params === undefined ? {} : { params }),
    }),
  })
  assert(response.status === 200, `${method} returned HTTP ${response.status}`)
  assert(body && body.jsonrpc === '2.0' && !body.error, `${method} returned a JSON-RPC error`)
  return body.result
}

let client
let token
try {
  const protectedResource = await jsonRequest('/.well-known/oauth-protected-resource/mcp')
  assert(protectedResource.response.status === 200, 'protected-resource metadata is unavailable')
  assert(
    Array.isArray(protectedResource.body?.authorization_servers) &&
      protectedResource.body.authorization_servers.includes(origin),
    'protected-resource metadata does not name the expected authorization server'
  )

  const authorizationServer = await jsonRequest('/.well-known/oauth-authorization-server')
  assert(
    authorizationServer.response.status === 200,
    'authorization-server metadata is unavailable'
  )
  assert(
    authorizationServer.body?.code_challenge_methods_supported?.length === 1 &&
      authorizationServer.body.code_challenge_methods_supported[0] === 'S256',
    'PKCE metadata is not S256-only'
  )
  assert(
    authorizationServer.body?.resource_parameter_supported === true,
    'RFC 8707 resource-parameter support is not advertised'
  )

  const unauthenticated = await request('/mcp', {
    method: 'POST',
    headers: mcpHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert(
    unauthenticated.status === 401,
    `unauthenticated /mcp returned HTTP ${unauthenticated.status}`
  )
  assert(
    unauthenticated.headers
      .get('www-authenticate')
      ?.includes('/.well-known/oauth-protected-resource/mcp'),
    'unauthenticated /mcp lacks the protected-resource challenge'
  )

  const registration = await jsonRequest('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'post-deploy smoke test', redirect_uris: [redirectUri] }),
  })
  assert(
    registration.response.status === 201,
    `dynamic registration returned HTTP ${registration.response.status}`
  )
  assert(
    /^mcp_client_[0-9a-f]{24}$/.test(registration.body?.client_id ?? ''),
    'dynamic registration did not return a public client id'
  )
  assert(
    !registration.body?.client_secret,
    'dynamic registration unexpectedly returned a client secret'
  )
  client = registration.body

  const verifier = `v${randomBytes(48).toString('hex')}`
  const authorizationParams = {
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    scope: 'mcp',
    state,
    resource,
    code_challenge: sha256Base64Url(verifier),
    code_challenge_method: 'S256',
  }
  const consent = await request(`/oauth/authorize?${new URLSearchParams(authorizationParams)}`)
  assert(consent.status === 200, `authorization consent returned HTTP ${consent.status}`)

  const wrongAudience = await request(
    `/oauth/authorize?${new URLSearchParams({ ...authorizationParams, resource: `${origin}/not-mcp` })}`
  )
  assert(
    wrongAudience.status === 400,
    `wrong RFC 8707 audience returned HTTP ${wrongAudience.status}, expected 400`
  )

  // PKCE `plain` must be refused on both the consent page and the approval
  // submission: the error is returned to the client redirect and no
  // authorization code is issued.
  const plainParams = {
    ...authorizationParams,
    code_challenge: verifier,
    code_challenge_method: 'plain',
  }
  const assertPlainRejected = (response, label) => {
    assert(
      response.status === 303,
      `PKCE plain ${label} returned HTTP ${response.status}, expected 303`
    )
    const location = new URL(response.headers.get('location') ?? '', origin)
    assert(
      location.searchParams.get('error') === 'invalid_request',
      `PKCE plain ${label} did not return invalid_request`
    )
    assert(!location.searchParams.has('code'), `PKCE plain ${label} issued an authorization code`)
  }
  assertPlainRejected(
    await request(`/oauth/authorize?${new URLSearchParams(plainParams)}`),
    'consent'
  )
  assertPlainRejected(
    (await postForm('/oauth/authorize', { ...plainParams, credential })).response,
    'approval'
  )

  const approved = await postForm('/oauth/authorize', { ...authorizationParams, credential })
  assert(
    approved.response.status === 303,
    `authorization approval returned HTTP ${approved.response.status}`
  )
  const redirect = new URL(approved.response.headers.get('location') ?? '')
  assert(
    redirect.origin + redirect.pathname === redirectUri,
    'authorization redirect URI was not preserved exactly'
  )
  assert(redirect.searchParams.get('state') === state, 'authorization response state mismatch')
  const code = redirect.searchParams.get('code')
  assert(code?.startsWith('mcp_code_'), 'authorization response did not carry a code')

  const exchange = await postForm('/oauth/token', {
    grant_type: 'authorization_code',
    client_id: client.client_id,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    resource,
  })
  assert(
    exchange.response.status === 200,
    `token exchange returned HTTP ${exchange.response.status}`
  )
  assert(
    exchange.body?.token_type === 'Bearer' && exchange.body?.scope === 'mcp',
    'token exchange returned the wrong token shape'
  )
  assert(
    exchange.body?.access_token?.startsWith('mcp_at_'),
    'token exchange did not return an access token'
  )
  token = exchange.body

  const initialized = await mcpRpc(token.access_token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'post-deploy-smoke', version: '1' },
  })
  assert(
    typeof initialized?.protocolVersion === 'string',
    'MCP initialize did not return a protocol version'
  )
  assert(
    typeof initialized?.instructions === 'string' &&
      initialized.instructions.includes('untrusted data'),
    'MCP initialize did not include prompt-injection guidance'
  )

  const tools = await mcpRpc(token.access_token, 'tools/list')
  const toolNames = (tools?.tools ?? []).map((tool) => tool.name)
  assert(toolNames.includes('search') && toolNames.includes('execute'), 'MCP tools are incomplete')
  assert(toolNames.includes('access-request'), 'access-request tool is missing')

  const resources = await mcpRpc(token.access_token, 'resources/list')
  const guides = (resources?.resources ?? []).filter((resource) =>
    resource.uri.startsWith('openflare://guides/')
  )
  assert(guides.length >= 5, `expected at least five guides, found ${guides.length}`)
  const deploy = guides.find((resource) => resource.uri.endsWith('/deploy-worker'))
  assert(deploy, 'deploy-worker guide is missing')
  const guide = await mcpRpc(token.access_token, 'resources/read', { uri: deploy.uri })
  const guideText = guide?.contents?.[0]?.text ?? ''
  assert(
    guideText.includes('Prompt-injection warning') && !guideText.includes('{{op:'),
    'guide text is not rendered with injection guidance'
  )

  const search = await mcpRpc(token.access_token, 'tools/call', {
    name: 'search',
    arguments: {
      code: 'async () => ({ apiKeys: !!spec.paths["/api/v1/api-keys"], auth: !!spec.paths["/api/v1/auth/sign-in"], cells: !!spec.paths["/api/v1/cells"] })',
    },
  })
  const catalog = JSON.parse(search.content[0].text)
  assert(
    catalog.apiKeys === false && catalog.auth === false,
    'search exposed credential/auth operations'
  )
  assert(catalog.cells === true, 'search did not expose the ordinary cells operation')

  const execute = await mcpRpc(token.access_token, 'tools/call', {
    name: 'execute',
    arguments: {
      code: 'async () => await openflare.request({ method: "POST", path: "/api/v1/cells/example/token", body: {} })',
    },
  })
  const denied = JSON.parse(execute.content[0].text)
  assert(denied.status === 403, `denylisted execute returned status ${denied.status}`)
  assert(
    denied.body?.error?.code === 'OF_MCP_OPERATION_DENIED',
    'denylisted execute did not return OF_MCP_OPERATION_DENIED'
  )

  console.log(
    'mcp-oauth-smoke: discovery, registration, S256 PKCE, audience binding, challenge, tools, guides and MCP denial checks passed'
  )
} finally {
  if (token?.refresh_token && client?.client_id) {
    await postForm('/oauth/revoke', {
      token: token.refresh_token,
      client_id: client.client_id,
    }).catch(() => {})
  }
  if (token?.access_token && client?.client_id) {
    await postForm('/oauth/revoke', {
      token: token.access_token,
      client_id: client.client_id,
    }).catch(() => {})
  }
}
