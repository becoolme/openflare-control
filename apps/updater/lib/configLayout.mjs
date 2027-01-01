import { lstat } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'

export function pathWithin(child, parent) {
  const childPath = resolve(child)
  const parentPath = resolve(parent)
  const prefix = parentPath.endsWith(sep) ? parentPath : `${parentPath}${sep}`
  return childPath === parentPath || childPath.startsWith(prefix)
}

export async function assertExternalConfigLayout({ envFile, configRoot, repoDir }) {
  if (!isAbsolute(envFile)) {
    throw new Error(`OPENFLARE_ENV_FILE must be an absolute path, got ${envFile}`)
  }
  if (!isAbsolute(configRoot)) {
    throw new Error(`OPENFLARE_CONFIG_ROOT must be an absolute path, got ${configRoot}`)
  }
  if (resolve(configRoot) === '/') {
    throw new Error('OPENFLARE_CONFIG_ROOT must not be the filesystem root')
  }
  if (pathWithin(envFile, repoDir)) {
    throw new Error(
      `authoritative env file ${envFile} is inside the release checkout ${repoDir}; migrate it outside the checkout (normally /var/lib/openflare/.env) before updating`
    )
  }
  if (pathWithin(configRoot, repoDir)) {
    throw new Error(
      `OPENFLARE_CONFIG_ROOT ${configRoot} is inside the release checkout ${repoDir}; move generated configuration outside the checkout before updating`
    )
  }

  let envInfo
  try {
    envInfo = await lstat(envFile)
  } catch (error) {
    throw new Error(
      `authoritative env file is not accessible at ${envFile}; mount the config root at the same host path in the updater container (${error instanceof Error ? error.message : String(error)})`,
      { cause: error }
    )
  }
  if (envInfo.isSymbolicLink()) {
    throw new Error(`refusing symlink authoritative env file: ${envFile}`)
  }
  if (!envInfo.isFile()) {
    throw new Error(`authoritative env path is not a regular file: ${envFile}`)
  }

  let rootInfo
  try {
    rootInfo = await lstat(configRoot)
  } catch (error) {
    throw new Error(
      `OPENFLARE_CONFIG_ROOT is not accessible at ${configRoot}; mount it at the same host path in the updater container (${error instanceof Error ? error.message : String(error)})`,
      { cause: error }
    )
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`OPENFLARE_CONFIG_ROOT must be a real directory, got ${configRoot}`)
  }
}
