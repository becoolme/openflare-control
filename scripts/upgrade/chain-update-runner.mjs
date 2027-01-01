// Creates and runs one updater job inside the updater container. The
// long-hop harness uses this only for historical intermediate hops: in the
// present registry those targets are correctly no longer the newest release,
// while at the time the real install passed through them they were.
import { readFile, writeFile } from 'node:fs/promises'

const [targetVersion, jobIdFile, errorFile] = process.argv.slice(2)
let store = null
let job = null

try {
  if (!targetVersion || !jobIdFile || !errorFile) {
    throw new Error('usage: node chain-update-runner.mjs <target> <job-id-file> <error-file>')
  }
  const updaterLib = (name) => import(`file:///app/lib/${name}`)
  const [
    { JobStore },
    { performUpdate },
    { updateChannelFromEnvText },
    { detectConfiguredVersion },
    { versionTrack },
  ] = await Promise.all([
    updaterLib('jobs.mjs'),
    updaterLib('update.mjs'),
    updaterLib('updateChannel.mjs'),
    updaterLib('version.mjs'),
    updaterLib('semver.mjs'),
  ])
  store = new JobStore(process.env.OPENFLARE_STATE_DIR ?? '/state')
  const active = await store.active()
  if (active) {
    throw new Error(
      `refusing to start ${targetVersion}; updater job ${active.id} is already active`
    )
  }
  const interrupted = await store.interruptedBlockingJob()
  if (interrupted) {
    throw new Error(
      `refusing to start ${targetVersion}; interrupted updater job ${interrupted.id} is unacknowledged`
    )
  }
  const envFile = process.env.OPENFLARE_ENV_FILE ?? '/var/lib/openflare/.env'
  const updateChannel = updateChannelFromEnvText(await readFile(envFile, 'utf8')).channel
  const repoDir = process.env.OPENFLARE_REPO_DIR ?? '/openflare'
  const composeFile = process.env.OPENFLARE_COMPOSE_FILE ?? 'docker-compose.all-in-one.yml'
  const versionInfo = await detectConfiguredVersion(repoDir, composeFile, envFile, updateChannel)
  if (!versionInfo.valid) {
    throw new Error(
      updateChannel === 'rc'
        ? 'the deployment is not pinned to a readable stable or rc release tag (source builds/dev tags must be updated manually)'
        : 'the deployment is not pinned to a stable release tag (source builds/dev tags must be updated manually)'
    )
  }
  if (versionTrack(targetVersion) !== versionTrack(versionInfo.version)) {
    throw new Error(
      `refusing to update from ${versionInfo.version} (${versionTrack(versionInfo.version)}) to ${targetVersion} (${versionTrack(targetVersion)}): stable and rc release trains are never mixed by the updater`
    )
  }
  const registry = process.env.OPENFLARE_REGISTRY ?? 'ghcr.io/becoolme'
  if (!String(registry).replace(/\/+$/, '').startsWith('ghcr.io/')) {
    throw new Error('in-panel update checks currently support the default ghcr.io release registry')
  }
  job = await store.create(targetVersion)
  await writeFile(jobIdFile, `${job.id}\n`, 'utf8')
  await performUpdate(job, store, {
    repoDir,
    composeFile,
    envFile,
    updateChannel,
    ...(process.env.OPENFLARE_CONFIG_ROOT ? { configRoot: process.env.OPENFLARE_CONFIG_ROOT } : {}),
  })
} catch (error) {
  if (store && job) {
    try {
      const current = await store.get(job.id)
      if (current && (current.status === 'QUEUED' || current.status === 'RUNNING')) {
        await store.transition(current, 'FAILED', current.step ?? 'preflight', {
          error: `upgrade chain runner failed: ${error instanceof Error ? error.message : String(error)}`,
        })
      }
    } catch {
      // The error file below is the harness-visible failure record.
    }
  }
  await writeFile(
    errorFile,
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    'utf8'
  ).catch(() => {})
  process.exitCode = 1
}
