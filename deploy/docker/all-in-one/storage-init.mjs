// One-shot storage permission normalizer for the all-in-one stack.
//
// The runtime services that touch host state run as unprivileged users, so
// the host bind mounts and named volumes need stable ownership/modes before
// they start. This helper runs as root in a short-lived offline container
// (no network) and only adjusts permissions; it never reads or writes file
// contents. It is idempotent and covers both fresh installs and upgrades
// from releases whose files/volumes were root-owned.
//
// Fixed ids (mirrored by docker-compose.all-in-one.yml and the installer):
//   state group   10002  shared config-root/checkout group (backup/updater)
//   updater uid   1000   node user in the updater image (also plane/runner)
//   backup uid    10003  dedicated backup-runner user
//   edge gid      10004  cell-router token group
//   plane uid     1000   node user in the plane image
//   runner uid    1000   node user in the git-runner image

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lchownSync, lstatSync, readdirSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

export const STATE_GID = 10002
export const UPDATER_UID = 1000
export const PLANE_UID = 1000
export const RUNNER_UID = 1000
export const BACKUP_UID = 10003
export const EDGE_TOKEN_GID = 10004

const CONFIG_ROOT = process.env.OPENFLARE_STORAGE_INIT_CONFIG_ROOT ?? '/config-root'
const CHECKOUT_DIR = process.env.OPENFLARE_STORAGE_INIT_CHECKOUT ?? '/checkout'
const WORKSPACE_DIR = process.env.OPENFLARE_STORAGE_INIT_WORKSPACE ?? '/workspace'
const UPDATER_STATE_DIR = process.env.OPENFLARE_STORAGE_INIT_STATE ?? '/state'
const BACKUP_DIR = process.env.OPENFLARE_STORAGE_INIT_BACKUPS ?? '/backups'
const ASSETS_DIR = process.env.OPENFLARE_STORAGE_INIT_ASSETS ?? '/assets'
const BUNDLES_DIR = process.env.OPENFLARE_STORAGE_INIT_BUNDLES ?? '/bundles'
const EDGE_DIR = process.env.OPENFLARE_STORAGE_INIT_EDGE ?? '/edge'

function bestEffort(operation, label) {
  try {
    operation()
  } catch (error) {
    const code = error?.code ?? ''
    // Docker Desktop filesystems do not always expose chown/chmod semantics.
    if (code === 'EPERM' || code === 'EINVAL' || code === 'ENOTSUP' || code === 'ENOSYS') {
      console.warn(`[storage-init] ${label}: ${error.message}`)
      return false
    }
    throw error
  }
  return true
}

function withGroupBits(mode, { write = true } = {}) {
  const ownerRead = mode & 0o400 ? 0o040 : 0
  const ownerWrite = mode & 0o200 ? 0o020 : 0
  const ownerExec = mode & 0o100 ? 0o010 : 0
  const group = ownerRead | (write ? ownerWrite : 0) | ownerExec
  return (mode & ~0o070) | group
}

function readPathInfo(path) {
  const info = lstatSync(path)
  return { info, mode: info.mode & 0o7777, uid: info.uid, gid: info.gid }
}

function walkTree(root, visit) {
  const rootInfo = lstatSync(root)
  visit(root, rootInfo, '')
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return
  for (const entry of readdirSync(root)) {
    const path = join(root, entry)
    const info = lstatSync(path)
    visit(path, info, relative(root, path))
    if (info.isDirectory() && !info.isSymbolicLink()) walkTree(path, visit)
  }
}

function normalizeConfigRoot() {
  if (!existsSync(CONFIG_ROOT)) {
    throw new Error(`config root ${CONFIG_ROOT} is not mounted`)
  }
  const root = readPathInfo(CONFIG_ROOT)
  if (root.info.isSymbolicLink() || !root.info.isDirectory()) {
    throw new Error(`config root ${CONFIG_ROOT} is not a real directory`)
  }
  bestEffort(() => lchownSync(CONFIG_ROOT, root.uid, STATE_GID), `chgrp ${CONFIG_ROOT}`)
  bestEffort(() => chmodSync(CONFIG_ROOT, 0o770), `chmod ${CONFIG_ROOT}`)

  for (const entry of readdirSync(CONFIG_ROOT)) {
    const path = join(CONFIG_ROOT, entry)
    const inspected = readPathInfo(path)
    if (inspected.info.isSymbolicLink()) continue
    if (inspected.info.isDirectory()) {
      const secretTree = entry === 'secrets' || entry === 'acme-ca'
      walkTree(path, (itemPath, item) => {
        if (item.isSymbolicLink()) return
        bestEffort(() => lchownSync(itemPath, item.uid, STATE_GID), `chgrp ${itemPath}`)
        const mode = item.mode & 0o7777
        if (item.isDirectory()) {
          // secrets/acme-ca are read-only for the state group; the rest of the
          // config tree (rendered config and operator reconcile state) may be
          // updated by the unprivileged updater.
          const desired = secretTree
            ? (mode & 0o700) | 0o050 | (mode & 0o005)
            : (mode & 0o700) | 0o070 | (mode & 0o005)
          bestEffort(() => chmodSync(itemPath, desired), `chmod ${itemPath}`)
        } else if (item.isFile()) {
          bestEffort(
            () => chmodSync(itemPath, withGroupBits(mode, { write: false })),
            `chmod ${itemPath}`
          )
        }
      })
      continue
    }
    if (inspected.info.isFile()) {
      bestEffort(() => lchownSync(path, inspected.uid, STATE_GID), `chgrp ${path}`)
      bestEffort(
        () => chmodSync(path, withGroupBits(inspected.mode, { write: false })),
        `chmod ${path}`
      )
    }
  }
}

function normalizeUpdaterState() {
  if (!existsSync(UPDATER_STATE_DIR)) return
  walkTree(UPDATER_STATE_DIR, (path, info) => {
    if (info.isSymbolicLink()) return
    bestEffort(() => lchownSync(path, UPDATER_UID, STATE_GID), `chown ${path}`)
    const mode = info.mode & 0o7777
    bestEffort(() => chmodSync(path, mode | (info.isDirectory() ? 0o700 : 0o600)), `chmod ${path}`)
  })
}

function normalizeBackupVolume() {
  if (!existsSync(BACKUP_DIR)) return
  const root = readPathInfo(BACKUP_DIR)
  if (root.info.isSymbolicLink() || !root.info.isDirectory()) return
  walkTree(BACKUP_DIR, (path, info) => {
    if (info.isSymbolicLink()) return
    // Keep each file's existing group (notably the plane-readable artifact
    // group 1000); only transfer ownership to the backup-runner uid.
    bestEffort(() => lchownSync(path, BACKUP_UID, info.gid), `chown ${path}`)
  })
  bestEffort(
    () => chmodSync(BACKUP_DIR, (root.mode & ~0o022) | 0o700 | 0o055),
    `chmod ${BACKUP_DIR}`
  )
}

function normalizePlaneStore(root) {
  if (!existsSync(root)) return
  const rootInfo = lstatSync(root)
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return
  walkTree(root, (path, info) => {
    if (info.isSymbolicLink()) return
    // The plane runs as uid 1000 and writes these stores; a volume first
    // created by this helper must still be writable by that user.
    bestEffort(() => lchownSync(path, PLANE_UID, STATE_GID), `chown ${path}`)
    const mode = info.mode & 0o7777
    if (info.isDirectory()) {
      // Setgid lets the plane's future subdirectories/files inherit the state
      // group; group read+traverse makes them archivable by backup-runner.
      const desired = (mode & 0o700) | 0o050 | 0o2000 | (mode & 0o005)
      bestEffort(() => chmodSync(path, desired), `chmod ${path}`)
    } else if (info.isFile()) {
      bestEffort(() => chmodSync(path, withGroupBits(mode, { write: false })), `chmod ${path}`)
    }
  })
}

function normalizeEdgeSecrets() {
  if (!existsSync(EDGE_DIR)) return
  const root = readPathInfo(EDGE_DIR)
  if (root.info.isSymbolicLink() || !root.info.isDirectory()) return
  bestEffort(() => lchownSync(EDGE_DIR, 0, EDGE_TOKEN_GID), `chgrp ${EDGE_DIR}`)
  bestEffort(() => chmodSync(EDGE_DIR, 0o750), `chmod ${EDGE_DIR}`)
  for (const entry of readdirSync(EDGE_DIR)) {
    const path = join(EDGE_DIR, entry)
    const inspected = readPathInfo(path)
    if (inspected.info.isSymbolicLink() || !inspected.info.isFile()) continue
    bestEffort(() => lchownSync(path, 0, EDGE_TOKEN_GID), `chgrp ${path}`)
    bestEffort(() => chmodSync(path, 0o640), `chmod ${path}`)
  }
}

function normalizeWorkspace() {
  if (!existsSync(WORKSPACE_DIR)) return
  const root = readPathInfo(WORKSPACE_DIR)
  if (root.info.isSymbolicLink() || !root.info.isDirectory()) return
  walkTree(WORKSPACE_DIR, (path, info) => {
    if (info.isSymbolicLink()) return
    // The runner enforces a private 0700 root owned by its uid (1000). Old
    // installs left root-owned trees behind; hand them to the runner user.
    bestEffort(() => lchownSync(path, RUNNER_UID, RUNNER_UID), `chown ${path}`)
    const mode = info.mode & 0o7777
    const desired = info.isDirectory() ? 0o700 : (mode & 0o700) | 0o600
    bestEffort(() => chmodSync(path, desired), `chmod ${path}`)
  })
}

function normalizeRelativePath(root, relativePath, expectedKind) {
  const normalized = relativePath.replaceAll('\\', '/')
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error(`refusing unsafe checkout path: ${relativePath}`)
  }
  const path = resolve(root, normalized)
  if (!path.startsWith(`${resolve(root)}${sep}`)) {
    throw new Error(`refusing checkout path outside root: ${relativePath}`)
  }
  let info
  try {
    info = lstatSync(path)
  } catch {
    return
  }
  if (info.isSymbolicLink()) return
  if (expectedKind === 'directory' ? !info.isDirectory() : !info.isFile()) return
  bestEffort(() => lchownSync(path, info.uid, STATE_GID), `chgrp ${path}`)
  const mode = info.mode & 0o7777
  const desired = withGroupBits(mode, { write: true }) | (expectedKind === 'directory' ? 0o010 : 0)
  bestEffort(() => chmodSync(path, desired), `chmod ${path}`)
}

function normalizeCheckout() {
  if (!existsSync(CHECKOUT_DIR)) return
  const root = readPathInfo(CHECKOUT_DIR)
  if (root.info.isSymbolicLink() || !root.info.isDirectory()) return
  bestEffort(() => lchownSync(CHECKOUT_DIR, root.uid, STATE_GID), `chgrp ${CHECKOUT_DIR}`)
  bestEffort(
    () => chmodSync(CHECKOUT_DIR, withGroupBits(root.mode, { write: true }) | 0o010),
    `chmod ${CHECKOUT_DIR}`
  )

  const dotGit = join(CHECKOUT_DIR, '.git')
  if (existsSync(dotGit)) {
    const gitInfo = lstatSync(dotGit)
    if (!gitInfo.isSymbolicLink() && gitInfo.isDirectory()) {
      walkTree(dotGit, (path, info) => {
        if (info.isSymbolicLink()) return
        bestEffort(() => lchownSync(path, info.uid, STATE_GID), `chgrp ${path}`)
        const mode = info.mode & 0o7777
        bestEffort(
          () =>
            chmodSync(
              path,
              withGroupBits(mode, { write: true }) | (info.isDirectory() ? 0o010 : 0)
            ),
          `chmod ${path}`
        )
      })
    }
  }

  let tracked = ''
  try {
    tracked = execFileSync(
      'git',
      ['-c', `safe.directory=${CHECKOUT_DIR}`, '-C', CHECKOUT_DIR, 'ls-files', '-z'],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }
    ).toString('utf8')
  } catch (error) {
    // An installation checkout is always a git tree; fail the init rather
    // than silently leaving the updater unable to switch releases.
    throw new Error(
      `unable to enumerate tracked checkout files: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  const seenDirs = new Set()
  for (const file of tracked.split('\0')) {
    if (!file) continue
    normalizeRelativePath(CHECKOUT_DIR, file, 'file')
    let parent = file
    while (parent.includes('/')) {
      parent = parent.slice(0, parent.lastIndexOf('/'))
      if (seenDirs.has(parent)) continue
      seenDirs.add(parent)
      normalizeRelativePath(CHECKOUT_DIR, parent, 'directory')
    }
  }
}

normalizeConfigRoot()
normalizeUpdaterState()
normalizeBackupVolume()
normalizePlaneStore(ASSETS_DIR)
normalizePlaneStore(BUNDLES_DIR)
normalizeEdgeSecrets()
normalizeWorkspace()
normalizeCheckout()
console.log('[storage-init] runtime storage permissions normalized')
