import { access, readFile, rename, stat, writeFile, chown } from 'node:fs/promises'
import { join } from 'node:path'
import {
  composeArgs,
  convergenceState,
  ensureDaemonPathAlias,
  parseComposePs,
  profilesForExistingServices,
  resolveDaemonRepoPath,
  selectPullServices,
  selectUpdateServices,
} from './dockerCompose.mjs'
import { readEnvValue, upsertEnvValue } from './envFile.mjs'
import { execText, execToFile } from './proc.mjs'
import { isStableVersion } from './semver.mjs'
import { detectConfiguredVersion } from './version.mjs'

const REQUIRED_HEALTHY_SERVICES = Object.freeze([
  'plane',
  'console',
  'vrt-host',
  'cell-controller',
  'vrt-provider',
  'vrt-sql',
])

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const lines = (text) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)

async function writeEnvAtomic(envPath, text) {
  const prior = await stat(envPath)
  const tmp = `${envPath}.updater-${process.pid}.tmp`
  await writeFile(tmp, text, { mode: prior.mode & 0o777 || 0o600 })
  try {
    await chown(tmp, prior.uid, prior.gid)
  } catch {
    // Some Docker Desktop filesystems do not expose chown semantics. The
    // atomic rename below still preserves content correctness.
  }
  await rename(tmp, envPath)
}

export class UpdateFailed extends Error {
  constructor(step, message, cause = undefined) {
    super(message)
    this.step = step
    this.cause = cause
  }
}

/** Execute one release-train update. This function intentionally performs a
 *  fixed compose workflow only — the HTTP API cannot turn it into arbitrary
 *  shell or arbitrary Docker control. */
export async function performUpdate(job, store, config) {
  const {
    repoDir,
    composeFile = 'docker-compose.all-in-one.yml',
    execTextImpl = execText,
    execToFileImpl = execToFile,
    hostname = process.env.HOSTNAME,
  } = config
  const target = job.targetVersion
  const log = async (line) => store.appendLog(job, line)
  const fail = (step, error) => {
    if (error instanceof UpdateFailed) return error
    return new UpdateFailed(step, error instanceof Error ? error.message : String(error), error)
  }

  let step = 'preflight'
  let completed = false
  let targetServices = []
  let compose = null
  let composeEnv = process.env
  let profiles = []
  let composeEnvHostRepo = repoDir
  try {
    if (!isStableVersion(target)) {
      throw new UpdateFailed(step, `target must be a stable release tag, got ${target}`)
    }
    await store.transition(job, 'RUNNING', step, { startedAt: new Date().toISOString() })
    await log(`preflight: target ${target}`)

    // Docker-in-Docker path translation: compose must read the same absolute
    // path that the daemon will use for bind-mount sources.
    const hostRepoDir = await resolveDaemonRepoPath({
      containerPath: repoDir,
      hostname,
      execTextImpl,
    })
    await ensureDaemonPathAlias(hostRepoDir, repoDir)
    const repo = hostRepoDir
    composeEnvHostRepo = hostRepoDir
    await log(`preflight: repository visible to docker daemon at ${repo}`)
    await access(join(repo, '.env'))

    compose = (args, options = {}) =>
      execTextImpl('docker', ['compose', ...composeArgs(repo, composeFile), ...args], options)
    const composeArgv = (args) => ['compose', ...composeArgs(repo, composeFile), ...args]

    await log('preflight: checking git deployment checkout')
    // The updater runs as root inside its container while the bind-mounted
    // checkout belongs to the host user. Git >=2.35 refuses such "dubious
    // ownership" repositories outright; scoping safe.directory to this one
    // path per invocation avoids a global container config mutation.
    const git = (args) => execTextImpl('git', ['-c', `safe.directory=${repo}`, '-C', repo, ...args])
    const inside = await git(['rev-parse', '--is-inside-work-tree'])
    if (inside.stdout.trim() !== 'true') {
      throw new UpdateFailed(step, 'deployment directory is not a git checkout')
    }
    const dirty = await git(['status', '--porcelain', '--untracked-files=no'])
    if (dirty.stdout.trim()) {
      throw new UpdateFailed(
        step,
        'deployment checkout has tracked local modifications; refusing to replace it'
      )
    }

    await log('preflight: fetching release tags')
    await git(['fetch', '--tags', 'origin'])
    const tagRef = `refs/tags/${target}^{commit}`
    await git(['rev-parse', '--verify', tagRef])

    await log('preflight: discovering the running compose services')
    const existingServices = lines((await compose(['ps', '--services', '-a'])).stdout)
    if (!existingServices.includes('plane') || !existingServices.includes('console')) {
      throw new UpdateFailed(
        step,
        'the all-in-one plane/console containers are not present in this Docker project'
      )
    }
    // `.env` is the authoritative record of the operator's chosen profiles —
    // including future profiles this updater version does not know about.
    // Container inference is the fallback for profiles enabled with
    // `--profile` on the CLI instead of COMPOSE_PROFILES.
    const envProfiles = readEnvValue(await readFile(join(repo, '.env'), 'utf8'), 'COMPOSE_PROFILES')
    profiles = [
      ...new Set([
        ...(envProfiles ?? '')
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean),
        ...profilesForExistingServices(existingServices),
      ]),
    ]
    composeEnv = { ...process.env, COMPOSE_PROFILES: profiles.join(',') }
    await log(
      `preflight: preserving active profiles ${profiles.length ? profiles.join(',') : '(none)'}`
    )

    step = 'backup'
    await store.transition(job, 'RUNNING', step)
    const backupFile = join(store.backupsDir, `${job.id}-postgres.sql`)
    await log(`backup: dumping Postgres to updater volume (${backupFile})`)
    await execToFileImpl(
      'docker',
      composeArgv(['exec', '-T', 'postgres', 'pg_dump', '-U', 'vrt', 'vrt_plane']),
      backupFile,
      { env: composeEnv }
    )
    const backupStat = await stat(backupFile)
    if (backupStat.size < 128) {
      throw new UpdateFailed(step, 'Postgres backup is unexpectedly small; aborting before update')
    }
    await log(`backup: wrote ${backupStat.size} bytes`)

    step = 'checkout'
    await store.transition(job, 'RUNNING', step)
    await log(`checkout: switching deployment checkout to ${target}`)
    await git(['checkout', '--detach', `refs/tags/${target}`])

    step = 'env'
    await store.transition(job, 'RUNNING', step)
    const envPath = join(repo, '.env')
    const envText = await readFile(envPath, 'utf8')
    await writeEnvAtomic(envPath, upsertEnvValue(envText, 'OPENFLARE_IMAGE_TAG', target))
    await log(`env: pinned OPENFLARE_IMAGE_TAG=${target}`)

    step = 'plan'
    await store.transition(job, 'RUNNING', step)
    const noProfileEnv = { ...process.env, COMPOSE_PROFILES: '' }
    const baseServices = lines(
      (await compose(['config', '--services'], { env: noProfileEnv })).stdout
    )
    targetServices = lines((await compose(['config', '--services'], { env: composeEnv })).stdout)
    const updateServices = selectUpdateServices({ baseServices, targetServices, existingServices })
    const pullServices = selectPullServices(updateServices)
    if (pullServices.length === 0 || updateServices.length === 0) {
      throw new UpdateFailed(step, 'target compose file produced an empty update plan')
    }
    await log(`plan: pull ${pullServices.join(', ')}`)
    await log(`plan: reconcile ${updateServices.join(', ')}`)

    step = 'pull'
    await store.transition(job, 'RUNNING', step)
    await compose(['pull', ...pullServices], { env: composeEnv })
    await log('pull: OpenFlare release images are local')

    step = 'up'
    await store.transition(job, 'RUNNING', step)
    await compose(['up', '-d', ...updateServices], { env: composeEnv })
    await log('up: compose reconciliation finished; waiting for health')

    step = 'verify'
    await store.transition(job, 'RUNNING', step)
    const required = REQUIRED_HEALTHY_SERVICES.filter((service) => updateServices.includes(service))
    const deadline = Date.now() + 180_000
    for (;;) {
      const ps = await compose(['ps', '--format', 'json'], { env: composeEnv })
      const state = convergenceState(parseComposePs(ps.stdout), required)
      if (state.done) break
      if (Date.now() > deadline) {
        throw new UpdateFailed(
          step,
          `timed out waiting for healthy services: ${JSON.stringify(state)}`
        )
      }
      await sleep(2_000)
    }
    const detected = await detectConfiguredVersion(repo, composeFile)
    await log(`verify: healthy; configured version is now ${detected.version}`)

    await store.transition(job, 'SUCCEEDED', 'done', {
      result: {
        backupFile,
        updatedServices: updateServices,
        pulledServices: pullServices,
        verifiedServices: required,
      },
    })
    await log(`done: updated to ${target}`)
    completed = true
  } catch (error) {
    const failure = fail(step, error)
    await store.transition(job, 'FAILED', failure.step, { error: failure.message })
    await store.appendLog(job, `failed: ${failure.message}`)
  }

  // The core release train is already marked complete before refreshing the
  // updater itself. The recreate must NOT be driven by a compose client inside
  // the updater container: compose recreates imperatively (stop -> rm -> create
  // -> start), so a client killed by its own stop would never issue create —
  // the updater would simply vanish. Instead a detached one-shot helper
  // container (the same image, which carries docker+compose) runs the recreate
  // from outside the compose project. The helper image id comes from this very
  // container, so no registry reference is needed and it is guaranteed local.
  if (completed && compose && targetServices.includes('updater')) {
    try {
      await store.appendLog(
        job,
        'updater: refreshing updater sidecar; service may disconnect briefly'
      )
      await compose(['pull', 'updater'], { env: composeEnv })
      const hostRepo = composeEnvHostRepo
      const selfImage = (
        await execTextImpl('docker', ['inspect', '--format', '{{.Image}}', hostname])
      ).stdout.trim()
      if (!selfImage) {
        throw new Error('could not resolve updater container image for the self-refresh helper')
      }
      await execTextImpl('docker', [
        'run',
        '-d',
        '--rm',
        '--entrypoint',
        'docker',
        '-v',
        '/var/run/docker.sock:/var/run/docker.sock',
        '-v',
        `${hostRepo}:${hostRepo}`,
        '-e',
        `COMPOSE_PROFILES=${profiles.join(',')}`,
        selfImage,
        'compose',
        ...composeArgs(hostRepo, composeFile),
        'up',
        '-d',
        'updater',
      ])
      await store.appendLog(job, 'updater: detached self-refresh helper started')
    } catch (error) {
      // A failed self-refresh must not convert the completed platform update
      // into a failed job; the old sidecar remains operable and can be updated
      // manually or on the next release.
      await store
        .appendLog(
          job,
          `updater: self-refresh did not complete (${error instanceof Error ? error.message : String(error)})`
        )
        .catch(() => {})
    }
  }
}
