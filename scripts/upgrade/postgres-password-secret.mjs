import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function postgresPasswordSecretPath(configRoot) {
  return join(configRoot, 'secrets', 'postgres_password')
}

export function assertPostgresPasswordSecretMaterialized({ configRoot, expectedPassword }) {
  if (typeof expectedPassword !== 'string' || expectedPassword.length === 0) {
    throw new Error('expected POSTGRES_PASSWORD is missing from the materialized upgrade env')
  }
  const path = postgresPasswordSecretPath(configRoot)
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    throw new Error(
      `postgres_password secret was not materialized at ${path}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`postgres_password secret is not a regular file: ${path}`)
  }
  const mode = info.mode & 0o777
  if (mode !== 0o600) {
    throw new Error(
      `postgres_password secret mode is ${mode.toString(8)}, expected exactly 600: ${path}`
    )
  }
  if (readFileSync(path, 'utf8') !== expectedPassword) {
    throw new Error(`postgres_password secret content does not match POSTGRES_PASSWORD: ${path}`)
  }
  return { path, mode }
}
