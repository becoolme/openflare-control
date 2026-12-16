import { SUPPORTED_FRAMEWORKS, type AppBuildOverrides, type AppFramework } from './types.js'

const MAX_PATH_LENGTH = 256
const MAX_COMMAND_LENGTH = 512
const MAX_BUILD_ARGS = 64
const MAX_BUILD_ARG_VALUE = 4096

export interface ValidationOk<T> {
  readonly ok: true
  readonly value: T
}

export interface ValidationFailure {
  readonly ok: false
  readonly message: string
}

export type ValidationResult<T> = ValidationOk<T> | ValidationFailure

const PATH_SEGMENT = /^[A-Za-z0-9._@+-]+$/

/**
 * A relative, normalized path inside the app root. `.` is allowed for an output
 * directory but not for a Dockerfile path.
 */
export function validAppRelativePath(value: unknown, allowRoot = false): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  if (value.length > MAX_PATH_LENGTH || value.includes('\0')) return false
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false
  if (value === '.') return allowRoot
  const parts = value.split('/')
  if (parts.length === 0) return false
  return parts.every(
    (part) => part.length > 0 && part !== '.' && part !== '..' && PATH_SEGMENT.test(part)
  )
}

function singleLine(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= max &&
    !/[\0\r\n\\]/.test(value)
  )
}

export function parseDockerfilePath(value: string | null | undefined): ValidationResult<string> {
  const path = value ?? 'Dockerfile'
  if (!validAppRelativePath(path))
    return {
      ok: false,
      message: `Dockerfile path must be a relative path inside the app root: ${JSON.stringify(path)}`,
    }
  return { ok: true, value: path }
}

export function validateOverrides(
  value: AppBuildOverrides | null | undefined
): ValidationResult<AppBuildOverrides> {
  if (value === null || value === undefined) return { ok: true, value: {} }
  const overrides: AppBuildOverrides = {}
  if (value.framework !== null && value.framework !== undefined) {
    if (!SUPPORTED_FRAMEWORKS.includes(value.framework as AppFramework))
      return { ok: false, message: `Unsupported framework override: ${String(value.framework)}` }
    ;(overrides as { framework?: AppFramework }).framework = value.framework
  }
  for (const field of ['install', 'build', 'start'] as const) {
    const command = value[field]
    if (command === null || command === undefined) continue
    if (!singleLine(command, MAX_COMMAND_LENGTH))
      return {
        ok: false,
        message: `${field} override must be one line of at most ${MAX_COMMAND_LENGTH} characters`,
      }
    ;(overrides as Record<string, string>)[field] = command.trim()
  }
  if (value.outputDir !== null && value.outputDir !== undefined) {
    if (!validAppRelativePath(value.outputDir, true))
      return {
        ok: false,
        message: 'outputDir override must be a relative path inside the app root',
      }
    ;(overrides as { outputDir?: string }).outputDir = value.outputDir
  }
  if (value.port !== null && value.port !== undefined) {
    if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535)
      return { ok: false, message: 'port override must be an integer between 1 and 65535' }
    ;(overrides as { port?: number }).port = value.port
  }
  if (value.runtimeVersion !== null && value.runtimeVersion !== undefined) {
    if (
      typeof value.runtimeVersion !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(value.runtimeVersion)
    )
      return { ok: false, message: 'runtimeVersion override must be a single image tag component' }
    ;(overrides as { runtimeVersion?: string }).runtimeVersion = value.runtimeVersion
  }
  return { ok: true, value: overrides }
}

export function validateBuildArgs(
  value: Readonly<Record<string, string>> | null | undefined
): ValidationResult<Record<string, string>> {
  if (value === null || value === undefined) return { ok: true, value: {} }
  const entries = Object.entries(value)
  if (entries.length > MAX_BUILD_ARGS)
    return { ok: false, message: `At most ${MAX_BUILD_ARGS} build arguments are allowed` }
  const args: Record<string, string> = {}
  for (const [name, argValue] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name))
      return { ok: false, message: `Invalid build argument name: ${JSON.stringify(name)}` }
    if (
      typeof argValue !== 'string' ||
      argValue.length > MAX_BUILD_ARG_VALUE ||
      /[\0\r\n]/.test(argValue)
    )
      return { ok: false, message: `Invalid value for build argument ${name}` }
    args[name] = argValue
  }
  return { ok: true, value: args }
}
