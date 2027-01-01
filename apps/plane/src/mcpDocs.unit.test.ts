import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { createAdminApp } from './admin/index.js'
import { buildManagementCatalog } from './mcp/catalog.js'
import { createOAuthApp, type McpOauthConfig } from './mcp/oauth.js'
import { credentialFingerprint } from './mcp/principal.js'
import { createMcpApp } from './mcp/server.js'

/**
 * Documentation contract for the terminal walkthrough in `docs/mcp.md`.
 *
 * The guide promises a specific on-ramp: which credentials `/mcp` refuses, the
 * exact request sequence from registration to `tools/list` and one read-only
 * `execute`, and the error shape at every step. This suite executes those
 * requests against the real Hono apps and fails if the guide drifts from the
 * implementation in either direction.
 */
const doc = readFileSync(new URL('../../../docs/mcp.md', import.meta.url), 'utf8')

const ADMIN_TOKEN = 'mcp-docs-admin-token-0123456789abcdef'
const ACCESS_TOKEN = `mcp_at_${'a'.repeat(43)}`
const RESOURCE = 'http://localhost/mcp'
const REDIRECT_URI = 'http://127.0.0.1:39123/callback'
const CLIENT_ID = 'mcp_client_0000000000000000000000aa'
const CODE = 'mcp_code_docs_walkthrough'
const VERIFIER = 'docs-walkthrough-verifier-0123456789abcdefghij'
const MCP_HEADERS = {
  accept: 'application/json, text/event-stream',
  'content-type': 'application/json',
  'mcp-protocol-version': '2025-06-18',
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')
const base64url = (value: string): string =>
  createHash('sha256')
    .update(value)
    .digest('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/g, '')

const tokenRow = {
  access_token_hash: sha256(ACCESS_TOKEN),
  refresh_token_hash: null,
  client_id: CLIENT_ID,
  resource: RESOURCE,
  scope: 'mcp',
  principal_type: 'admin',
  principal_id: 'admin',
  principal_credential: null,
  credential_fingerprint: credentialFingerprint(ADMIN_TOKEN),
  authorization_code_hash: null,
  access_token_expires_at: new Date(Date.now() + 3_600_000),
  refresh_token_expires_at: new Date(Date.now() + 86_400_000),
  revoked_at: null,
  replaced_by_hash: null,
}

const clientRow = {
  client_id: CLIENT_ID,
  client_secret_hash: null,
  client_name: 'terminal walkthrough',
  redirect_uris: [REDIRECT_URI],
  token_endpoint_auth_method: 'none',
  scope: 'mcp',
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
}

const codeRow = (usedAt: Date | null) => ({
  code_hash: sha256(CODE),
  client_id: CLIENT_ID,
  redirect_uri: REDIRECT_URI,
  scope: 'mcp',
  resource: RESOURCE,
  code_challenge: base64url(VERIFIER),
  principal_type: 'admin',
  principal_id: 'admin',
  principal_credential: null,
  credential_fingerprint: credentialFingerprint(ADMIN_TOKEN),
  expires_at: new Date(Date.now() + 300_000),
  used_at: usedAt,
})

/** Answers only the lookups the walkthrough needs; every other statement
 * returns an empty result, which is what a fresh local plane returns. */
function fakePool(
  rows: {
    token?: unknown
    client?: unknown
    code?: unknown
    registrationWindowCount?: number
  } = {}
) {
  const client = {
    query: async (text: string) => {
      if (/from plane_oauth_clients\s+where created_at >= now\(\)/.test(text)) {
        return { rows: [{ n: rows.registrationWindowCount ?? 0 }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
    release: () => undefined,
  }
  return {
    connect: async () => client,
    query: async (text: string, values: unknown[] = []) => {
      if (/from plane_oauth_tokens where access_token_hash/.test(text)) {
        const row = rows.token
        return { rows: row && values[0] === tokenRow.access_token_hash ? [row] : [], rowCount: 1 }
      }
      if (/from plane_oauth_clients\s+where\s+client_id/.test(text)) {
        const row = rows.client
        return { rows: row && values[0] === CLIENT_ID ? [row] : [], rowCount: 1 }
      }
      if (/from plane_oauth_authorization_codes where code_hash/.test(text)) {
        const row = rows.code
        return { rows: row && values[0] === codeRow(null).code_hash ? [row] : [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
  }
}

const secrets = {
  encrypt: (value: string) => value,
  decrypt: (value: string) => value,
  encryptBytes: (value: Uint8Array) => Buffer.from(value),
  decryptBytes: (value: Uint8Array) => Buffer.from(value),
  decryptLegacyForMigration: (value: string) => value,
  isEncrypted: () => false,
  hmacSha256Hex: () => '0'.repeat(64),
}

const config: McpOauthConfig = {
  enabled: true,
  publicUrl: RESOURCE,
  allowedOrigins: [],
  accessTokenTtlS: 3600,
  refreshTokenTtlS: 86_400,
}

function buildApp(
  rows: Parameters<typeof fakePool>[0] = {},
  overrides: Partial<McpOauthConfig> = {}
) {
  const pool = fakePool(rows)
  const deps = { pool: pool as never, adminToken: ADMIN_TOKEN, secrets }
  const adminApp = createAdminApp({ pool, adminToken: ADMIN_TOKEN, secrets } as never)
  const app = new Hono()
  app.route('/', createOAuthApp(deps, { ...config, ...overrides }))
  app.route(
    '/',
    createMcpApp(adminApp, buildManagementCatalog(adminApp), deps, { ...config, ...overrides })
  )
  return app
}

const app = buildApp({ token: tokenRow, client: clientRow })

const mcpRequest = (
  body: unknown,
  init: { token?: string | null; headers?: Record<string, string> } = {}
) => {
  const token = init.token === undefined ? ACCESS_TOKEN : init.token
  const headers: Record<string, string> = { ...MCP_HEADERS, ...init.headers }
  if (token) headers.authorization = `Bearer ${token}`
  return app.request('/mcp', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

const form = (values: Record<string, string>) => new URLSearchParams(values).toString()

describe('MCP terminal walkthrough documentation', () => {
  it('states the accepted and refused credential classes up front', () => {
    expect(doc).toContain('`/mcp` accepts exactly one credential class')
    for (const credential of ['PLANE_ADMIN_TOKEN', 'ofk_…', 'ofm_…', 'ofw_…', 'ofp_…']) {
      expect(doc).toContain(credential)
    }
    expect(doc).toContain('401 invalid_token')
    expect(doc).toContain('403 insufficient_scope')
  })

  it('names the endpoints and consent fields the walkthrough uses', () => {
    for (const endpoint of [
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
      '/oauth/register',
      '/oauth/authorize',
      '/oauth/token',
      '/oauth/revoke',
    ]) {
      expect(doc, endpoint).toContain(endpoint)
    }
    expect(doc).toContain('code_challenge_method=S256')
    expect(doc).toContain('--data-urlencode credential="$PLANE_ADMIN_TOKEN"')
    expect(doc).toContain('client_id_expires_at')
  })

  it('refuses the plane admin bearer with the documented challenge', async () => {
    const response = await mcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { token: ADMIN_TOKEN }
    )
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toContain(
      'resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"'
    )
    await expect(response.json()).resolves.toMatchObject({
      error: 'invalid_token',
      error_description: 'access token is invalid, expired or revoked',
    })
    expect(doc).toContain(
      '"error":"invalid_token","error_description":"access token is invalid, expired or revoked"'
    )
  })

  it('reaches tools/list with the documented request headers', async () => {
    const initialized = await mcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'curl', version: '0' },
      },
    })
    expect(initialized.status).toBe(200)
    await expect(initialized.json()).resolves.toMatchObject({
      result: {
        protocolVersion: '2025-06-18',
        serverInfo: { name: 'openflare-control-plane' },
      },
    })

    const listed = await mcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const tools = ((await listed.json()) as { result: { tools: { name: string }[] } }).result.tools
    expect(tools.map((tool) => tool.name)).toEqual(['search', 'execute', 'access-request'])

    for (const header of [
      'Authorization: Bearer $MCP_TOKEN',
      'Accept: application/json, text/event-stream',
      'MCP-Protocol-Version: 2025-06-18',
      'method":"tools/list"',
    ]) {
      expect(doc).toContain(header)
    }
  })

  it('runs the documented read-only execute and shows its result shape', async () => {
    const response = await mcpRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'execute',
        arguments: {
          code: 'async () => await openflare.request({ method: "GET", path: "/api/v1/cells" })',
        },
      },
    })
    expect(response.status).toBe(200)
    const result = (await response.json()) as {
      result: { content: { text: string }[] }
    }
    const text = result.result.content[0]?.text ?? ''
    expect(JSON.parse(text)).toMatchObject({ status: 200, ok: true, body: { data: { cells: [] } } })
    expect(doc).toContain('\\n  \\"status\\": 200')
    expect(doc).toContain('\\"cells\\": []')
  })

  it('denies credential-minting routes with the documented tool result', async () => {
    const response = await mcpRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'execute',
        arguments: {
          code: 'async () => await openflare.request({ method: "POST", path: "/api/v1/cells/example/token", body: {} })',
        },
      },
    })
    const result = (await response.json()) as { result: { content: { text: string }[] } }
    expect(JSON.parse(result.result.content[0]?.text ?? '{}')).toMatchObject({
      status: 403,
      body: { error: { code: 'OF_MCP_OPERATION_DENIED' } },
    })
    expect(doc).toContain('OF_MCP_OPERATION_DENIED')
  })

  it('matches every documented transport-level error shape', async () => {
    const cases: {
      name: string
      documented: string
      run: () => Response | Promise<Response>
      status: number
      check?: (response: Response) => Promise<void> | void
    }[] = [
      {
        name: 'missing bearer',
        documented: 'a valid MCP OAuth bearer token is required',
        run: () => mcpRequest({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token: null }),
        status: 401,
      },
      {
        name: 'wrong audience',
        documented: 'access token was issued for a different protected resource',
        run: () =>
          buildApp({ token: tokenRow }, { publicUrl: 'http://other.example/mcp' }).request('/mcp', {
            method: 'POST',
            headers: { ...MCP_HEADERS, authorization: `Bearer ${ACCESS_TOKEN}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
          }),
        status: 401,
      },
      {
        name: 'accept header',
        documented: 'Accept must include application/json and text/event-stream',
        run: () =>
          mcpRequest(
            { jsonrpc: '2.0', id: 1, method: 'ping' },
            { headers: { accept: 'application/json' } }
          ),
        status: 406,
      },
      {
        name: 'content type',
        documented: 'Content-Type must be application/json',
        run: () =>
          mcpRequest(
            { jsonrpc: '2.0', id: 1, method: 'ping' },
            { headers: { 'content-type': 'text/plain' } }
          ),
        status: 415,
      },
      {
        name: 'protocol version',
        documented: 'Unsupported protocol version',
        run: () =>
          mcpRequest(
            { jsonrpc: '2.0', id: 1, method: 'ping' },
            { headers: { 'mcp-protocol-version': '2020-01-01' } }
          ),
        status: 400,
        check: async (response) => {
          await expect(response.json()).resolves.toMatchObject({
            error: {
              code: -32022,
              data: { supported: ['2025-03-26', '2025-06-18', '2025-11-25'] },
            },
          })
        },
      },
      {
        name: 'batch request',
        documented: 'batch requests are not supported by this stateless MCP server',
        run: () => mcpRequest([{ jsonrpc: '2.0', id: 1, method: 'ping' }]),
        status: 400,
        check: async (response) => {
          await expect(response.json()).resolves.toMatchObject({ error: { code: -32600 } })
        },
      },
      {
        name: 'unknown method',
        documented: 'method not found:',
        run: () => mcpRequest({ jsonrpc: '2.0', id: 1, method: 'does/not/exist' }),
        status: 200,
        check: async (response) => {
          await expect(response.json()).resolves.toMatchObject({ error: { code: -32601 } })
        },
      },
      {
        name: 'unknown tool',
        documented: 'unknown tool:',
        run: () =>
          mcpRequest({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'nope', arguments: {} },
          }),
        status: 200,
        check: async (response) => {
          await expect(response.json()).resolves.toMatchObject({ error: { code: -32602 } })
        },
      },
    ]

    for (const testCase of cases) {
      const response = await testCase.run()
      expect(response.status, testCase.name).toBe(testCase.status)
      if (testCase.check) await testCase.check(response)
      expect(doc, testCase.name).toContain(testCase.documented)
    }

    const get = await app.request('/mcp', {
      method: 'GET',
      headers: { authorization: `Bearer ${ACCESS_TOKEN}` },
    })
    expect(get.status).toBe(405)
    expect(doc).toContain('method not allowed')
  })

  it('matches the documented credential-class and rate-limit failures', async () => {
    const revoked = await buildApp({
      token: { ...tokenRow, revoked_at: new Date() },
    }).request('/mcp', {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${ACCESS_TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(revoked.status).toBe(401)
    await expect(revoked.json()).resolves.toMatchObject({ error: 'invalid_token' })

    const wrongScope = await buildApp({ token: { ...tokenRow, scope: 'read' } }).request('/mcp', {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${ACCESS_TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(wrongScope.status).toBe(403)
    expect(wrongScope.headers.get('www-authenticate')).toContain('error="insufficient_scope"')
    await expect(wrongScope.json()).resolves.toMatchObject({ error: 'insufficient_scope' })

    const limited = buildApp({}, { rateLimit: { registerPerWindow: 1 } })
    const register = () =>
      limited.request('/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [REDIRECT_URI] }),
      })
    const created = await register()
    expect(created.status).toBe(201)
    await expect(created.json()).resolves.toMatchObject({
      client_id: expect.stringMatching(/^mcp_client_[0-9a-f]{24}$/),
      client_id_expires_at: expect.any(Number),
      token_endpoint_auth_method: 'none',
      scope: 'mcp',
    })
    const throttled = await register()
    expect(throttled.status).toBe(429)
    expect(throttled.headers.get('retry-after')).toBe('60')
    await expect(throttled.json()).resolves.toMatchObject({
      error: 'temporarily_unavailable',
      error_description: 'too many OAuth requests',
    })
    expect(doc).toContain('temporarily_unavailable')
    expect(doc).toContain('retry-after')

    const globalBudget = await buildApp({ registrationWindowCount: 1000 }).request(
      '/oauth/register',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [REDIRECT_URI] }),
      }
    )
    expect(globalBudget.status).toBe(429)
    await expect(globalBudget.json()).resolves.toMatchObject({
      error: 'temporarily_unavailable',
      error_description: 'too many client registrations',
    })
    expect(doc).toContain('too many client registrations')
  })

  it('matches every documented OAuth error shape', async () => {
    const serverMetadata = await app.request('/.well-known/oauth-authorization-server')
    expect(serverMetadata.status).toBe(200)
    await expect(serverMetadata.json()).resolves.toMatchObject({
      code_challenge_methods_supported: ['S256'],
      resource_parameter_supported: true,
      registration_endpoint: 'http://localhost/oauth/register',
      token_endpoint: 'http://localhost/oauth/token',
      revocation_endpoint: 'http://localhost/oauth/revoke',
    })

    const register = (body: unknown) =>
      app.request('/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    const assigned = await register({ client_id: CLIENT_ID, redirect_uris: [REDIRECT_URI] })
    expect(assigned.status).toBe(400)
    await expect(assigned.json()).resolves.toMatchObject({
      error: 'invalid_client_metadata',
      error_description: 'client_id is server-assigned',
    })
    expect(doc).toContain('client_id is server-assigned')

    const badRedirect = await register({ redirect_uris: [`${REDIRECT_URI}#fragment`] })
    expect(badRedirect.status).toBe(400)
    await expect(badRedirect.json()).resolves.toMatchObject({
      error: 'invalid_client_metadata',
      error_description: 'invalid redirect_uri',
    })
    expect(doc).toContain('invalid redirect_uri')

    const authorizeQuery = (overrides: Record<string, string> = {}) =>
      new URLSearchParams({
        response_type: 'code',
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        scope: 'mcp',
        resource: RESOURCE,
        ...overrides,
      }).toString()

    const noPkce = await app.request(`/oauth/authorize?${authorizeQuery()}`)
    expect(noPkce.status).toBe(303)
    const location = new URL(noPkce.headers.get('location') ?? '')
    expect(location.searchParams.get('error')).toBe('invalid_request')
    expect(location.searchParams.get('error_description')).toBe('PKCE S256 is required')
    expect(doc).toContain('PKCE S256 is required')

    const wrongResource = await app.request(
      `/oauth/authorize?${authorizeQuery({
        resource: 'http://localhost/not-mcp',
        code_challenge: base64url(VERIFIER),
        code_challenge_method: 'S256',
      })}`
    )
    expect(wrongResource.status).toBe(400)
    expect(await wrongResource.text()).toContain('resource does not match this MCP server')
    expect(doc).toContain('resource does not match this MCP server')

    const badCredential = await app.request('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form({
        ...Object.fromEntries(new URLSearchParams(authorizeQuery())),
        code_challenge: base64url(VERIFIER),
        code_challenge_method: 'S256',
        credential: 'not-a-credential',
      }),
    })
    expect(badCredential.status).toBe(401)
    expect(await badCredential.text()).toContain(
      'Credential was not recognized or is no longer active.'
    )
    expect(doc).toContain('Credential was not recognized or is no longer active.')

    const token = (values: Record<string, string>) =>
      app.request('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form(values),
      })

    const unknownClient = await token({
      grant_type: 'authorization_code',
      client_id: 'mcp_client_0000000000000000000000bb',
      code: CODE,
      redirect_uri: REDIRECT_URI,
      code_verifier: VERIFIER,
      resource: RESOURCE,
    })
    expect(unknownClient.status).toBe(401)
    await expect(unknownClient.json()).resolves.toMatchObject({
      error: 'invalid_client',
      error_description: 'unknown client',
    })
    expect(doc).toContain('unknown client')

    const unsupportedGrant = await token({ grant_type: 'password', client_id: CLIENT_ID })
    expect(unsupportedGrant.status).toBe(400)
    await expect(unsupportedGrant.json()).resolves.toMatchObject({
      error: 'unsupported_grant_type',
    })
    expect(doc).toContain('unsupported_grant_type')

    const revoke = await app.request('/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form({ token: ACCESS_TOKEN, client_id: CLIENT_ID }),
    })
    expect(revoke.status).toBe(200)
    expect(await revoke.text()).toBe('')
  })

  it('matches the documented PKCE and single-use code failures', async () => {
    const exchange = (verifier: string) =>
      app.request('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form({
          grant_type: 'authorization_code',
          client_id: CLIENT_ID,
          code: CODE,
          redirect_uri: REDIRECT_URI,
          code_verifier: verifier,
          resource: RESOURCE,
        }),
      })

    const wrongVerifier = await buildApp({ client: clientRow, code: codeRow(null) }).request(
      '/oauth/token',
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form({
          grant_type: 'authorization_code',
          client_id: CLIENT_ID,
          code: CODE,
          redirect_uri: REDIRECT_URI,
          code_verifier: `${VERIFIER}-wrong`,
          resource: RESOURCE,
        }),
      }
    )
    expect(wrongVerifier.status).toBe(400)
    await expect(wrongVerifier.json()).resolves.toMatchObject({
      error: 'invalid_grant',
      error_description: 'PKCE verification failed',
    })
    expect(doc).toContain('PKCE verification failed')

    const replay = await buildApp({ client: clientRow, code: codeRow(new Date()) }).request(
      '/oauth/token',
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form({
          grant_type: 'authorization_code',
          client_id: CLIENT_ID,
          code: CODE,
          redirect_uri: REDIRECT_URI,
          code_verifier: VERIFIER,
          resource: RESOURCE,
        }),
      }
    )
    expect(replay.status).toBe(400)
    await expect(replay.json()).resolves.toMatchObject({
      error: 'invalid_grant',
      error_description: 'authorization code was already used; the issued grant was revoked',
    })
    expect(doc).toContain('authorization code was already used; the issued grant was revoked')

    const unknownCode = await exchange(VERIFIER)
    expect(unknownCode.status).toBe(400)
    await expect(unknownCode.json()).resolves.toMatchObject({ error: 'invalid_grant' })
  })
})
