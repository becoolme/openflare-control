/* eslint-disable @typescript-eslint/no-explicit-any -- compact JSON assertions in protocol tests */
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'

const databaseUrl = process.env.DATABASE_URL
const maybe = databaseUrl ? describe : describe.skip
const ADMIN_TOKEN = 'mcp-e2e-admin-token-0123456789abcdef'
const MCP_HEADERS = {
  accept: 'application/json, text/event-stream',
  'content-type': 'application/json',
  'mcp-protocol-version': '2025-06-18',
}

class MemoryBundles implements BundleStore {
  async put(): Promise<{ key: string; sha256: string }> {
    throw new Error('not used')
  }
  async get() {
    return null
  }
}

const sha256Base64Url = (value: string): string =>
  createHash('sha256')
    .update(value)
    .digest('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/g, '')

maybe('MCP OAuth and meta-tools', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl })
    await pool.query(
      'drop table if exists plane_oauth_tokens, plane_oauth_authorization_codes, plane_oauth_clients cascade'
    )
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: ADMIN_TOKEN,
      secrets: createSecretsCipher('mcp-e2e-secrets-key-0123456789'),
      mcp: {
        enabled: true,
        publicUrl: 'http://localhost/mcp',
        allowedOrigins: [],
        accessTokenTtlS: 3600,
        refreshTokenTtlS: 86400,
      },
    })
  })

  afterAll(async () => {
    await pool.end()
  })

  const postForm = async (
    path: string,
    form: Record<string, string>,
    headers: Record<string, string> = {}
  ) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(form).toString(),
    })

  const mcp = async (accessToken: string, method: string, params?: unknown, id: unknown = 1) => {
    const response = await app.request('/mcp', {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        ...(params === undefined ? {} : { params }),
      }),
    })
    return {
      status: response.status,
      body: (await response.json()) as any,
      headers: response.headers,
    }
  }

  const completeOAuthFlow = async (credential: string) => {
    const redirectUri = 'http://127.0.0.1:39123/callback'
    const registration = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Protocol test client', redirect_uris: [redirectUri] }),
    })
    expect(registration.status).toBe(201)
    const client = (await registration.json()) as any
    expect(client.client_id).toMatch(/^mcp_client_/)
    expect(client.client_secret).toBeUndefined()

    const verifier = `v${randomBytes(48).toString('hex')}`
    const challenge = sha256Base64Url(verifier)
    const authorizationParams = {
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirectUri,
      scope: 'mcp',
      state: 'state-123',
      resource: 'http://localhost/mcp',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }
    const consent = await app.request(
      `/oauth/authorize?${new URLSearchParams(authorizationParams)}`
    )
    expect(consent.status).toBe(200)
    expect(await consent.text()).toContain('Authorize OpenFlare MCP')

    const approved = await postForm('/oauth/authorize', { ...authorizationParams, credential })
    expect(approved.status).toBe(302)
    const redirect = new URL(approved.headers.get('location')!)
    expect(redirect.origin + redirect.pathname).toBe(redirectUri)
    expect(redirect.searchParams.get('state')).toBe('state-123')
    expect(redirect.searchParams.get('iss')).toBe('http://localhost')
    const code = redirect.searchParams.get('code')!
    expect(code).toMatch(/^mcp_code_/)

    const tokenResponse = await postForm('/oauth/token', {
      grant_type: 'authorization_code',
      client_id: client.client_id,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: 'http://localhost/mcp',
    })
    expect(tokenResponse.status).toBe(200)
    const token = (await tokenResponse.json()) as any
    expect(token.token_type).toBe('Bearer')
    expect(token.scope).toBe('mcp')
    expect(token.access_token).toMatch(/^mcp_at_/)
    expect(token.refresh_token).toMatch(/^mcp_rt_/)
    return { client, token }
  }

  it('publishes RFC 9728/OAuth discovery metadata and challenges unauthenticated MCP calls', async () => {
    const protectedResource = await app.request('/.well-known/oauth-protected-resource/mcp')
    expect(protectedResource.status).toBe(200)
    expect((await protectedResource.json()).authorization_servers).toEqual(['http://localhost'])

    const authorizationServer = await app.request('/.well-known/oauth-authorization-server')
    expect(authorizationServer.status).toBe(200)
    const metadata = (await authorizationServer.json()) as any
    expect(metadata.code_challenge_methods_supported).toEqual(['S256'])
    expect(metadata.resource_parameter_supported).toBe(true)
    expect(metadata.client_id_metadata_document_supported).toBe(true)

    const unauthorized = await app.request('/mcp', {
      method: 'POST',
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get('www-authenticate')).toContain('resource_metadata=')
    expect(unauthorized.headers.get('www-authenticate')).toContain(
      '/.well-known/oauth-protected-resource/mcp'
    )
  })

  it('completes dynamic registration, authorization-code PKCE, initialize and tools/list', async () => {
    const { token } = await completeOAuthFlow(ADMIN_TOKEN)
    const initialized = await mcp(token.access_token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    })
    expect(initialized.status).toBe(200)
    expect(initialized.body.result.protocolVersion).toBe('2025-06-18')
    expect(initialized.body.result.capabilities.tools).toEqual({ listChanged: false })

    const tools = await mcp(token.access_token, 'tools/list')
    expect(tools.body.result.tools.map((tool: any) => tool.name)).toEqual(['search', 'execute'])
  })

  it('searches the generated management catalog in a networkless sandbox', async () => {
    const { token } = await completeOAuthFlow(ADMIN_TOKEN)
    const response = await mcp(token.access_token, 'tools/call', {
      name: 'search',
      arguments: {
        code: 'async () => ({ count: spec.operations.length, createCell: spec.paths["/api/v1/cells"].post.operationId, network: typeof fetch, process: typeof process })',
      },
    })
    expect(response.status).toBe(200)
    expect(response.body.result.isError).toBeUndefined()
    const result = JSON.parse(response.body.result.content[0].text)
    expect(result.count).toBeGreaterThan(100)
    expect(result.createCell).toBe('post_cells')
    expect(result.network).toBe('undefined')
    expect(result.process).toBe('undefined')
  })

  it('executes in-process management calls without exposing the credential to guest code', async () => {
    const { token } = await completeOAuthFlow(ADMIN_TOKEN)
    const response = await mcp(token.access_token, 'tools/call', {
      name: 'execute',
      arguments: {
        code: `async () => {
          const before = typeof openflare.request
          const result = openflare.request({ method: 'GET', path: '/api/v1/cells' })
          return { before, status: result.status, cellsIsArray: Array.isArray(result.body.data.cells), authLeak: JSON.stringify(result.body).includes('${ADMIN_TOKEN}') }
        }`,
      },
    })
    expect(response.status).toBe(200)
    const result = JSON.parse(response.body.result.content[0].text)
    expect(result.before).toBe('function')
    expect(result.status).toBe(200)
    expect(result.cellsIsArray).toBe(true)
    expect(result.authLeak).toBe(false)
  })

  it('preserves the delegated API-key permission model inside execute', async () => {
    const keyResponse = await app.request('/api/v1/api-keys', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'mcp-scoped-test', scopes: ['cells:read'] }),
    })
    expect(keyResponse.status).toBe(201)
    const key = ((await keyResponse.json()) as any).data.key.token
    const { token } = await completeOAuthFlow(key)

    const allowed = await mcp(token.access_token, 'tools/call', {
      name: 'execute',
      arguments: {
        code: 'async () => openflare.request({ method: "GET", path: "/api/v1/cells" }).status',
      },
    })
    expect(JSON.parse(allowed.body.result.content[0].text)).toBe(200)

    const denied = await mcp(token.access_token, 'tools/call', {
      name: 'execute',
      arguments: {
        code: 'async () => openflare.request({ method: "GET", path: "/api/v1/cells/example/teams/example/workers" }).status',
      },
    })
    expect(JSON.parse(denied.body.result.content[0].text)).toBe(403)
  })

  it('rejects out-of-surface paths and credential/header smuggling', async () => {
    const { token } = await completeOAuthFlow(ADMIN_TOKEN)
    for (const request of [
      { method: 'GET', path: '/api/internal/clusters/x/desired' },
      { method: 'GET', path: '/api/v1/cells', headers: { authorization: 'Bearer attacker' } },
      { method: 'GET', path: '/api/v1/../api/internal' },
    ]) {
      const response = await mcp(token.access_token, 'tools/call', {
        name: 'execute',
        arguments: { code: `async () => openflare.request(${JSON.stringify(request)})` },
      })
      expect(response.body.result.isError).toBe(true)
    }
  })

  it('rotates refresh tokens once and revokes delegated access', async () => {
    const { client, token } = await completeOAuthFlow(ADMIN_TOKEN)
    const refreshed = await postForm('/oauth/token', {
      grant_type: 'refresh_token',
      client_id: client.client_id,
      refresh_token: token.refresh_token,
      resource: 'http://localhost/mcp',
    })
    expect(refreshed.status).toBe(200)
    const rotated = (await refreshed.json()) as any
    expect(rotated.access_token).not.toBe(token.access_token)
    expect(rotated.refresh_token).not.toBe(token.refresh_token)

    const reuse = await postForm('/oauth/token', {
      grant_type: 'refresh_token',
      client_id: client.client_id,
      refresh_token: token.refresh_token,
    })
    expect(reuse.status).toBe(400)

    expect((await mcp(rotated.access_token, 'ping')).body.result).toEqual({})
    const revoke = await postForm('/oauth/revoke', {
      client_id: client.client_id,
      token: rotated.access_token,
    })
    expect(revoke.status).toBe(200)
    const afterRevoke = await mcp(rotated.access_token, 'ping')
    expect(afterRevoke.status).toBe(401)
  })

  it('rejects malformed JSON-RPC, bad origin, disallowed methods and wrong PKCE verifiers', async () => {
    const { token } = await completeOAuthFlow(ADMIN_TOKEN)
    const malformed = await app.request('/mcp', {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${token.access_token}` },
      body: '{',
    })
    expect(malformed.status).toBe(400)

    const badOrigin = await app.request('/mcp', {
      method: 'POST',
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${token.access_token}`,
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(badOrigin.status).toBe(403)

    const get = await app.request('/mcp', {
      headers: { authorization: `Bearer ${token.access_token}` },
    })
    expect(get.status).toBe(405)

    const registration = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:39124/cb'] }),
    })
    const client = (await registration.json()) as any
    const verifier = `v${randomBytes(48).toString('hex')}`
    const params = {
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: 'http://127.0.0.1:39124/cb',
      code_challenge: sha256Base64Url(verifier),
      code_challenge_method: 'S256',
      resource: 'http://localhost/mcp',
    }
    const approved = await postForm('/oauth/authorize', { ...params, credential: ADMIN_TOKEN })
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!
    const wrongVerifier = await postForm('/oauth/token', {
      grant_type: 'authorization_code',
      client_id: client.client_id,
      code,
      redirect_uri: params.redirect_uri,
      code_verifier: `w${randomBytes(48).toString('hex')}`,
    })
    expect(wrongVerifier.status).toBe(400)
    expect(((await wrongVerifier.json()) as any).error).toBe('invalid_grant')
  })
})
