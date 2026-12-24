import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'

const cryptoMock = vi.hoisted(() => ({
  comparisons: [] as Array<{ left: string; right: string }>,
  result: undefined as boolean | undefined,
}))

vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>()
  const text = (value: NodeJS.ArrayBufferView): string =>
    Buffer.from(value as Uint8Array).toString('utf8')
  return {
    ...real,
    timingSafeEqual: (left: NodeJS.ArrayBufferView, right: NodeJS.ArrayBufferView): boolean => {
      cryptoMock.comparisons.push({ left: text(left), right: text(right) })
      if (cryptoMock.result !== undefined) return cryptoMock.result
      return real.timingSafeEqual(left, right)
    },
  }
})

const { createOAuthApp } = await import('./mcp/oauth.js')

const ADMIN_TOKEN = 'pkce-timing-admin-token'
const CLIENT_ID = `mcp_client_${'a'.repeat(24)}`
const REDIRECT_URI = 'http://127.0.0.1:39123/callback'
const RESOURCE = 'http://localhost/mcp'
const VERIFIER = `v${'a'.repeat(96)}`

const sha256Base64Url = (value: string): string =>
  createHash('sha256')
    .update(value)
    .digest('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/g, '')
const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex')

function oauthFixture(storedChallenge = sha256Base64Url(VERIFIER)) {
  const code = `mcp_code_${'c'.repeat(43)}`
  const insertedTokens: unknown[][] = []
  const clientRow = {
    client_id: CLIENT_ID,
    client_secret_hash: null,
    client_name: 'PKCE timing test client',
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: 'none',
    scope: 'mcp',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }
  const codeRow = {
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: 'mcp',
    resource: RESOURCE,
    code_challenge: storedChallenge,
    principal_type: 'admin',
    principal_id: 'admin',
    principal_credential: null,
    credential_fingerprint: sha256Hex(ADMIN_TOKEN),
    expires_at: new Date(Date.now() + 5 * 60_000),
    used_at: null,
  }
  const connection = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql === 'begin' || sql === 'commit' || sql === 'rollback') {
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('update plane_oauth_authorization_codes')) {
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('insert into plane_oauth_tokens')) {
        insertedTokens.push(params)
        return { rows: [], rowCount: 1 }
      }
      throw new Error(`unexpected transaction query: ${sql}`)
    },
    release: () => {},
  }
  const pool = {
    query: async (sql: string) => {
      if (sql.includes('from plane_oauth_clients')) return { rows: [clientRow], rowCount: 1 }
      if (sql.includes('from plane_oauth_authorization_codes')) {
        return { rows: [codeRow], rowCount: 1 }
      }
      throw new Error(`unexpected pool query: ${sql}`)
    },
    connect: async () => connection,
  } as unknown as Pool
  const app = createOAuthApp(
    {
      pool,
      adminToken: ADMIN_TOKEN,
      secrets: {
        encrypt: (value: string) => value,
        decrypt: (value: string) => value,
        encryptBytes: (value: Uint8Array) => Buffer.from(value),
        decryptBytes: (value: Uint8Array) => Buffer.from(value),
        decryptLegacyForMigration: (value: string) => value,
        isEncrypted: () => true,
        hmacSha256Hex: () => '',
      },
    },
    {
      enabled: true,
      publicUrl: RESOURCE,
      allowedOrigins: [],
      accessTokenTtlS: 3600,
      refreshTokenTtlS: 86_400,
    }
  )
  return { app, code, insertedTokens }
}

async function exchangeCode(
  fixture: ReturnType<typeof oauthFixture>,
  verifier: string
): Promise<Response> {
  return fixture.app.request('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      code: fixture.code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    }).toString(),
  })
}

beforeEach(() => {
  cryptoMock.comparisons.length = 0
  cryptoMock.result = undefined
})

describe('MCP OAuth PKCE verification', () => {
  it('uses timingSafeEqual for the computed and stored code challenges', async () => {
    const fixture = oauthFixture()
    const response = await exchangeCode(fixture, VERIFIER)

    expect(response.status).toBe(200)
    expect(cryptoMock.comparisons).toContainEqual({
      left: sha256Base64Url(VERIFIER),
      right: sha256Base64Url(VERIFIER),
    })
    expect(fixture.insertedTokens).toHaveLength(1)
  })

  it('uses the constant-time comparison result to accept or reject the exchange', async () => {
    cryptoMock.result = false
    const fixture = oauthFixture()
    const response = await exchangeCode(fixture, VERIFIER)

    expect(response.status).toBe(400)
    expect(((await response.json()) as { error?: string }).error).toBe('invalid_grant')
    expect(cryptoMock.comparisons).toContainEqual({
      left: sha256Base64Url(VERIFIER),
      right: sha256Base64Url(VERIFIER),
    })
    expect(fixture.insertedTokens).toHaveLength(0)
  })

  it('rejects a same-length mismatch through the constant-time comparison', async () => {
    const fixture = oauthFixture()
    const wrongVerifier = `w${'a'.repeat(96)}`
    const response = await exchangeCode(fixture, wrongVerifier)

    expect(response.status).toBe(400)
    expect(((await response.json()) as { error?: string }).error).toBe('invalid_grant')
    expect(cryptoMock.comparisons).toContainEqual({
      left: sha256Base64Url(wrongVerifier),
      right: sha256Base64Url(VERIFIER),
    })
    expect(fixture.insertedTokens).toHaveLength(0)
  })

  it('rejects a stored challenge with a mismatched length without throwing', async () => {
    const malformedChallenge = `${sha256Base64Url(VERIFIER)}x`
    const fixture = oauthFixture(malformedChallenge)
    const response = await exchangeCode(fixture, VERIFIER)

    expect(response.status).toBe(400)
    expect(((await response.json()) as { error?: string }).error).toBe('invalid_grant')
    expect(
      cryptoMock.comparisons.some((comparison) => comparison.right === malformedChallenge)
    ).toBe(false)
    expect(fixture.insertedTokens).toHaveLength(0)
  })
})
