import { lstat, mkdir, readlink, symlink } from 'node:fs/promises'
import { dirname } from 'node:path'

export const UPDATER_SERVICE = 'updater'

// Services that share the OPENFLARE_IMAGE_TAG release train. External
// dependencies (postgres/redis/traefik/...) are intentionally absent: an
// OpenFlare update must not silently upgrade unrelated mutable dependencies.
export const OPENFLARE_PULL_SERVICES = Object.freeze([
  'plane',
  'console',
  'cell-init',
  'vrt-host',
  'cell-controller',
  'vrt-provider',
  'vrt-sql',
  'vrt-sql-follower',
  // Present only when the optional gitdeploy profile exists in the target
  // compose file; filtering below makes this a no-op on releases without it.
  'git-runner',
])

export function composeArgs(repoDir, composeFile = 'docker-compose.all-in-one.yml', envFile) {
  if (!envFile) throw new Error('composeArgs requires the explicit authoritative env file')
  return ['--project-directory', repoDir, '--env-file', envFile, '-f', `${repoDir}/${composeFile}`]
}

/** Docker Compose resolves bind sources on the client filesystem, while the
 *  daemon interprets them on the host. When the updater itself runs in a
 *  container, those filesystems differ. Inspect this container's /openflare
 *  bind mount to recover the host path, then create an inside-container
 *  symlink at that same absolute path so one path is valid for both sides. */
export async function inspectDaemonMounts({ hostname, execTextImpl }) {
  const { stdout } = await execTextImpl('docker', [
    'inspect',
    '--format',
    '{{json .Mounts}}',
    hostname,
  ])
  try {
    return JSON.parse(stdout)
  } catch {
    throw new Error('could not parse updater container mounts')
  }
}

export async function resolveDaemonRepoPath({
  containerPath,
  hostname,
  execTextImpl,
  mounts = null,
}) {
  const allMounts = mounts ?? (await inspectDaemonMounts({ hostname, execTextImpl }))
  const mount = allMounts.find((m) => m?.Destination === containerPath && m?.Type === 'bind')
  if (!mount?.Source) {
    throw new Error(`updater container has no bind mount at ${containerPath}`)
  }
  return mount.Source
}

export async function ensureDaemonPathAlias(hostPath, containerPath) {
  if (hostPath === containerPath) return
  const existing = await lstat(hostPath).catch(() => null)
  if (existing) {
    if (existing.isSymbolicLink() && (await readlink(hostPath)) === containerPath) return
    throw new Error(`cannot create docker path alias ${hostPath} -> ${containerPath}: path exists`)
  }
  await mkdir(dirname(hostPath), { recursive: true })
  await symlink(containerPath, hostPath)
}

export function profilesForExistingServices(existingServices) {
  const existing = new Set(existingServices)
  const profiles = []
  if (existing.has(UPDATER_SERVICE)) profiles.push('update')
  if (existing.has('traefik') || existing.has('docker-socket-proxy')) profiles.push('tls')
  if (existing.has('vrt-sql-follower')) profiles.push('failover')
  if (existing.has('git-runner')) profiles.push('gitdeploy')
  return [...new Set(profiles)]
}

/** Start every base service plus optional services that already existed, but
 *  never the updater itself. The updater is the process performing the
 *  upgrade; recreating it halfway would orphan the job. */
export function selectUpdateServices({ baseServices, targetServices, existingServices }) {
  const target = new Set(targetServices)
  const wanted = new Set([...baseServices, ...existingServices])
  return targetServices.filter(
    (service) => target.has(service) && wanted.has(service) && service !== UPDATER_SERVICE
  )
}

export function selectPullServices(updateServices) {
  const update = new Set(updateServices)
  return OPENFLARE_PULL_SERVICES.filter((service) => update.has(service))
}

export function parseComposePs(output) {
  const text = output.trim()
  if (!text) return []
  if (text.startsWith('[')) return JSON.parse(text)
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

export function convergenceState(rows, requiredServices) {
  const missing = []
  const pending = []
  const failed = []
  for (const service of requiredServices) {
    const row = rows.find((r) => r.Service === service)
    if (!row) {
      missing.push(service)
      continue
    }
    const state = String(row.State ?? '').toLowerCase()
    const health = String(row.Health ?? '').toLowerCase()
    if (state === 'dead' || state === 'exited' || state === 'removing') {
      failed.push(service)
    } else if (state !== 'running' || (health && health !== 'healthy')) {
      pending.push(service)
    }
  }
  if (missing.length || pending.length || failed.length) {
    return { done: false, missing, pending, failed }
  }
  return { done: true, missing: [], pending: [], failed: [] }
}
