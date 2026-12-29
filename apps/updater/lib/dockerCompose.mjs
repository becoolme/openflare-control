import { lstat, mkdir, readlink, symlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { readEnvValue } from './envFile.mjs'
import { isStableVersion } from './semver.mjs'

export const UPDATER_SERVICE = 'updater'

// Services that share the OPENFLARE_IMAGE_TAG release train. External
// dependencies (postgres/redis/traefik/...) are intentionally absent: an
// OpenFlare update must not silently upgrade unrelated mutable dependencies.
export const OPENFLARE_PULL_SERVICES = Object.freeze([
  'plane',
  'console',
  'cell-init',
  'of-host',
  'cell-controller',
  'of-provider',
  'of-sql',
  'of-sql-follower',
  // Long-running train members introduced after the original updater service
  // inventory. They are part of the same release tag and must be pre-pulled /
  // digest-verified before rollout just like plane and the cell chain.
  'cell-router',
  'backup-runner',
  // Present only when the optional gitdeploy profile exists in the target
  // compose file; filtering below makes this a no-op on releases without it.
  'git-runner',
  // Present only with the opt-in Containers overlay (OPENFLARE_ENABLE_CONTAINERS).
  'of-container-agent',
  // Present only with the opt-in Standalone containers overlay
  // (OPENFLARE_ENABLE_STANDALONE_CONTAINERS).
  'of-container-runner',
  'of-container-gateway',
  'of-tcp-ingress',
  // Present only with the opt-in tcpingress profile (Worker TCP routes).
  'worker-tcp-ingress',
  // Present only with the builds profile: the registry auth shim rides the
  // plane image and the runner is its own train image. The Distribution
  // upstream is a third-party image and stays deliberately absent, like
  // postgres/traefik above.
  'build-registry',
  'build-runner',
])

// Opt-in overlays layered over the base compose file. The env file is the
// authoritative record: an install made with `--enable-containers` carries
// OPENFLARE_ENABLE_CONTAINERS=1 and every compose call must include the
// containers overlay, or compose would move of-host back onto the bridge.
export const CONTAINERS_OVERLAY = 'docker-compose.all-in-one.containers.yml'
// Layered after the containers overlay (never on its own) when the install
// also carries OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1.
export const STANDALONE_CONTAINERS_OVERLAY = 'docker-compose.all-in-one.standalone-containers.yml'

// The flag each overlay is enabled by, for operator-facing errors.
export const OVERLAY_ENV_FLAGS = Object.freeze({
  [CONTAINERS_OVERLAY]: { flag: 'OPENFLARE_ENABLE_CONTAINERS', feature: 'Containers' },
  [STANDALONE_CONTAINERS_OVERLAY]: {
    flag: 'OPENFLARE_ENABLE_STANDALONE_CONTAINERS',
    feature: 'Standalone containers',
  },
})

function envFlagEnabled(envText, key) {
  const flag = (readEnvValue(envText ?? '', key) ?? '').trim()
  return flag === '1' || flag === 'true'
}

export function composeOverlaysForEnv(envText) {
  if (!envFlagEnabled(envText, 'OPENFLARE_ENABLE_CONTAINERS')) return []
  return envFlagEnabled(envText, 'OPENFLARE_ENABLE_STANDALONE_CONTAINERS')
    ? [CONTAINERS_OVERLAY, STANDALONE_CONTAINERS_OVERLAY]
    : [CONTAINERS_OVERLAY]
}

/** Profiles implied by the selected overlays. The containers overlay patches
 *  the always-active of-host service to depend on of-container-agent, while
 *  the agent itself is behind the containers profile. Compose validates that
 *  dependency even for read-only ps/config queries, so every invocation that
 *  includes the overlay must activate the profile — including the updater's
 *  initial service-discovery query before it can infer profiles from existing
 *  containers. */
export function composeProfilesForOverlays(overlays) {
  return overlays.includes(CONTAINERS_OVERLAY) ? ['containers'] : []
}

/** The bootstrap profile set resolved from the env file alone: the configured
 *  COMPOSE_PROFILES (order preserved, duplicates dropped) plus any profile
 *  the selected overlays imply. This is the same resolution `ofctl` performs
 *  in `installation_effective_profiles`; the installer test suite pins the
 *  two sides against each other for every overlay combination. */
export function composeProfilesForEnv(envText) {
  const configured = (readEnvValue(envText ?? '', 'COMPOSE_PROFILES') ?? '')
    .split(',')
    .map((profile) => profile.trim())
    .filter(Boolean)
  return [
    ...new Set([...configured, ...composeProfilesForOverlays(composeOverlaysForEnv(envText))]),
  ]
}

export function composeArgs(
  repoDir,
  composeFile = 'docker-compose.all-in-one.yml',
  envFile,
  overlays = []
) {
  if (!envFile) throw new Error('composeArgs requires the explicit authoritative env file')
  return [
    '--project-directory',
    repoDir,
    '--env-file',
    envFile,
    '-f',
    `${repoDir}/${composeFile}`,
    ...overlays.flatMap((overlay) => ['-f', `${repoDir}/${overlay}`]),
  ]
}

/** Docker Compose resolves bind sources on the client filesystem, while the
 *  daemon interprets them on the host. When the updater itself runs in a
 *  container, those filesystems differ. Inspect this container's /openflare
 *  bind mount to recover the host path, then create an inside-container
 *  symlink at that same absolute path so one path is valid for both sides. */
export async function inspectDaemonMounts({ hostname, execTextImpl, timeoutMs }) {
  const { stdout } = await execTextImpl(
    'docker',
    ['inspect', '--format', '{{json .Mounts}}', hostname],
    { timeoutMs }
  )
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
  timeoutMs,
}) {
  const allMounts = mounts ?? (await inspectDaemonMounts({ hostname, execTextImpl, timeoutMs }))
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
    // Compose can mount the checkout at its absolute host path inside the
    // updater container; that path already exists as a real directory and
    // needs no alias symlink.
    if (existing.isDirectory()) return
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
  if (existing.has('of-sql-follower')) profiles.push('failover')
  if (existing.has('worker-tcp-ingress')) profiles.push('tcpingress')
  if (existing.has('git-runner')) profiles.push('gitdeploy')
  if (existing.has('of-container-agent')) profiles.push('containers')
  if (existing.has('build-registry') || existing.has('build-runner')) profiles.push('builds')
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

/** Extract the tag from a container image reference, or null when the
 *  reference carries none (digest-only references, bare image ids). The
 *  registry port colon is correctly ignored: a tag colon always follows the
 *  last path slash. */
export function imageTagFromReference(reference) {
  if (typeof reference !== 'string' || reference.length === 0) return null
  const name = reference.split('@')[0]
  const slash = name.lastIndexOf('/')
  const colon = name.lastIndexOf(':')
  if (colon > slash) return name.slice(colon + 1)
  return null
}

/** Observe the versions the release-train containers are ACTUALLY running,
 *  as opposed to the version the env file pins. The env pin is a desired-state
 *  declaration; this is the ground truth of the deployment. The distinction
 *  matters because the updater pins the target tag before convergence: a
 *  crash in that window leaves the pin ahead of the running containers, and
 *  only direct observation can tell the two apart.
 *
 *  Scope is strictly this compose project (compose ps resolves the project)
 *  and strictly the release-train services — third-party dependencies
 *  (postgres/redis/traefik/...) do not share OPENFLARE_IMAGE_TAG, and the
 *  updater itself is deliberately excluded because its self-refresh is a
 *  best-effort post-convergence handoff that may legitimately lag the train.
 *
 *  Returns one of:
 *  - { state: 'converged', version, images } — every observed train container
 *    runs the same stable tag;
 *  - { state: 'mixed', images, distinctTags } — containers disagree; there is
 *    no single running version and therefore no honest rollback point;
 *  - { state: 'unreadable', images, unreadable } — a train container's image
 *    reference carries no stable tag (digest-only, image id, dev build), so
 *    the running version cannot be honestly determined;
 *  - { state: 'absent', images: {} } — no train containers exist at all
 *    (fresh disaster-recovery reinstall before the first compose up).
 *
 *  `images` maps service name to { container, image, tag } for auditability. */
export async function observeRunningVersions({
  compose,
  execTextImpl,
  trainServices,
  timeoutMs,
  isReadableVersion = isStableVersion,
}) {
  const ps = await compose(['ps', '--all', '--format', 'json'], { timeoutMs })
  const wanted = new Set(trainServices)
  const rows = parseComposePs(ps.stdout).filter((row) => wanted.has(row.Service))
  if (!rows.length) return { state: 'absent', images: {} }

  const handles = rows.map((row) => row.ID ?? row.Name).filter(Boolean)
  if (handles.length !== rows.length) {
    throw new Error(
      'compose ps did not identify every release-train container; cannot observe running versions'
    )
  }
  const inspect = await execTextImpl(
    'docker',
    ['inspect', '--format', '{{.Config.Image}}', ...handles],
    { timeoutMs }
  )
  const imageRefs = inspect.stdout.split('\n').filter((line) => line.trim().length > 0)
  if (imageRefs.length !== rows.length) {
    throw new Error(
      `docker inspect returned ${imageRefs.length} image references for ${rows.length} release-train containers; cannot observe running versions`
    )
  }

  const images = {}
  const unreadable = []
  const tags = new Set()
  rows.forEach((row, index) => {
    const image = imageRefs[index].trim()
    const tag = imageTagFromReference(image)
    images[row.Service] = { container: handles[index], image, tag }
    if (tag === null || !isReadableVersion(tag)) {
      unreadable.push(`${row.Service} (${image || 'no image reference'})`)
    } else {
      tags.add(tag)
    }
  })
  if (unreadable.length) return { state: 'unreadable', images, unreadable }
  if (tags.size > 1) {
    return { state: 'mixed', images, distinctTags: [...tags].sort() }
  }
  return { state: 'converged', version: [...tags][0], images }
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

function composeServiceMap(model) {
  const services = model?.services
  if (services === null || typeof services !== 'object' || Array.isArray(services)) {
    throw new Error('resolved compose model does not contain a services object')
  }
  return services
}

/** Return the resolved image for each requested service, deduplicated in
 *  service order. The all-in-one update path is intentionally prebuilt-image
 *  only; a build-only service cannot produce pull/digest evidence. */
export function imagesForComposeServices(model, services) {
  const serviceMap = composeServiceMap(model)
  const images = []
  for (const service of [...new Set(services)]) {
    if (!(service in serviceMap)) {
      throw new Error(`resolved compose model does not define service: ${service}`)
    }
    const image = serviceMap[service]?.image
    if (typeof image !== 'string' || image.length === 0) {
      throw new Error(`resolved compose service ${service} has no prebuilt image reference`)
    }
    if (!images.includes(image)) images.push(image)
  }
  return images
}

/** Read the builder image pinned on the git-runner service in a resolved
 * compose model. The builder is deliberately not a compose service: it is pulled
 * as release evidence but never rolled out as a daemon. */
export function gitBuilderImageFromComposeModel(model) {
  const runner = composeServiceMap(model)['git-runner']
  if (!runner) return null
  let environment = runner.environment
  if (Array.isArray(environment)) {
    environment = Object.fromEntries(
      environment
        .map((entry) => String(entry).split(/=(.*)/s).slice(0, 2))
        .filter((pair) => pair.length === 2)
    )
  }
  const image = environment?.GIT_BUILDER_IMAGE
  if (typeof image !== 'string' || image.length === 0 || /\s/.test(image)) {
    throw new Error('resolved git-runner service has no valid GIT_BUILDER_IMAGE pin')
  }
  return image
}

/** Infer init/one-shot services from the compose dependency contract rather
 *  than hard-coding release-specific service names. A service another service
 *  waits on with service_completed_successfully is converged when it exits 0,
 *  unlike a long-running service which must remain running. */
export function oneShotServicesFromComposeModel(model, services) {
  const serviceMap = composeServiceMap(model)
  const completionDependencies = new Set()
  for (const serviceConfig of Object.values(serviceMap)) {
    const dependsOn = serviceConfig?.depends_on
    if (dependsOn === null || typeof dependsOn !== 'object' || Array.isArray(dependsOn)) continue
    for (const [dependency, spec] of Object.entries(dependsOn)) {
      if (spec?.condition === 'service_completed_successfully') {
        completionDependencies.add(dependency)
      }
    }
  }
  return [...new Set(services)].filter((service) => completionDependencies.has(service))
}

/** Services Docker itself will never restart: restart policy 'no' or no
 *  restart policy at all (the Docker default). For these, an exited-0
 *  container is a terminal state the platform must interpret rather than a
 *  transient the daemon will repair — the difference between a completed
 *  init task (silo-init) and a crashed daemon. Services with an active
 *  restart policy (unless-stopped/always/on-failure) never rest in 'exited'
 *  unless deliberately stopped, so they keep the strict long-running
 *  convergence semantics. Note this is deliberately NOT a one-shot
 *  classification: a no-restart daemon like of-sql-follower still converges
 *  primarily by staying running — the exited-0 acceptance only keeps a
 *  finished task container from being misread as a crashed daemon. */
export function noRestartServicesFromComposeModel(model, services) {
  const serviceMap = composeServiceMap(model)
  return [...new Set(services)].filter((service) => {
    const restart = serviceMap[service]?.restart
    return restart === undefined || restart === null || restart === '' || restart === 'no'
  })
}

function rowExitCode(row) {
  if (typeof row.ExitCode === 'number') return row.ExitCode
  if (typeof row.ExitCode === 'string' && /^-?\d+$/.test(row.ExitCode)) {
    return Number(row.ExitCode)
  }
  const status = String(row.Status ?? '')
  const match = /^exited \((-?\d+)\)/i.exec(status)
  return match ? Number(match[1]) : null
}

/** Compute convergence for long-running services and explicitly identified
 *  one-shot services. Long-running services must be running (and healthy when
 *  Docker reports a healthcheck); one-shot services must have exited with
 *  code 0. An exited one-shot with a missing/non-zero exit code is terminal
 *  evidence of failure, not something that becomes healthy by waiting.
 *
 *  'restarting'/'created' are pending, never failures: a service mid-boot or
 *  in a backoff window can still converge, so the polling loop — not an
 *  instant verdict — decides. A crash-looping service therefore fails by
 *  timeout rather than passing unnoticed, and never converges while docker
 *  keeps restarting it. The one relaxation: a service Docker never restarts
 *  (restart 'no' or no policy — init tasks like silo-init share this shape)
 *  is terminal when it exits, so a clean exit-0 is completion rather than a
 *  crashed daemon; a non-zero exit remains terminal failure evidence. */
export function convergenceState(
  rows,
  requiredServices,
  { oneShotServices = [], noRestartServices = [] } = {}
) {
  const oneShots = new Set(oneShotServices)
  const noRestart = new Set(noRestartServices)
  const missing = []
  const pending = []
  const failed = []
  const completed = []
  for (const service of requiredServices) {
    const row = rows.find((r) => r.Service === service)
    if (!row) {
      missing.push(service)
      continue
    }
    const state = String(row.State ?? '').toLowerCase()
    if (oneShots.has(service)) {
      const exitCode = rowExitCode(row)
      if (state === 'exited' && exitCode === 0) {
        completed.push(service)
      } else if (state === 'dead' || state === 'exited' || state === 'removing') {
        failed.push(service)
      } else {
        pending.push(service)
      }
      continue
    }

    const health = String(row.Health ?? '').toLowerCase()
    if (state === 'dead' || state === 'removing') {
      failed.push(service)
    } else if (state === 'exited') {
      if (noRestart.has(service) && rowExitCode(row) === 0) {
        completed.push(service)
      } else {
        failed.push(service)
      }
    } else if (state !== 'running' || (health && health !== 'healthy')) {
      pending.push(service)
    }
  }
  if (missing.length || pending.length || failed.length) {
    return { done: false, missing, pending, failed, completed }
  }
  return { done: true, missing: [], pending: [], failed: [], completed }
}
