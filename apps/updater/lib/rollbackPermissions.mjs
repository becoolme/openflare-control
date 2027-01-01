// One-shot permission restoration for a release rollback.
//
// Releases before #2000 validate the config root with strict owner-only
// modes and require directories to belong to the uid running reconcile.
// Current images normalize the config tree to shared state-group modes
// during storage-init (0640 files, 0770/0750 directories), so the
// unprivileged updater cannot restore what the older reconcile hook expects
// before it runs. This helper executes as root in a short-lived container and
// only changes ownership and modes: it never reads or writes file contents.
//
// Entries are opened with O_NOFOLLOW and checked with fstat before fchown/
// fchmod, so symlinks and raced replacements are never followed. On Linux
// children are opened through their parent's descriptor via /proc/self/fd.

import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
} from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

export const LEGACY_ENV_FILE_MODE = 0o600
export const LEGACY_SECRET_FILE_MODE = 0o600
export const LEGACY_CONFIG_ROOT_MODE = 0o700
export const LEGACY_SECRETS_DIR_MODE = 0o700
export const LEGACY_CONFIG_DIR_MODE = 0o755
export const LEGACY_ACME_CA_DIR_MODE = 0o700

const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fsConstants
const PROC_FD = existsSync('/proc/self/fd') ? '/proc/self/fd' : null
const CHOWN_UNSUPPORTED = new Set(['EPERM', 'EINVAL', 'ENOTSUP', 'ENOSYS'])

function assertAbsoluteNormalizedPath(path, key) {
  if (typeof path !== 'string' || path.length === 0 || !isAbsolute(path)) {
    throw new Error(`${key} must be an absolute path`)
  }
  if (/[\0\r\n]/.test(path)) {
    throw new Error(`${key} contains a control character`)
  }
  if (path === '/' || resolve(path) !== path) {
    throw new Error(`${key} must be a normalized non-root path: ${path}`)
  }
}

function vanished(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
}

/** Open `path` without following a symlink in its final component and check
 *  that it is the expected kind. Returns null for a symlink, a vanished
 *  entry or a different entry type. */
function openEntry(path, kind) {
  let fd
  try {
    fd = openSync(
      path,
      O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (kind === 'directory' ? O_DIRECTORY : 0)
    )
  } catch (error) {
    if (
      error?.code === 'ELOOP' ||
      error?.code === 'ENXIO' ||
      error?.code === 'ENOENT' ||
      error?.code === 'ENOTDIR'
    ) {
      return null
    }
    throw error
  }
  let info
  try {
    info = fstatSync(fd)
  } catch (error) {
    closeSync(fd)
    throw error
  }
  if (kind === 'directory' ? !info.isDirectory() : !info.isFile()) {
    closeSync(fd)
    return null
  }
  return { fd, info }
}

function openRequired(path, kind, label) {
  let opened
  try {
    opened = openEntry(path, kind)
  } catch (error) {
    throw new Error(
      `${label} is not accessible at ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  }
  if (!opened) {
    let info = null
    try {
      info = lstatSync(path)
    } catch {
      // Report the generic type/access error below.
    }
    if (info?.isSymbolicLink()) throw new Error(`${label} must not be a symlink: ${path}`)
    throw new Error(`${label} must be a real ${kind}: ${path}`)
  }
  return opened
}

function applyPlan(opened, plan, label, summary, warn) {
  if (!plan) return
  if (plan.uid !== undefined && opened.info.uid !== plan.uid) {
    try {
      fchownSync(opened.fd, plan.uid, -1)
      summary.chowned += 1
    } catch (error) {
      if (!CHOWN_UNSUPPORTED.has(error?.code)) throw error
      summary.chownSkipped += 1
      warn(
        `rollback-permissions: cannot chown ${label}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }
  if (plan.mode !== undefined) {
    const current = fstatSync(opened.fd).mode & 0o7777
    if (current !== plan.mode) {
      fchmodSync(opened.fd, plan.mode)
      summary.chmodded += 1
    }
  }
}

function walkOpened(directory, label, relativePath, plans, summary, warn) {
  try {
    applyPlan(directory, plans.directory(directory.info, relativePath), label, summary, warn)
    let names
    try {
      names = readdirSync(PROC_FD ? `${PROC_FD}/${directory.fd}` : label)
    } catch (error) {
      if (vanished(error)) return
      throw error
    }
    for (const name of names) {
      const childPath = PROC_FD ? `${PROC_FD}/${directory.fd}/${name}` : join(label, name)
      const childLabel = join(label, name)
      const childRelative = relativePath ? `${relativePath}/${name}` : name
      let info
      try {
        info = lstatSync(childPath)
      } catch (error) {
        if (vanished(error)) continue
        throw error
      }
      if (info.isSymbolicLink()) {
        summary.skippedSymlinks += 1
        continue
      }
      if (info.isDirectory()) {
        const child = openEntry(childPath, 'directory')
        if (!child) continue
        walkOpened(child, childLabel, childRelative, plans, summary, warn)
      } else if (info.isFile()) {
        const child = openEntry(childPath, 'file')
        if (!child) continue
        try {
          applyPlan(child, plans.file(child.info, childRelative), childLabel, summary, warn)
        } finally {
          closeSync(child.fd)
        }
      }
    }
  } finally {
    closeSync(directory.fd)
  }
}

function walkTree(root, plans, summary, warn) {
  const opened = openEntry(root, 'directory')
  if (!opened) return false
  walkOpened(opened, root, '', plans, summary, warn)
  return true
}

/** Restore the pre-#2000 ownership/modes so the previous release's reconcile
 *  hook can validate the config root:
 *  - env file and secrets files: 0600 owned by the updater uid
 *  - config root, secrets and acme-ca directories: 0700 owned by the updater
 *  - config tree directories (including traefik-dynamic): 0755 owned by the
 *    updater; config files keep their modes
 *  The group is preserved. Symlinks are skipped, never followed. */
export function restoreLegacyConfigPermissions({
  configRoot,
  envFile,
  uid,
  warn = (line) => process.stderr.write(`${line}\n`),
}) {
  assertAbsoluteNormalizedPath(configRoot, 'config root')
  assertAbsoluteNormalizedPath(envFile, 'authoritative env file')
  if (!Number.isInteger(uid) || uid < 0 || uid > 0xffffffff) {
    throw new Error(`updater uid must be a non-negative integer, got ${uid}`)
  }
  const summary = {
    chowned: 0,
    chmodded: 0,
    chownSkipped: 0,
    skippedSymlinks: 0,
  }

  const root = openRequired(configRoot, 'directory', 'config root')
  try {
    applyPlan(root, { uid, mode: LEGACY_CONFIG_ROOT_MODE }, configRoot, summary, warn)
  } finally {
    closeSync(root.fd)
  }

  const env = openRequired(envFile, 'file', 'authoritative env file')
  try {
    applyPlan(env, { uid, mode: LEGACY_ENV_FILE_MODE }, envFile, summary, warn)
  } finally {
    closeSync(env.fd)
  }

  walkTree(
    join(configRoot, 'secrets'),
    {
      directory: () => ({ uid, mode: LEGACY_SECRETS_DIR_MODE }),
      file: () => ({ uid, mode: LEGACY_SECRET_FILE_MODE }),
    },
    summary,
    warn
  )

  walkTree(
    join(configRoot, 'config'),
    {
      directory: () => ({ uid, mode: LEGACY_CONFIG_DIR_MODE }),
      file: (info) => ({ uid, mode: info.mode & 0o7777 }),
    },
    summary,
    warn
  )

  walkTree(
    join(configRoot, 'acme-ca'),
    {
      directory: () => ({ uid, mode: LEGACY_ACME_CA_DIR_MODE }),
      file: (info) => ({ uid, mode: info.mode & 0o7777 }),
    },
    summary,
    warn
  )

  return summary
}
