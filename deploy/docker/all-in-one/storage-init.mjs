// One-shot storage permission normalizer for the all-in-one stack.
//
// The runtime services that touch host state run as unprivileged users, so
// the host bind mounts and named volumes need stable ownership/modes before
// they start. This helper runs as root in a short-lived offline container
// (no network) and adjusts permissions. Its one content write is the fixed
// host journald drop-in that caps SystemMaxUse (#2461), written only when
// the /host-journald bind mount is present. It is idempotent and covers both
// fresh installs and upgrades from releases whose files/volumes were
// root-owned.
//
// Unprivileged services may still be running (a later `compose up` reruns
// this one-shot) and can create, remove or swap entries while it walks.
// Therefore entries that vanish mid-walk are skipped, and ownership/modes are
// only ever changed through a descriptor opened with O_NOFOLLOW, so a path
// swapped for a symlink is never followed. On Linux every child is opened
// through its parent's descriptor (/proc/self/fd/N/name), so replacing an
// intermediate directory with a symlink cannot redirect the walk either.
//
// Fixed ids (mirrored by docker-compose.all-in-one.yml and the installer):
//   state group   10002  shared config-root/checkout group (backup/updater)
//   updater uid   1000   node user in the updater image (also plane/runner)
//   backup uid    10003  dedicated backup-runner user
//   edge gid      10004  cell-router token group
//   plane uid     1000   node user in the plane image
//   runner uid    1000   node user in the git-runner image

import { execFileSync } from 'node:child_process'
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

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

export const JOURNALD_DROPIN_NAME = '60-openflare.conf'
export const JOURNALD_DROPIN_CONTENT = '[Journal]\nSystemMaxUse=1G\n'
const JOURNALD_DROPIN_DIR = process.env.OPENFLARE_STORAGE_INIT_JOURNALD ?? ''

const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fsConstants
// Linux exposes open descriptors as directories that resolve to the opened
// inode itself, independent of the path it was opened by.
const PROC_FD = existsSync('/proc/self/fd') ? '/proc/self/fd' : null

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

/** ENOENT/ENOTDIR: the entry (or a parent) was removed or replaced by a
 *  concurrent writer after it was listed. Any other error stays fatal. */
function vanished(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
}

function withGroupBits(mode, { write = true } = {}) {
  const ownerRead = mode & 0o400 ? 0o040 : 0
  const ownerWrite = mode & 0o200 ? 0o020 : 0
  const ownerExec = mode & 0o100 ? 0o010 : 0
  const group = ownerRead | (write ? ownerWrite : 0) | ownerExec
  return (mode & ~0o070) | group
}

/** Open `path` without following a symlink in its final component and
 *  confirm it is a `kind` ('directory' | 'file'). Returns { fd, info } or
 *  null when the entry is a symlink (ELOOP), vanished, or has another type.
 *  O_NONBLOCK keeps a FIFO swapped in after the type check from blocking. */
export function openEntry(path, kind) {
  let fd
  try {
    fd = openSync(
      path,
      O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (kind === 'directory' ? O_DIRECTORY : 0)
    )
  } catch (error) {
    // ENXIO: a socket swapped in after the type check.
    if (error?.code === 'ELOOP' || error?.code === 'ENXIO' || vanished(error)) return null
    // Path-based chmod/chown only needed ownership, not read access. A file
    // root cannot open (root-squashed or Docker Desktop mounts) is reported
    // like a refused chown; an unreadable directory stays fatal as before.
    if (kind === 'file' && (error?.code === 'EACCES' || error?.code === 'EPERM')) {
      console.warn(`[storage-init] open ${path}: ${error.message}`)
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

/** Apply { uid?, gid?, mode? } computed from the descriptor's own fstat. */
function applyPlan({ fd, info }, plan, label) {
  if (!plan) return
  if (plan.uid !== undefined || plan.gid !== undefined) {
    bestEffort(() => fchownSync(fd, plan.uid ?? info.uid, plan.gid ?? info.gid), `chown ${label}`)
  }
  if (plan.mode !== undefined) {
    bestEffort(() => fchmodSync(fd, plan.mode), `chmod ${label}`)
  }
}

/** Adjust one entry; returns false when it was skipped. */
function adjustEntry(path, kind, planFor, label = path) {
  const opened = openEntry(path, kind)
  if (!opened) return false
  try {
    applyPlan(opened, planFor(opened.info), label)
  } finally {
    closeSync(opened.fd)
  }
  return true
}

function childPath(directory, label, name) {
  return PROC_FD ? `${PROC_FD}/${directory.fd}/${name}` : join(label, name)
}

/** Type of a listed child: 'directory', 'file', or null for symlinks,
 *  special files and entries that vanished after being listed. */
function childKind(path) {
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    if (vanished(error)) return null
    throw error
  }
  if (info.isSymbolicLink()) return null
  if (info.isDirectory()) return 'directory'
  if (info.isFile()) return 'file'
  return null
}

function walkOpenedDirectory(directory, label, relativePath, plans, descend) {
  try {
    applyPlan(directory, plans.directory?.(directory.info, relativePath), label)
    let names
    try {
      names = readdirSync(PROC_FD ? `${PROC_FD}/${directory.fd}` : label)
    } catch (error) {
      if (vanished(error)) return
      throw error
    }
    for (const name of names) {
      const path = childPath(directory, label, name)
      const childLabel = join(label, name)
      const childRelative = relativePath ? `${relativePath}/${name}` : name
      const kind = childKind(path)
      if (kind === 'file') {
        adjustEntry(path, 'file', (info) => plans.file?.(info, childRelative), childLabel)
      } else if (kind === 'directory' && descend) {
        const child = openEntry(path, 'directory')
        if (child) walkOpenedDirectory(child, childLabel, childRelative, plans, descend)
      }
    }
  } finally {
    closeSync(directory.fd)
  }
}

/** Walk `root` without following symlinks, applying plans.directory /
 *  plans.file (info, relativePath) => { uid?, gid?, mode? } | null to every
 *  real directory and regular file. Symlinks and special files are never
 *  touched. With descend=false only the root and its direct regular files are
 *  visited. Returns false when the root is not a real directory (or vanished). */
export function walkTree(root, plans, { descend = true } = {}) {
  const directory = openEntry(root, 'directory')
  if (!directory) return false
  walkOpenedDirectory(directory, root, '', plans, descend)
  return true
}

/** Open root/parts... with every component opened through its parent's
 *  descriptor, so no component, intermediate or final, follows a symlink. */
function openBeneath(root, parts, kind) {
  if (!PROC_FD) return openEntry(join(root, ...parts), kind)
  let directory = openEntry(root, 'directory')
  try {
    for (const part of parts.slice(0, -1)) {
      if (!directory) return null
      const next = openEntry(`${PROC_FD}/${directory.fd}/${part}`, 'directory')
      closeSync(directory.fd)
      directory = next
    }
    if (!directory) return null
    return openEntry(`${PROC_FD}/${directory.fd}/${parts.at(-1)}`, kind)
  } finally {
    if (directory) closeSync(directory.fd)
  }
}

function normalizeConfigRoot() {
  if (!existsSync(CONFIG_ROOT)) {
    throw new Error(`config root ${CONFIG_ROOT} is not mounted`)
  }
  const notReal = () => new Error(`config root ${CONFIG_ROOT} is not a real directory`)
  const rootInfo = lstatSync(CONFIG_ROOT)
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw notReal()
  const walked = walkTree(CONFIG_ROOT, {
    directory: (info, relativePath) => {
      if (relativePath === '') return { gid: STATE_GID, mode: 0o770 }
      const mode = info.mode & 0o7777
      // secrets/acme-ca are read-only for the state group; the rest of the
      // config tree (rendered config and operator reconcile state) may be
      // updated by the unprivileged updater.
      const top = relativePath.split('/')[0]
      const secretTree = top === 'secrets' || top === 'acme-ca'
      return {
        gid: STATE_GID,
        mode: secretTree
          ? (mode & 0o700) | 0o050 | (mode & 0o005)
          : (mode & 0o700) | 0o070 | (mode & 0o005),
      }
    },
    file: (info) => ({ gid: STATE_GID, mode: withGroupBits(info.mode & 0o7777, { write: false }) }),
  })
  if (!walked) throw notReal()
}

function normalizeUpdaterState() {
  if (!existsSync(UPDATER_STATE_DIR)) return
  // Never widen state beyond owner/group: drop any other bits an old layout
  // left behind before adding the updater's required owner bits.
  const plan = (bits) => (info) => ({
    uid: UPDATER_UID,
    gid: STATE_GID,
    mode: (info.mode & 0o7777 & ~0o007) | bits,
  })
  walkTree(UPDATER_STATE_DIR, { directory: plan(0o700), file: plan(0o600) })
}

function normalizeBackupVolume() {
  if (!existsSync(BACKUP_DIR)) return
  // Keep each file's existing group (notably the plane-readable artifact
  // group 1000); only transfer ownership to the backup-runner uid.
  const plan = () => ({ uid: BACKUP_UID })
  if (!walkTree(BACKUP_DIR, { directory: plan, file: plan })) return
  adjustEntry(BACKUP_DIR, 'directory', (info) => ({
    mode: (info.mode & 0o7777 & ~0o022) | 0o700 | 0o055,
  }))
}

function normalizePlaneStore(root) {
  if (!existsSync(root)) return
  // The plane runs as uid 1000 and writes these stores; a volume first
  // created by this helper must still be writable by that user.
  walkTree(root, {
    // The intended setgid lets future plane subdirectories/files inherit the
    // state group, but storage-init lacks CAP_FSETID, so the kernel may clear
    // S_ISGID on fchmod; backup-runner still reads new files through the
    // plane's primary gid 1000 (granted by its group_add). Existing entries
    // receive gid STATE_GID and group read/traverse for archiving.
    directory: (info) => {
      const mode = info.mode & 0o7777
      return {
        uid: PLANE_UID,
        gid: STATE_GID,
        mode: (mode & 0o700) | 0o050 | 0o2000 | (mode & 0o005),
      }
    },
    file: (info) => ({
      uid: PLANE_UID,
      gid: STATE_GID,
      mode: withGroupBits(info.mode & 0o7777, { write: false }),
    }),
  })
}

function normalizeEdgeSecrets() {
  if (!existsSync(EDGE_DIR)) return
  walkTree(
    EDGE_DIR,
    {
      directory: () => ({ uid: 0, gid: EDGE_TOKEN_GID, mode: 0o750 }),
      file: () => ({ uid: 0, gid: EDGE_TOKEN_GID, mode: 0o640 }),
    },
    { descend: false }
  )
}

/** Write the fixed host journald size cap when the mount is present. */
export function ensureJournaldDropIn(dir = JOURNALD_DROPIN_DIR) {
  if (!dir) return false
  let info
  try {
    info = lstatSync(dir)
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`journald drop-in directory is not a real directory: ${dir}`)
  }
  const target = join(dir, JOURNALD_DROPIN_NAME)
  let existing = null
  try {
    const targetInfo = lstatSync(target)
    if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
      throw new Error(`journald drop-in target is not a regular file: ${target}`)
    }
    existing = readFileSync(target, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (existing === JOURNALD_DROPIN_CONTENT) return false
  const temporary = join(dir, `.${JOURNALD_DROPIN_NAME}.${process.pid}.tmp`)
  try {
    writeFileSync(temporary, JOURNALD_DROPIN_CONTENT, { mode: 0o644, flag: 'wx' })
    renameSync(temporary, target)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // Nothing to clean if the staging write failed before creating it.
    }
    throw error
  }
  return true
}

function normalizeWorkspace() {
  if (!existsSync(WORKSPACE_DIR)) return
  // The runner enforces a private 0700 root owned by its uid (1000). Old
  // installs left root-owned trees behind; hand them to the runner user.
  walkTree(WORKSPACE_DIR, {
    directory: () => ({ uid: RUNNER_UID, gid: RUNNER_UID, mode: 0o700 }),
    file: (info) => ({ uid: RUNNER_UID, gid: RUNNER_UID, mode: (info.mode & 0o700) | 0o600 }),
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
  // Symlinks, missing paths and type mismatches are skipped.
  const opened = openBeneath(root, normalized.split('/'), expectedKind)
  if (!opened) return
  try {
    const mode = opened.info.mode & 0o7777
    applyPlan(
      opened,
      {
        gid: STATE_GID,
        mode: withGroupBits(mode, { write: true }) | (expectedKind === 'directory' ? 0o010 : 0),
      },
      path
    )
  } finally {
    closeSync(opened.fd)
  }
}

function normalizeCheckout() {
  if (!existsSync(CHECKOUT_DIR)) return
  const rootAdjusted = adjustEntry(CHECKOUT_DIR, 'directory', (info) => ({
    gid: STATE_GID,
    mode: withGroupBits(info.mode & 0o7777, { write: true }) | 0o010,
  }))
  if (!rootAdjusted) return

  const gitPlan = (extra) => (info) => ({
    gid: STATE_GID,
    mode: withGroupBits(info.mode & 0o7777, { write: true }) | extra,
  })
  const dotGit = join(CHECKOUT_DIR, '.git')
  if (existsSync(dotGit)) {
    walkTree(dotGit, { directory: gitPlan(0o010), file: gitPlan(0) })
  }

  let tracked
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
      `unable to enumerate tracked checkout files: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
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

function main(argv = process.argv.slice(2)) {
  if (argv.length === 1 && argv[0] === '--updater-repair') {
    // Updater-only repair mounts just these three trees. The legacy updater
    // ran as root, so all three need normalization before the replacement
    // unprivileged updater can read its configuration and drive the normal
    // release train. The remaining runtime volumes do not exist in every
    // pre-#2000 install and are normalized by the target compose model during
    // the upgrade itself.
    normalizeConfigRoot()
    normalizeUpdaterState()
    normalizeCheckout()
    console.log('[storage-init] updater repair storage permissions normalized')
    return
  }
  if (argv.length !== 0) {
    throw new Error(`unknown storage-init arguments: ${argv.join(' ')}`)
  }
  normalizeConfigRoot()
  normalizeUpdaterState()
  normalizeBackupVolume()
  normalizePlaneStore(ASSETS_DIR)
  normalizePlaneStore(BUNDLES_DIR)
  normalizeEdgeSecrets()
  normalizeWorkspace()
  normalizeCheckout()
  if (ensureJournaldDropIn()) console.log('[storage-init] wrote host journald size cap')
  console.log('[storage-init] runtime storage permissions normalized')
}

// Importable by tests without touching the configured mount points.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
