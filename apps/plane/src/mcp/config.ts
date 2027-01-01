import {
  DEFAULT_CLIENT_REGISTRATION_TTL_S,
  DEFAULT_MAX_REGISTERED_CLIENTS,
  DEFAULT_REGISTRATION_GLOBAL_PER_WINDOW,
  type McpOauthConfig,
} from './oauth.js'

export function mcpConfigFromEnv(): Partial<McpOauthConfig> {
  const enabled = process.env.PLANE_MCP_ENABLED !== '0'
  const accessTokenTtlS = Number(process.env.PLANE_MCP_ACCESS_TOKEN_TTL_S ?? 3600)
  const refreshTokenTtlS = Number(process.env.PLANE_MCP_REFRESH_TOKEN_TTL_S ?? 30 * 24 * 3600)
  if (
    !Number.isSafeInteger(accessTokenTtlS) ||
    accessTokenTtlS < 60 ||
    accessTokenTtlS > 24 * 3600
  ) {
    throw new Error('PLANE_MCP_ACCESS_TOKEN_TTL_S must be an integer between 60 and 86400')
  }
  if (
    !Number.isSafeInteger(refreshTokenTtlS) ||
    refreshTokenTtlS < accessTokenTtlS ||
    refreshTokenTtlS > 180 * 24 * 3600
  ) {
    throw new Error(
      'PLANE_MCP_REFRESH_TOKEN_TTL_S must be an integer between the access TTL and 180 days'
    )
  }
  let publicUrl = process.env.PLANE_MCP_PUBLIC_URL
  if (publicUrl) {
    const parsed = new URL(publicUrl)
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error(
        'PLANE_MCP_PUBLIC_URL must be an absolute http(s) URL without credentials, query or fragment'
      )
    }
    if (
      parsed.protocol === 'http:' &&
      !['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname)
    ) {
      throw new Error('PLANE_MCP_PUBLIC_URL must use https except on loopback')
    }
    if (parsed.pathname === '/') parsed.pathname = '/mcp'
    if (parsed.pathname !== '/mcp')
      throw new Error('PLANE_MCP_PUBLIC_URL must be the externally visible /mcp endpoint')
    publicUrl = parsed.toString()
  }
  const allowedOrigins = (process.env.PLANE_MCP_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
    .map((origin) => new URL(origin).origin)
  const positiveInteger = (name: string, fallback: number, minimum: number, maximum: number) => {
    const value = Number(process.env[name] ?? fallback)
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
      throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`)
    }
    return value
  }
  const sandboxMaxConcurrent = positiveInteger('PLANE_MCP_SANDBOX_MAX_CONCURRENT', 4, 1, 128)
  const sandboxMaxConcurrentPerPrincipal = positiveInteger(
    'PLANE_MCP_SANDBOX_MAX_CONCURRENT_PER_PRINCIPAL',
    2,
    1,
    sandboxMaxConcurrent
  )
  return {
    enabled,
    publicUrl,
    allowedOrigins,
    accessTokenTtlS,
    refreshTokenTtlS,
    trustProxy: process.env.PLANE_MCP_TRUST_PROXY === '1',
    rateLimit: {
      windowMs: positiveInteger('PLANE_MCP_RATE_LIMIT_WINDOW_MS', 60_000, 1_000, 3_600_000),
      registerPerWindow: positiveInteger('PLANE_MCP_REGISTER_RATE_LIMIT', 20, 1, 10_000),
      authorizePerWindow: positiveInteger('PLANE_MCP_AUTHORIZE_RATE_LIMIT', 60, 1, 10_000),
      tokenPerWindow: positiveInteger('PLANE_MCP_TOKEN_RATE_LIMIT', 120, 1, 10_000),
      revokePerWindow: positiveInteger('PLANE_MCP_REVOKE_RATE_LIMIT', 60, 1, 10_000),
      mcpPerWindow: positiveInteger('PLANE_MCP_RATE_LIMIT', 240, 1, 100_000),
    },
    registrationGlobalPerWindow: positiveInteger(
      'PLANE_MCP_REGISTER_GLOBAL_RATE_LIMIT',
      DEFAULT_REGISTRATION_GLOBAL_PER_WINDOW,
      1,
      100_000
    ),
    maxRegisteredClients: positiveInteger(
      'PLANE_MCP_MAX_REGISTERED_CLIENTS',
      DEFAULT_MAX_REGISTERED_CLIENTS,
      1,
      1_000_000
    ),
    clientRegistrationTtlS: positiveInteger(
      'PLANE_MCP_CLIENT_REGISTRATION_TTL_S',
      DEFAULT_CLIENT_REGISTRATION_TTL_S,
      3600,
      365 * 24 * 3600
    ),
    sandboxMaxConcurrent,
    sandboxMaxConcurrentPerPrincipal,
  }
}
