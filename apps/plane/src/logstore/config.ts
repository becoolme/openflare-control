import type { ClientIpMode, RequestBodyMode } from './types.js'

export const DEFAULT_LOGS_DIR = '/var/lib/openflare/plane-logs'
export const DEFAULT_LOGS_MAX_BYTES = 1024 * 1024 * 1024

export interface LogStoreConfig {
  dir: string
  retentionDays: number
  maxBytes: number
  clientIpMode: ClientIpMode
  requestBodyMode: RequestBodyMode
}

const int = (env: NodeJS.ProcessEnv, name: string, fallback: number): number => {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(raw)}`)
  }
  return value
}

export function logStoreConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LogStoreConfig {
  const mode = env.PLANE_LOGS_CLIENT_IP?.trim() || 'full'
  if (mode !== 'full' && mode !== 'truncate' && mode !== 'off') {
    throw new Error('PLANE_LOGS_CLIENT_IP must be full, truncate or off')
  }
  const retentionDays = int(env, 'PLANE_LOG_RETENTION_DAYS', 7)
  if (retentionDays > 365) throw new Error('PLANE_LOG_RETENTION_DAYS must be <= 365')
  const maxBytes = int(env, 'PLANE_LOGS_MAX_BYTES', DEFAULT_LOGS_MAX_BYTES)
  if (maxBytes !== 0 && maxBytes < 1024 * 1024) {
    throw new Error('PLANE_LOGS_MAX_BYTES must be 0 or at least 1048576')
  }
  const requestBodyMode = env.PLANE_LOGS_REQUEST_BODY?.trim() || 'allow'
  if (requestBodyMode !== 'allow' && requestBodyMode !== 'off') {
    throw new Error('PLANE_LOGS_REQUEST_BODY must be allow or off')
  }
  return {
    dir: env.PLANE_LOGS_DIR?.trim() || DEFAULT_LOGS_DIR,
    retentionDays,
    maxBytes,
    clientIpMode: mode,
    requestBodyMode,
  }
}
