import { chmod, lchown, lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Per-job filesystem workspace. The random job root is private to the runner
 * user; only `repo` and `artifact` are ever bind-mounted into the build container.
 */
export class WorkspaceManager {
  /** @param {{ rootDir: string }} options */
  constructor(options) {
    this.rootDir = options.rootDir
    this.prepared = false
  }

  async prepare() {
    if (this.prepared) return
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 })
    const info = await lstat(this.rootDir)
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error('workspace root must be a real directory, not a symlink')
    }
    // A pre-existing world-/group-accessible or foreign-owned root would let a
    // local user read cloned private source. Fail closed rather than trying to
    // repair ownership; operators choose the root explicitly.
    if (process.getuid && info.uid !== process.getuid()) {
      throw new Error('workspace root must be owned by the git-runner process user')
    }
    // Never chmod an existing operator-supplied directory into compliance:
    // mistakes such as GIT_RUNNER_WORKSPACE_ROOT=/tmp must fail closed rather
    // than alter a shared system directory.
    if ((info.mode & 0o777) !== 0o700) {
      throw new Error('workspace root must be a dedicated private directory with mode 0700')
    }
    this.prepared = true
  }

  /**
   * Remove job directories left by a previous crash. The root is a single
   * runner's private root by contract; sharing it between concurrent runner
   * processes is invalid because there is no cross-process ownership marker.
   */
  async cleanupStale() {
    await this.prepare()
    for (const entry of await readdir(this.rootDir)) {
      if (/^([a-z0-9]{26}|dep_[0-9a-f]{20})-/.test(entry)) {
        await rm(join(this.rootDir, entry), { recursive: true, force: true })
      }
    }
  }

  /**
   * The id only names the per-job directory (via mkdtemp), so this accepts
   * both plane deployment id shapes that share this manager: the git
   * runner's bare 26 lowercase alphanumeric ids and the container build
   * runner's `dep_` + 20 hex ids. Anything else is refused before it can
   * become a path.
   *
   * @param {string} deploymentId plane deployment id
   * @returns {Promise<{ rootDir: string, repoDir: string, artifactDir: string, homeDir: string, cleanup(): Promise<void> }>}
   */
  async create(deploymentId) {
    if (!/^([a-z0-9]{26}|dep_[0-9a-f]{20})$/.test(deploymentId))
      throw new Error('invalid deployment id for workspace')
    await this.prepare()
    const rootDir = await mkdtemp(join(this.rootDir, `${deploymentId}-`))
    await chmod(rootDir, 0o700)
    const repoDir = join(rootDir, 'repo')
    const artifactDir = join(rootDir, 'artifact')
    const homeDir = join(rootDir, 'home')
    await mkdir(repoDir, { mode: 0o700 })
    await mkdir(artifactDir, { mode: 0o700 })
    await mkdir(homeDir, { mode: 0o700 })
    const cleanup = async () => {
      await rm(rootDir, { recursive: true, force: true })
    }
    return { rootDir, repoDir, artifactDir, homeDir, cleanup }
  }
}

/**
 * Hand a per-job bind-mount source to the unprivileged build identity.
 * Runs on the trusted side before the untrusted container starts, so the
 * tree cannot change underneath the walk. `lchown` never follows symlinks:
 * a repository symlink pointing at a host path re-owns the link only, never
 * its target. The runner (root) keeps full access regardless of ownership.
 *
 * @param {string} root absolute path of a job-owned directory
 * @param {number} uid
 * @param {number} gid
 */
export async function chownTree(root, uid, gid) {
  const info = await lstat(root)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('build mount source must be a real directory')
  }
  /** @type {string[]} */
  const pending = [root]
  await lchown(root, uid, gid)
  while (pending.length) {
    const dir = /** @type {string} */ (pending.pop())
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      await lchown(path, uid, gid)
      // Dirent.isDirectory() is false for a symlink to a directory, so the
      // walk never leaves the job tree.
      if (entry.isDirectory()) pending.push(path)
    }
  }
}
