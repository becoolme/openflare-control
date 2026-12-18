import { randomUUID } from 'node:crypto'
import { lstat, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import {
  composeArgs,
  composeOverlaysForEnv,
  composeProfilesForEnv,
  composeProfilesForOverlays,
  OVERLAY_ENV_FLAGS,
  convergenceState,
  ensureDaemonPathAlias,
  gitBuilderImageFromComposeModel,
  imagesForComposeServices,
  inspectDaemonMounts,
  noRestartServicesFromComposeModel,
  observeRunningVersions,
  oneShotServicesFromComposeModel,
  OPENFLARE_PULL_SERVICES,
  parseComposePs,
  profilesForExistingServices,
  resolveDaemonRepoPath,
  selectPullServices,
  selectUpdateServices,
  UPDATER_SERVICE,
} from './dockerCompose.mjs'
import { readEnvValue, upsertEnvValue, writeEnvAtomic } from './envFile.mjs'
import {
  DEFAULT_DOCKER_SOCKET_PATH,
  DOCKER_SOCKET_GID_ENV,
  resolveDockerSocketGid,
} from './dockerSocket.mjs'
import { createEnvSecretRedactor } from './redaction.mjs'
import { annotateFailureStage, collectFailureDiagnostics } from './failureDiagnostics.mjs'
import {
  assertPullableImageReference,
  inspectImageDigestEvidence,
  inspectImagePlatformEvidence,
  writeImageDigestRecordAtomic,
} from './imageDigests.mjs'
import {
  extractReleaseAssetSha256,
  extractReleaseRecordTag,
  fetchReleaseImageDigests,
  imageReferenceBasename,
  validateComposeImageSupplyChain,
  verifyReleaseImageDigestEntries,
} from './releaseImageDigests.mjs'
import {
  assertCommitBinding,
  fetchReleaseSignatureBundle,
  ReleaseSignatureError,
  sigstoreConfigFromEnv,
  verifyReleaseEvidenceSignature,
} from './releaseSignatureVerification.mjs'
import { AGE_RECIPIENTS_ENV, parseAgeRecipients } from './ageRecipients.mjs'
import { execText, execToAgeFile, execToFile } from './proc.mjs'
import {
  evaluateReleaseRequirements,
  formatRequirementProblems,
  pathsEqual,
  provisionGeneratedSecrets,
  readCheckedOutReleaseRequirements,
  readTargetReleaseRequirements,
} from './releaseRequirements.mjs'
import { selfRefreshMarkerName } from './selfRefresh.mjs'
import { isVersionInChannel, versionTrack } from './semver.mjs'
import { detectConfiguredVersion } from './version.mjs'
import {
  planeSchemaChangedBetweenReleases,
  previousDigestEvidence,
  recordedPreviousVersion,
  schemaMigrationRefusalMessage,
} from './rollback.mjs'

/** Subprocess deadlines in milliseconds. Every external command the updater
 *  spawns must complete inside one of these bounds: before they existed, a
 *  single wedged child (pg_dump, a registry pull, git fetch) blocked the job
 *  — and therefore every future update — forever, with no recovery path.
 *  Expiry kills the child's whole process group and rejects with an
 *  ExecTimeoutError, which performUpdate treats like any other step failure,
 *  so the rollback path still runs. Bounds are sized far above healthy
 *  operation latency; they exist to bound the wedged case, not to police
 *  slow-but-working operations. */
// pg_dump piped through docker compose exec: seconds for a small plane
// database, but append-heavy long-lived installations can be multi-GB. One
// hour is the default wedge bound rather than a healthy-operation target;
// operators can raise it in the authoritative env file when their database
// needs longer. Zero is deliberately not accepted: every updater child keeps
// a finite deadline.
const DEFAULT_PG_DUMP_TIMEOUT_MS = 3_600_000
const PG_DUMP_TIMEOUT_ENV = 'OPENFLARE_UPDATE_PG_DUMP_TIMEOUT_MS'
const MIN_PG_DUMP_TIMEOUT_MS = 1_000
const MAX_PG_DUMP_TIMEOUT_MS = 24 * 60 * 60 * 1000

function pgDumpTimeoutMsFromEnv(envText) {
  const raw = (readEnvValue(envText, PG_DUMP_TIMEOUT_ENV) ?? '').trim()
  if (!raw) return DEFAULT_PG_DUMP_TIMEOUT_MS
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${PG_DUMP_TIMEOUT_ENV} must be a positive integer number of milliseconds`)
  }
  const value = Number(raw)
  if (value < MIN_PG_DUMP_TIMEOUT_MS || value > MAX_PG_DUMP_TIMEOUT_MS) {
    throw new Error(
      `${PG_DUMP_TIMEOUT_ENV} must be between ${MIN_PG_DUMP_TIMEOUT_MS} and ${MAX_PG_DUMP_TIMEOUT_MS} milliseconds`
    )
  }
  return value
}
// Registry pulls of the release train dominate wall-clock time on slow
// links; applies to both `compose pull` and direct `docker pull` of
// non-service evidence images (same operation class).
const COMPOSE_PULL_TIMEOUT_MS = 600_000
// A single staged `compose up -d`: container create/start is fast because
// images are pre-pulled; health convergence is bounded separately by
// verifyTimeoutMs inside the convergence loop.
const COMPOSE_UP_TIMEOUT_MS = 300_000
// git fetch/checkout/rev-parse/status/show against origin or the local
// checkout; dominated by the network for fetch.
const GIT_OPERATION_TIMEOUT_MS = 120_000
// The release reconcile hook renders generated configuration; it is
// deliberately small and deterministic, so three minutes is generous.
const RECONCILE_TIMEOUT_MS = 180_000
// Daemon-local metadata lookups: docker inspect, docker image inspect,
// compose config/ps, and the detached self-refresh helper start.
const DOCKER_QUERY_TIMEOUT_MS = 30_000
// Retired-service cleanup: `docker stop` includes per-container stop grace
// for the removed daemons; `docker rm` is instant.
const CONTAINER_REMOVE_TIMEOUT_MS = 60_000
// The one-shot ofctl replacement helper downloads the CLI, verifies its
// checksum and sigstore bundle with the pinned cosign, then atomically
// replaces the host file. Download plus keyless verification is normally
// seconds; five minutes bounds a wedged registry/network path.
const OFCTL_REFRESH_TIMEOUT_MS = 300_000
// The rollback permission helper only fchown/fchmods the mounted config
// root/env parent tree; a short bounded container run is generous.
const ROLLBACK_PERMISSIONS_TIMEOUT_MS = 60_000
const DEFAULT_OFCTL_PATH = '/usr/local/bin/ofctl'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const lines = (text) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
const profileList = (value) =>
  (value ?? '')
    .split(',')
    .map((profile) => profile.trim())
    .filter(Boolean)

function pathWithin(child, parent) {
  const childPath = resolve(child)
  const parentPath = resolve(parent)
  const prefix = parentPath.endsWith(sep) ? parentPath : `${parentPath}${sep}`
  return childPath === parentPath || childPath.startsWith(prefix)
}

function helperConfigMountDirs(configRoot, envFile) {
  const candidates = [...new Set([resolve(configRoot), resolve(dirname(envFile))])].sort(
    (left, right) => left.length - right.length
  )
  const selected = []
  for (const candidate of candidates) {
    if (!selected.some((parent) => pathWithin(candidate, parent))) selected.push(candidate)
  }
  return selected
}

async function helperSigstoreFileMounts(sigstore) {
  const files = []
  for (const [name, file] of [
    ['OPENFLARE_COSIGN_BIN', sigstore.cosignBin],
    ['OPENFLARE_SIGSTORE_TRUSTED_ROOT', sigstore.trustedRoot],
  ]) {
    if (!file) continue
    if (/[:\n\r\0]/.test(file)) {
      throw new Error(
        `${name} must not contain colons or control characters when it is mounted into the ofctl helper`
      )
    }
    if (!files.includes(file)) {
      let info
      try {
        info = await stat(file)
      } catch {
        throw new Error(
          `${name} is not accessible and cannot be mounted into the ofctl helper: ${file}`
        )
      }
      if (!info.isFile()) {
        throw new Error(
          `${name} must be a regular file before it is mounted into the ofctl helper: ${file}`
        )
      }
      files.push(file)
    }
  }
  return files
}

/** The host CLI to replace after a successful upgrade. Only an absolute path
 *  ending in the expected asset name is accepted: the value becomes a Docker
 *  bind-mount source and a write target, so a relative or arbitrary path is
 *  refused instead of being guessed at. */
function resolveOfctlPath(envText) {
  const configured = readEnvValue(envText, 'OPENFLARE_OFCTL_PATH') ?? DEFAULT_OFCTL_PATH
  if (!isAbsolute(configured)) {
    return { error: `OPENFLARE_OFCTL_PATH must be absolute, got ${configured}` }
  }
  if (/[:\n\r\0]/.test(configured)) {
    return { error: 'OPENFLARE_OFCTL_PATH must not contain colons or control characters' }
  }
  if (resolve(configured) !== configured) {
    return { error: `OPENFLARE_OFCTL_PATH must be a normalized absolute path, got ${configured}` }
  }
  const base = configured.slice(configured.lastIndexOf('/') + 1)
  const directory = dirname(configured)
  if (base !== 'ofctl') {
    return { error: `OPENFLARE_OFCTL_PATH must end in /ofctl, got ${configured}` }
  }
  if (directory === '/' || directory === '.') {
    return { error: 'OPENFLARE_OFCTL_PATH must have a dedicated parent directory' }
  }
  return { path: configured, directory, name: base }
}

/** Compose must interpolate the authoritative env file, not whatever happened
 *  to be present in the updater container. Keep only process/executor wiring
 *  here; in particular, never copy OPENFLARE_IMAGE_TAG into this environment
 *  because a stale shell value would override the file the updater just pinned. */
function controlledComposeEnvironment({ profiles, envFile, configRoot, baseEnv = process.env }) {
  const env = {}
  for (const key of ['PATH', 'HOME', 'COMPOSE_PROJECT_NAME']) {
    if (typeof baseEnv[key] === 'string') env[key] = baseEnv[key]
  }
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.startsWith('DOCKER_') && typeof value === 'string') env[key] = value
  }
  env.OPENFLARE_ENV_FILE = envFile
  env.OPENFLARE_CONFIG_ROOT = configRoot
  env.COMPOSE_PROFILES = profiles.join(',')
  return env
}

function envFlagEnabled(envText, key) {
  const value = (readEnvValue(envText, key) ?? '').trim()
  return value === '1' || value === 'true'
}

/** Validate the durable Standalone-container trust posture before any upgrade
 *  mutation. The env file is operator intent; absent keys mean the default
 *  single-owner tier. In shared mode the runtime must remain gVisor and the
 *  install/reconfigure-time proof that the Docker data root can enforce
 *  project quotas must be present. The live dockerd runtime list is cheap to
 *  recheck through the socket; quota mount options are host-mount state and
 *  are therefore carried as installer proof rather than guessed from inside
 *  the updater container. */
async function assertStandaloneTrustRequirements({ envText, execTextImpl, timeoutMs }) {
  const trustMode = (readEnvValue(envText, 'OPENFLARE_TRUST_MODE') ?? 'single-owner').trim()
  if (!['single-owner', 'shared'].includes(trustMode)) {
    throw new Error(`OPENFLARE_TRUST_MODE must be single-owner or shared, got ${trustMode}`)
  }
  if (
    !envFlagEnabled(envText, 'OPENFLARE_ENABLE_CONTAINERS') ||
    !envFlagEnabled(envText, 'OPENFLARE_ENABLE_STANDALONE_CONTAINERS')
  ) {
    return
  }

  const runtime = (readEnvValue(envText, 'OF_STANDALONE_RUNTIME') ?? 'runsc').trim()
  if (!['runsc', 'runc'].includes(runtime)) {
    throw new Error(`OF_STANDALONE_RUNTIME must be runsc or runc, got ${runtime}`)
  }
  const quota = (readEnvValue(envText, 'OF_STANDALONE_ENFORCE_DISK_QUOTA') ?? '0').trim()
  if (!['0', '1'].includes(quota)) {
    throw new Error(`OF_STANDALONE_ENFORCE_DISK_QUOTA must be 0 or 1, got ${quota}`)
  }
  if (trustMode !== 'shared') return

  if (runtime !== 'runsc') {
    throw new Error(
      'shared trust mode requires OF_STANDALONE_RUNTIME=runsc; runc has no tenant sandbox'
    )
  }
  if (quota !== '1') {
    throw new Error(
      'shared trust mode requires installer proof that container disk quotas are enforced (OF_STANDALONE_ENFORCE_DISK_QUOTA=1); run the installer with --reconfigure on an XFS pquota Docker data root'
    )
  }
  const { stdout } = await execTextImpl('docker', ['info', '--format', '{{json .Runtimes}}'], {
    timeoutMs,
  })
  if (!stdout.includes('"runsc"')) {
    throw new Error(
      'shared trust mode requires gVisor runsc registered with dockerd, but the live Docker runtime list does not include it'
    )
  }
}

async function assertExternalConfigLayout({ envFile, configRoot, repoDir }) {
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
      `authoritative env file is not accessible at ${envFile}; mount the config root at the same host path in the updater container (${error instanceof Error ? error.message : String(error)})`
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
      `OPENFLARE_CONFIG_ROOT is not accessible at ${configRoot}; mount it at the same host path in the updater container (${error instanceof Error ? error.message : String(error)})`
    )
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`OPENFLARE_CONFIG_ROOT must be a real directory, got ${configRoot}`)
  }
}

function validateDeclaredLocations({ envText, envFile, configRoot }) {
  const declaredEnvFile = readEnvValue(envText, 'OPENFLARE_ENV_FILE')
  if (declaredEnvFile !== null) {
    if (!isAbsolute(declaredEnvFile)) {
      throw new Error(`OPENFLARE_ENV_FILE inside ${envFile} must be absolute`)
    }
    if (!pathsEqual(declaredEnvFile, envFile)) {
      throw new Error(
        `env file location mismatch: updater reads ${envFile}, but that file declares OPENFLARE_ENV_FILE=${declaredEnvFile}; reconcile the installation before updating`
      )
    }
  }

  const declaredConfigRoot = readEnvValue(envText, 'OPENFLARE_CONFIG_ROOT')
  if (declaredConfigRoot !== null) {
    if (!isAbsolute(declaredConfigRoot)) {
      throw new Error(`OPENFLARE_CONFIG_ROOT inside ${envFile} must be absolute`)
    }
    if (!pathsEqual(declaredConfigRoot, configRoot)) {
      throw new Error(
        `config root mismatch: updater uses ${configRoot}, but ${envFile} declares OPENFLARE_CONFIG_ROOT=${declaredConfigRoot}; reconcile the installation before updating`
      )
    }
  }
}

const STORAGE_INIT_RELATIVE_PATH = join('deploy', 'docker', 'all-in-one', 'storage-init.mjs')

/** Whether the checked-out release ships storage-init (#2000), whose reconcile
 *  hook accepts the state-group config modes. */
async function releaseShipsStorageInit(repo) {
  try {
    return (await lstat(join(repo, STORAGE_INIT_RELATIVE_PATH))).isFile()
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false
    throw error
  }
}

/** Restore the legacy config ownership/modes a pre-#2000 release's reconcile
 *  hook validates before rollback runs it. A pre-#2000 reconcile refuses the
 *  storage-init group modes (0640 files, 0770/0750 directories) and requires
 *  config directories owned by the current updater uid, which the
 *  unprivileged updater cannot change itself. Run the same narrow one-shot
 *  root helper pattern as the self-refresh handoff. */
async function restoreRollbackConfigPermissions({
  hostname,
  execTextImpl,
  configRoot,
  envFile,
  log,
}) {
  const selfImage = (
    await execTextImpl('docker', ['inspect', '--format', '{{.Image}}', hostname], {
      timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
    })
  ).stdout.trim()
  if (!selfImage) {
    throw new Error('could not resolve updater container image for the rollback permissions helper')
  }
  const helperArgs = [
    'run',
    '--rm',
    // The helper only mutates mounted filesystem metadata; no network is
    // needed. Root is required to restore ownership/modes on root-owned host
    // bind mounts the updater uid cannot change itself.
    '--network',
    'none',
    '--user',
    '0:0',
    '--entrypoint',
    'node',
  ]
  for (const mountDir of helperConfigMountDirs(configRoot, envFile)) {
    helperArgs.push('-v', `${mountDir}:${mountDir}`)
  }
  const updaterUid = typeof process.getuid === 'function' ? process.getuid() : 1000
  helperArgs.push(
    '-e',
    `OPENFLARE_ROLLBACK_CONFIG_ROOT=${configRoot}`,
    '-e',
    `OPENFLARE_ROLLBACK_ENV_FILE=${envFile}`,
    '-e',
    `OPENFLARE_ROLLBACK_UID=${updaterUid}`,
    selfImage,
    '/app/lib/rollbackPermissionsHelper.mjs'
  )
  const result = await execTextImpl('docker', helperArgs, {
    timeoutMs: ROLLBACK_PERMISSIONS_TIMEOUT_MS,
  })
  const summary = lines(result.stdout ?? '').at(-1)
  await log(`rollback: ${summary ?? 'restored legacy config permissions'}`)
}

async function runReconcileHook({
  repo,
  manifest,
  envFile,
  configRoot,
  targetVersion,
  profiles,
  composeEnv,
  execTextImpl,
  log,
  label,
}) {
  const reconcile = manifest?.reconcile
  if (!reconcile) return false

  const scriptPath = join(repo, reconcile.script)
  let scriptInfo
  try {
    scriptInfo = await lstat(scriptPath)
  } catch (error) {
    if (error?.code === 'ENOENT' && !reconcile.required) {
      await log(`${label}: ${reconcile.script} is not present; skipping optional transitional hook`)
      return false
    }
    throw new Error(
      `${label}: required reconcile hook ${reconcile.script} is not present in the checked-out release`
    )
  }
  if (scriptInfo.isSymbolicLink() || !scriptInfo.isFile()) {
    throw new Error(`${label}: reconcile hook ${reconcile.script} must be a regular file`)
  }

  await log(`${label}: running ${reconcile.script}`)
  await execTextImpl(
    'node',
    [
      scriptPath,
      '--env-file',
      envFile,
      '--config-root',
      configRoot,
      '--target-version',
      targetVersion,
    ],
    {
      cwd: repo,
      env: {
        ...composeEnv,
        COMPOSE_PROFILES: profiles.join(','),
        OPENFLARE_REPO_DIR: repo,
        OPENFLARE_TARGET_VERSION: targetVersion,
      },
      timeoutMs: RECONCILE_TIMEOUT_MS,
    }
  )
  return true
}

async function validateReconciledRelease({
  manifest,
  envFile,
  configRoot,
  expectedVersion,
  activeProfiles,
  heading,
}) {
  const envText = await readFile(envFile, 'utf8')
  const actualVersion = readEnvValue(envText, 'OPENFLARE_IMAGE_TAG')
  if (actualVersion !== expectedVersion) {
    throw new Error(
      `${heading}: reconcile must leave OPENFLARE_IMAGE_TAG=${expectedVersion} in ${envFile} (found ${actualVersion ?? 'no active value'})`
    )
  }
  if (!manifest) return
  const problems = await evaluateReleaseRequirements(manifest, {
    envText,
    envFile,
    configRoot,
    activeProfiles,
  })
  if (problems.length) {
    throw new Error(formatRequirementProblems(problems, heading))
  }
}

/** Render the resolved compose model. The rendered output contains
 *  interpolated secrets: never copy stdout/stderr from a failed render into
 *  durable job state. */
async function readComposeModelWith(compose, composeEnv) {
  let rendered
  try {
    rendered = await compose(['config', '--format', 'json'], {
      env: composeEnv,
      timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
    })
  } catch (error) {
    if (error instanceof Error && error.code === 'EXEC_TIMEOUT') {
      throw new Error('unable to resolve the compose model: docker compose config timed out')
    }
    const exit = error instanceof Error && 'code' in error ? ` exit ${error.code}` : ''
    throw new Error(`unable to resolve the compose model${exit}`)
  }
  try {
    return JSON.parse(rendered.stdout)
  } catch {
    throw new Error('docker compose config --format json did not return valid JSON')
  }
}

/** Plan the fixed control -> edge -> runtime -> console stages. Every service in a
 *  stage's up set is convergence-gated — not just a hardcoded allowlist:
 *  edge/ingress and infrastructure services (traefik, postgres, redis,
 *  git-runner, plane-loopback, ...) are recreated by the same `compose up`
 *  and a crash-looping one must fail the rollout exactly like a core
 *  service. Services absent from the up set (disabled optional profiles)
 *  are naturally absent from the gate. Long-running services converge by
 *  running (+ healthy when a healthcheck exists); one-shot init services by
 *  clean exit.
 *
 *  The control stage names postgres alongside plane even though postgres is
 *  a third-party image outside the release train: the plane applies its
 *  schema at boot, so postgres must be started (fresh/disaster-recovery
 *  installs) and gated before the plane — naming it explicitly is what lets
 *  every stage run with `--no-deps` (see executeRolloutStages) without
 *  losing that ordering. Postgres stays in the runtime set as well, so a
 *  postgres that dies between the control and runtime stages still fails
 *  the runtime gate. */
const EDGE_ROUTER_SERVICE = 'cell-router'

export function rolloutStagePlan(services, composeModel) {
  const oneShotServices = oneShotServicesFromComposeModel(composeModel, services)
  const noRestartServices = noRestartServicesFromComposeModel(composeModel, services)
  const runtimeServices = services.filter(
    (service) => service !== 'plane' && service !== 'console' && service !== EDGE_ROUTER_SERVICE
  )
  const controlServices = services.includes('plane')
    ? ['postgres', 'plane'].filter((service) => services.includes(service))
    : []
  const stages = [
    { name: 'control', upServices: controlServices },
    // The edge router is replaced on its own, BEFORE the runtime chain. Its
    // short restart is covered by Traefik's tenant-upgrade-hold retry while
    // the old of-host keeps serving; the new router then holds tenant
    // requests (EDGE_UPSTREAM_HOLD_MS) while the runtime stage recreates
    // of-host. Recreating both in one `compose up` would stop the router
    // exactly while it holds requests for the of-host being replaced.
    {
      name: 'edge',
      upServices: services.includes(EDGE_ROUTER_SERVICE) ? [EDGE_ROUTER_SERVICE] : [],
    },
    { name: 'runtime', upServices: runtimeServices },
    { name: 'console', upServices: services.includes('console') ? ['console'] : [] },
  ]
  return stages
    .filter((stage) => stage.upServices.length > 0)
    .map((stage) => ({
      ...stage,
      oneShotServices: oneShotServices.filter((service) => stage.upServices.includes(service)),
      noRestartServices: noRestartServices.filter((service) => stage.upServices.includes(service)),
      waitServices: [...stage.upServices],
    }))
}

async function waitForServiceConvergence({
  compose,
  composeEnv,
  services,
  oneShotServices,
  noRestartServices = [],
  label,
  step,
  verifyTimeoutMs,
  pollIntervalMs,
}) {
  const deadline = Date.now() + verifyTimeoutMs
  for (;;) {
    const ps = await compose(['ps', '--all', '--format', 'json'], {
      env: composeEnv,
      timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
    })
    const state = convergenceState(parseComposePs(ps.stdout), services, {
      oneShotServices,
      noRestartServices,
    })
    if (state.done) return state
    // An exited/dead long-running service — or a one-shot init service that
    // exited non-zero — does not recover by waiting. Fail fast so rollback
    // starts seconds earlier.
    if (state.failed.length) {
      throw new UpdateFailed(
        step,
        `${label}: services failed convergence: ${state.failed.join(', ')}`
      )
    }
    if (Date.now() > deadline) {
      throw new UpdateFailed(
        step,
        `${label}: timed out waiting for service convergence: ${JSON.stringify(state)}`
      )
    }
    await sleep(pollIntervalMs)
  }
}

function stageMessage(rollback, stage, phase) {
  if (rollback) {
    const messages = {
      control: {
        start: 'rollback control: restoring plane',
        success: 'rollback control: plane verified healthy on the rollback version',
      },
      edge: {
        start: 'rollback edge: restoring cell-router',
        success: 'rollback edge: cell-router verified healthy on the rollback version',
      },
      runtime: {
        start: 'rollback runtime: restoring the worker runtime chain',
        success: 'rollback runtime: runtime chain verified healthy; tenant traffic restored',
      },
      console: {
        start: 'rollback console: restoring console',
        success: 'rollback console: console verified healthy on the rollback version',
      },
    }
    return messages[stage][phase]
  }
  const messages = {
    control: {
      start: 'control: updating plane (tenant traffic is not affected by this stage)',
      success: 'control: plane is healthy on the target version',
    },
    edge: {
      start: 'edge: updating cell-router (requests are retried at the gateway while it restarts)',
      success: 'edge: cell-router is healthy on the target version',
    },
    runtime: {
      start:
        'runtime: updating the worker runtime chain — tenant requests are held at cell-router until it is back (bounded by EDGE_UPSTREAM_HOLD_MS)',
      success: 'runtime: runtime chain healthy; tenant traffic restored',
    },
    console: {
      start: 'console: updating console',
      success: 'console: console is healthy on the target version',
    },
  }
  return messages[stage][phase]
}

/** Execute the fixed control -> edge -> runtime -> console rollout and health gates.
 *  Upgrade and rollback deliberately share this helper so rollback is verified
 *  with the same convergence semantics instead of merely requested. */
async function executeRolloutStages({
  compose,
  composeEnv,
  services,
  composeModel,
  verifyTimeoutMs,
  pollIntervalMs,
  log,
  rollback = false,
  onStage = null,
}) {
  const stages = rolloutStagePlan(services, composeModel)
  const verifiedServices = []
  const oneShotServices = [...new Set(stages.flatMap((stage) => stage.oneShotServices))]
  const noRestartServices = [...new Set(stages.flatMap((stage) => stage.noRestartServices))]
  for (const stage of stages) {
    await onStage?.(stage)
    const label = rollback ? `rollback ${stage.name}` : stage.name
    await log(stageMessage(rollback, stage.name, 'start'))
    // Edge and runtime services depend on a healthy plane (cell-init renders
    // through it; cell-router, backup-runner, git-runner and build-runner
    // wait on it), but plane belongs to the control stage, not this one. Re-check
    // it through the updater's own polling gate before touching the runtime
    // chain: a plane that is transiently restarting (pending, never a
    // failure verdict) is waited out for the full verify window instead of
    // aborting the stage. This replaces the dependency check `--no-deps`
    // removes below, without compose's one-shot snapshot of dependency
    // health (issue #805: a transiently unhealthy plane aborted the whole
    // runtime `up`, leaving a half-recreated chain and a rollback).
    if ((stage.name === 'edge' || stage.name === 'runtime') && services.includes('plane')) {
      try {
        await waitForServiceConvergence({
          compose,
          composeEnv,
          services: ['plane'],
          oneShotServices: [],
          noRestartServices: [],
          label,
          step: rollback ? 'rollback' : stage.name,
          verifyTimeoutMs,
          pollIntervalMs,
        })
      } catch (error) {
        annotateFailureStage(error, {
          name: stage.name,
          services: ['plane', ...stage.upServices],
        })
        throw error
      }
    }
    try {
      // --no-deps on every staged up, matching the edge-mode and scale-to-zero
      // restarts: the stage's up set is explicit and complete, so compose must
      // never expand it through depends_on to containers outside the stage.
      // Expansion is what pulled console (via traefik) and the plane health
      // gate into the runtime stage in issue #805. Dependencies *within* the
      // named set still order the starts — one-shot init services complete
      // before their dependents run — and health is enforced by the polling
      // convergence gate below, not by compose's dependency snapshot.
      await compose(['up', '-d', '--no-deps', ...stage.upServices], {
        env: composeEnv,
        timeoutMs: COMPOSE_UP_TIMEOUT_MS,
      })
      await waitForServiceConvergence({
        compose,
        composeEnv,
        services: stage.waitServices,
        oneShotServices: stage.oneShotServices,
        noRestartServices: stage.noRestartServices,
        label,
        step: rollback ? 'rollback' : stage.name,
        verifyTimeoutMs,
        pollIntervalMs,
      })
    } catch (error) {
      annotateFailureStage(error, { name: stage.name, services: stage.upServices })
      throw error
    }
    await log(stageMessage(rollback, stage.name, 'success'))
    verifiedServices.push(...stage.waitServices)
  }
  // Final all-services gate: a service verified in an early stage (plane,
  // postgres) that dies while a later stage recreates its neighbours must
  // still fail the rollout. With --no-deps nothing re-checks out-of-stage
  // dependencies during the later `up` calls, so this poll is the only
  // remaining verdict over the whole train — and it tolerates the same
  // transient restarting states as every stage gate.
  const allVerifiedServices = [...new Set(verifiedServices)]
  if (allVerifiedServices.length) {
    try {
      await waitForServiceConvergence({
        compose,
        composeEnv,
        services: allVerifiedServices,
        oneShotServices,
        noRestartServices,
        label: rollback ? 'rollback final' : 'final',
        step: rollback ? 'rollback' : 'verify',
        verifyTimeoutMs,
        pollIntervalMs,
      })
    } catch (error) {
      annotateFailureStage(error, { name: 'final', services: allVerifiedServices })
      throw error
    }
  }
  return { verifiedServices: allVerifiedServices, oneShotServices }
}

// Retired/target-only container cleanup is best-effort at the call sites (a
// cleanup hiccup must not fail an otherwise verified update or rollback),
// but a leaked `restart: unless-stopped` daemon keeps running against the
// wrong release forever unless the removal is retried. stop/rm therefore
// get a bounded retry with backoff here, and a still-failing removal is
// persisted as a pending-cleanup record in the updater state volume so the
// next update/rollback job retries it by container handle — by then the
// compose file in effect may no longer list the retired service at all.
const CONTAINER_CLEANUP_MAX_ATTEMPTS = 3
const CONTAINER_CLEANUP_RETRY_DELAYS_MS = [250, 500]

async function fsyncDirectory(path) {
  let handle
  try {
    handle = await open(path, 'r')
    await handle.sync()
  } catch {
    // Some virtualized Docker filesystems do not support directory fsync.
  } finally {
    await handle?.close().catch(() => {})
  }
}

export function pendingContainerCleanupFile(store) {
  return join(store.root, 'pending-container-cleanup.json')
}

export async function readPendingContainerCleanups(store) {
  if (!store?.root) return []
  let text
  try {
    text = await readFile(pendingContainerCleanupFile(store), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed?.entries) ? parsed.entries : []
  } catch {
    // A torn record must not wedge cleanup forever; the containers it named
    // are rediscovered by the next cleanup's compose enumeration.
    return []
  }
}

async function writePendingContainerCleanups(store, entries) {
  const file = pendingContainerCleanupFile(store)
  if (!entries.length) {
    await rm(file, { force: true })
    return
  }
  const tmp = `${file}.${process.pid}-${randomUUID()}.tmp`
  let handle
  try {
    handle = await open(tmp, 'wx', 0o600)
    await handle.writeFile(`${JSON.stringify({ entries }, null, 2)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(tmp, file)
    await fsyncDirectory(dirname(file))
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Persist a failed removal for retry at the next mutating job. Returns
 *  false when there is no state root to persist into (unit-test stores). */
export async function recordPendingContainerCleanup(store, entry) {
  if (!store?.root || !entry) return false
  const existing = await readPendingContainerCleanups(store).catch(() => [])
  const key = (candidate) =>
    `${(candidate.handles ?? []).join(',')}|${(candidate.services ?? []).join(',')}`
  const merged = [
    ...existing.filter((candidate) => key(candidate) !== key(entry)),
    {
      services: entry.services ?? [],
      handles: entry.handles ?? [],
      label: entry.label ?? 'container cleanup',
      attempts: entry.attempts ?? 1,
      lastError: entry.lastError ?? null,
      sourceJobId: entry.sourceJobId ?? null,
      recordedAt: entry.recordedAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ]
  await writePendingContainerCleanups(store, merged)
  return true
}

function isNoSuchContainerError(error) {
  return /no such container/i.test(error instanceof Error ? error.message : String(error))
}

async function stopAndRemoveContainers(handles, { env, execTextImpl }) {
  try {
    await execTextImpl('docker', ['stop', ...handles], {
      env,
      timeoutMs: CONTAINER_REMOVE_TIMEOUT_MS,
    })
  } catch (error) {
    if (!isNoSuchContainerError(error)) throw error
    // A batch stop can report one missing container while still stopping
    // the others; fall through to rm, which removes what stop left behind
    // and treats the missing handle the same way.
  }
  try {
    await execTextImpl('docker', ['rm', ...handles], {
      env,
      timeoutMs: CONTAINER_REMOVE_TIMEOUT_MS,
    })
  } catch (error) {
    if (!isNoSuchContainerError(error)) throw error
  }
}

async function enumerateProjectServiceContainers({ compose, composeEnv, services }) {
  const ps = await compose(['ps', '--all', '--orphans=true', '--format', 'json'], {
    env: composeEnv,
    timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
  })
  const wanted = new Set(services)
  const rows = parseComposePs(ps.stdout).filter((row) => wanted.has(row.Service))
  return {
    handles: [...new Set(rows.map((row) => row.ID ?? row.Name).filter(Boolean))],
    affected: [...new Set(rows.map((row) => row.Service))],
  }
}

/** Stop and remove the containers of retired services, scoped strictly to
 *  this compose project. `docker compose rm` cannot do this job: it errors
 *  with "no such service" for exactly the services at stake here — they are
 *  absent from the compose file in effect when cleanup runs. Instead the
 *  containers are enumerated through `compose ps`, which resolves the project
 *  itself (so unrelated containers are never touched) and — with orphans
 *  explicitly included — still lists containers whose service no longer
 *  exists in the compose file. Removal then uses plain docker stop+rm on the
 *  enumerated container ids. The updater itself is always excluded: it is the
 *  process performing the job, and removing it mid-flight would orphan the
 *  job exactly like recreating it would. On failure the thrown error carries
 *  a `pendingCleanup` record for recordPendingContainerCleanup. */
export async function removeProjectServiceContainers({
  compose,
  composeEnv,
  services,
  execTextImpl,
  log,
  label,
  sleepImpl = sleep,
}) {
  const retired = services.filter((service) => service !== UPDATER_SERVICE)
  if (!retired.length) return []
  let handles
  let affected
  try {
    ;({ handles, affected } = await enumerateProjectServiceContainers({
      compose,
      composeEnv,
      services: retired,
    }))
  } catch (error) {
    error.pendingCleanup = {
      services: retired,
      handles: [],
      label,
      attempts: 1,
      lastError: error instanceof Error ? error.message : String(error),
      recordedAt: new Date().toISOString(),
    }
    throw error
  }
  if (!handles.length) {
    await log(`${label}: no leftover containers for retired services: ${retired.join(', ')}`)
    return []
  }
  await log(`${label}: stopping and removing retired service containers: ${affected.join(', ')}`)
  let lastError = null
  for (let attempt = 1; attempt <= CONTAINER_CLEANUP_MAX_ATTEMPTS; attempt += 1) {
    try {
      await stopAndRemoveContainers(handles, { env: composeEnv, execTextImpl })
      return affected
    } catch (error) {
      lastError = error
      if (attempt < CONTAINER_CLEANUP_MAX_ATTEMPTS) {
        await sleepImpl(CONTAINER_CLEANUP_RETRY_DELAYS_MS[attempt - 1] ?? 500)
      }
    }
  }
  lastError.pendingCleanup = {
    services: affected,
    handles,
    label,
    attempts: CONTAINER_CLEANUP_MAX_ATTEMPTS,
    lastError: lastError instanceof Error ? lastError.message : String(lastError),
    recordedAt: new Date().toISOString(),
  }
  throw lastError
}

/** Retry every persisted pending removal once. Entries whose containers are
 *  gone are dropped; entries that still fail stay recorded (attempts and
 *  last error updated) for the next job. Never throws: a cleanup retry must
 *  not block the job that offers the chance to perform it. Returns the
 *  number of entries still pending. */
export async function retryPendingContainerCleanups({
  store,
  compose,
  composeEnv,
  execTextImpl,
  log = async () => {},
}) {
  const safeLog = async (line) => {
    try {
      await log(line)
    } catch {
      // Logging must not abort the retry sweep.
    }
  }
  if (!store?.root) return 0
  let entries
  try {
    entries = await readPendingContainerCleanups(store)
  } catch (error) {
    await safeLog(
      `pending cleanup: WARNING — could not read pending container cleanups (${
        error instanceof Error ? error.message : String(error)
      }); continuing`
    )
    return 0
  }
  if (!entries.length) return 0
  // A recorded service can be live again by the time the retry runs: a
  // rollback records target-only services, and a later update back to that
  // target re-declares them (compose may even reuse the recorded container).
  // Only services absent from the compose file in effect now are retired.
  let declared = null
  const declaredServices = async () => {
    if (!declared) {
      const out = await compose(['config', '--services'], {
        env: composeEnv,
        timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
      })
      declared = new Set(lines(out.stdout))
    }
    return declared
  }
  const remaining = []
  for (const entry of entries) {
    try {
      const recorded = entry.services ?? []
      const liveServices = []
      if (compose && recorded.length) {
        const set = await declaredServices()
        for (const service of recorded) if (set.has(service)) liveServices.push(service)
      }
      if (liveServices.length && liveServices.length === recorded.length) {
        await safeLog(
          `pending cleanup: dropped (${entry.label ?? 'container cleanup'}: ${recorded.join(
            ', '
          )}) — the compose file in effect declares these services again`
        )
        continue
      }
      if (entry.handles?.length && !liveServices.length) {
        await stopAndRemoveContainers(entry.handles, { env: composeEnv, execTextImpl })
      } else if (compose && recorded.length) {
        // With some recorded services live again the recorded handles may
        // include their containers, so re-enumerate the still-retired ones.
        const retired = recorded.filter(
          (service) => service !== UPDATER_SERVICE && !liveServices.includes(service)
        )
        const { handles } = await enumerateProjectServiceContainers({
          compose,
          composeEnv,
          services: retired,
        })
        if (handles.length) {
          await stopAndRemoveContainers(handles, { env: composeEnv, execTextImpl })
        }
      } else {
        throw new Error('pending cleanup entry names no containers or services')
      }
      await safeLog(
        `pending cleanup: removed retired service containers (${
          entry.label ?? 'container cleanup'
        }: ${(entry.services ?? []).join(', ') || 'recorded handles'})`
      )
    } catch (error) {
      remaining.push({
        ...entry,
        attempts: (entry.attempts ?? 0) + 1,
        lastError: error instanceof Error ? error.message : String(error),
        updatedAt: new Date().toISOString(),
      })
      await safeLog(
        `pending cleanup: WARNING — retry for (${entry.label ?? 'container cleanup'}: ${(
          entry.services ?? []
        ).join(', ')}) still failing (${
          error instanceof Error ? error.message : String(error)
        }); it stays recorded for the next job`
      )
    }
  }
  try {
    await writePendingContainerCleanups(store, remaining)
  } catch (error) {
    console.error(
      '[openflare-updater] pending container cleanup persistence failed (non-fatal):',
      error instanceof Error ? error.message : error
    )
  }
  return remaining.length
}

/** Restore an already-local release tag. Shared by the automatic rollback
 *  after a failed upgrade and the operator-triggered rollback job so both
 *  paths verify the same convergence instead of merely requesting it. The
 *  caller owns job-state recording: this function only performs the mutation
 *  and throws when any step fails. */
async function restoreRelease({
  store,
  job,
  execTextImpl,
  compose,
  composeEnv,
  hostname,
  hostRepo,
  envFile,
  configRoot,
  previousVersion,
  updateServices,
  targetServices,
  previousDigests,
  activeProfiles,
  verifyTimeoutMs,
  pollIntervalMs,
  sleepImpl = sleep,
}) {
  const log = (line) => store.appendLog(job, line)
  const git = (args) =>
    execTextImpl('git', ['-c', `safe.directory=${hostRepo}`, '-C', hostRepo, ...args], {
      timeoutMs: GIT_OPERATION_TIMEOUT_MS,
    })
  const readComposeModel = () => readComposeModelWith(compose, composeEnv)

  await log(`rollback: restoring ${previousVersion}`)
  await git(['checkout', '--detach', `refs/tags/${previousVersion}`])
  const rollbackRequirements = await readCheckedOutReleaseRequirements(hostRepo)
  const rollbackEnvText = await readFile(envFile, 'utf8')
  const generated = provisionGeneratedSecrets(rollbackEnvText, rollbackRequirements, {
    activeProfiles,
  })
  await writeEnvAtomic(
    envFile,
    upsertEnvValue(generated.text, 'OPENFLARE_IMAGE_TAG', previousVersion)
  )
  if (generated.added.length) {
    const detail = generated.added.map((entry) => `${entry.key} (${entry.length} hex chars)`)
    await log(
      `rollback: generated missing shared secret(s) in ${envFile}: ${detail.join(', ')}; existing values were not overwritten`
    )
  }
  // Older reconcile hooks require the legacy owner-only modes and directory
  // ownership restored by a root one-shot before they run in this
  // unprivileged container. Only a release predating #2000 needs that: a
  // release that ships storage-init accepts the group modes and normalizes
  // the tree again on compose up, so handing the operator's config tree to
  // the updater uid there would only take it away from the operator.
  if (await releaseShipsStorageInit(hostRepo)) {
    await log(
      `rollback: ${previousVersion} ships storage-init; legacy config permission restore not needed`
    )
  } else {
    await restoreRollbackConfigPermissions({
      hostname,
      execTextImpl,
      configRoot,
      envFile,
      log,
    })
  }
  await runReconcileHook({
    repo: hostRepo,
    manifest: rollbackRequirements,
    envFile,
    configRoot,
    targetVersion: previousVersion,
    profiles: activeProfiles,
    composeEnv,
    execTextImpl,
    log,
    label: 'rollback reconcile',
  })
  await validateReconciledRelease({
    manifest: rollbackRequirements,
    envFile,
    configRoot,
    expectedVersion: previousVersion,
    activeProfiles,
    heading: 'rollback required-configuration validation failed:',
  })
  // Intersect the upgrade's service list with what the OLD compose file
  // actually defines — a service added in the target release does not exist in
  // the rollback compose and would error the whole command.
  const rollbackComposeModel = await readComposeModel()
  const oldServices = lines(
    (
      await compose(['config', '--services'], {
        env: composeEnv,
        timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
      })
    ).stdout
  )
  const rollbackServices = (updateServices.length ? updateServices : ['plane', 'console']).filter(
    (service) => service !== UPDATER_SERVICE && oldServices.includes(service)
  )
  if (rollbackServices.length === 0) {
    throw new Error('rollback compose file produced an empty service restoration plan')
  }
  // Services the target release introduced have no place in the rolled-back
  // platform, and the rollback `up` cannot reconcile them because they do not
  // exist in the old compose file. A target-only daemon with
  // restart:unless-stopped would otherwise keep running against the
  // rolled-back plane forever. Remove those containers before restoring the
  // old services — best-effort, because a cleanup hiccup must not block the
  // restoration itself.
  const targetOnlyServices = targetServices.filter((service) => !oldServices.includes(service))
  try {
    await removeProjectServiceContainers({
      compose,
      composeEnv,
      services: targetOnlyServices,
      execTextImpl,
      log,
      label: 'rollback cleanup',
      sleepImpl,
    })
  } catch (cleanupError) {
    let recordedNote = ''
    try {
      if (
        cleanupError?.pendingCleanup &&
        (await recordPendingContainerCleanup(store, {
          ...cleanupError.pendingCleanup,
          sourceJobId: job.id,
        }))
      ) {
        recordedNote = '; recorded for retry at the start of the next update or rollback job'
      }
    } catch {
      // The warning below still records the failure in the job log.
    }
    await log(
      `rollback cleanup: WARNING — could not remove target-only service containers (${
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      }); continuing rollback${recordedNote}`
    )
  }
  const rollbackRollout = await executeRolloutStages({
    compose,
    composeEnv,
    services: rollbackServices,
    composeModel: rollbackComposeModel,
    verifyTimeoutMs,
    pollIntervalMs,
    log,
    rollback: true,
  })

  // Services have now demonstrably converged on the rollback version. Only now
  // is it truthful for the canonical config-root record to describe the
  // rollback images again; the job-scoped pre-upgrade evidence is the source
  // and remains intact for audit.
  if (!previousDigests?.entries?.length) {
    throw new Error('pre-upgrade image digest evidence is unavailable')
  }
  await writeImageDigestRecordAtomic(join(configRoot, 'image-digests.txt'), previousDigests.entries)
  return {
    restoredServices: rollbackServices,
    verifiedServices: rollbackRollout.verifiedServices,
    oneShotServices: rollbackRollout.oneShotServices,
    sourceFile: previousDigests.file ?? null,
  }
}

export class UpdateFailed extends Error {
  constructor(step, message, cause = undefined) {
    super(message)
    this.step = step
    this.cause = cause
  }
}

/** Typed preflight refusal for desired-vs-observed version divergence. The
 *  code is part of the durable job error text so the UI and operator can key
 *  on it exactly; the message carries the operator guidance. */
export class VersionDivergenceError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`)
    this.code = code
  }
}

/** Execute one release-train update. This function intentionally performs a
 *  fixed compose workflow only — the HTTP API cannot turn it into arbitrary
 *  shell or arbitrary Docker control. */
export async function performUpdate(job, store, config) {
  const {
    repoDir,
    composeFile = 'docker-compose.all-in-one.yml',
    envFile: configuredEnvFile,
    configRoot: configuredConfigRoot,
    execTextImpl = execText,
    execToFileImpl = execToFile,
    execToAgeFileImpl = execToAgeFile,
    ageBin = process.env.OPENFLARE_UPDATER_AGE_BIN || 'age',
    fetchImpl = fetch,
    releaseImageDigestsUrlTemplate = process.env.OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE,
    hostname = process.env.HOSTNAME,
    verifyTimeoutMs = 180_000,
    pollIntervalMs = 2_000,
    updateChannel = 'stable',
    sigstore = sigstoreConfigFromEnv(),
    sleepImpl = sleep,
    dockerSocketPath = DEFAULT_DOCKER_SOCKET_PATH,
    dockerSocketStatImpl = stat,
  } = config
  const envFile = configuredEnvFile ?? process.env.OPENFLARE_ENV_FILE ?? '/var/lib/openflare/.env'
  const explicitConfigRoot = configuredConfigRoot ?? process.env.OPENFLARE_CONFIG_ROOT ?? null
  const target = job.targetVersion
  const log = async (line) => store.appendLog(job, line)
  // Paranoid second-pass redaction: child-process stderr is embedded into
  // persisted job errors, and nothing upstream proves a failing command can
  // never echo a credential. Exact-match redact every secret-shaped env-file
  // value before the message is stored. Best-effort and cached per job.
  const redactSecrets = createEnvSecretRedactor(envFile)

  const fail = (step, error) => {
    if (error instanceof UpdateFailed) return error
    const message = error instanceof Error ? error.message : String(error)
    return new UpdateFailed(step, redactSecrets(message), error)
  }

  let step = 'preflight'
  let completed = false
  let targetServices = []
  let oldComposeServices = []
  let compose = null
  let composeEnv = process.env
  let profiles = []
  let overlays = []
  let composeEnvHostRepo = repoDir
  let previousVersion = null
  let checkoutDone = false
  let updateServices = []
  let targetRequirements = null
  let configRoot = explicitConfigRoot ?? dirname(envFile)
  let digestRecordPath = null
  let rollbackState = null
  let pullOnlyImages = []
  let releaseDigestEvidence = null
  let expectedOfctlSha256 = null
  let backupAgeRecipients = []
  let pgDumpTimeoutMs = DEFAULT_PG_DUMP_TIMEOUT_MS
  let dockerSocketGid = null
  const digestEvidence = {}

  const persistJobEvidence = async () => {
    if (Object.keys(digestEvidence).length) job.imageDigests = digestEvidence
    if (rollbackState) job.rollback = rollbackState
    await store.save(job)
  }

  const readComposeModel = () => readComposeModelWith(compose, composeEnv)

  const captureImageDigests = async ({
    phase,
    version,
    services,
    composeModel,
    extraImages = [],
  }) => {
    const images = [
      ...new Set([...imagesForComposeServices(composeModel, services), ...extraImages]),
    ]
    if (images.length === 0) {
      throw new Error(`no compose images available for ${phase} digest evidence`)
    }
    const entries = await inspectImageDigestEvidence(images, execTextImpl, {
      timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
    })
    const file = join(store.imageDigestsDir, `${job.id}-${phase}-image-digests.txt`)
    await writeImageDigestRecordAtomic(file, entries)
    digestEvidence[phase] = {
      version,
      services: [...new Set(services)],
      images,
      entries,
      file,
      recordedAt: new Date().toISOString(),
    }
    await persistJobEvidence()
    return digestEvidence[phase]
  }

  /** Pull-only release-train members are not compose services, so nothing in
   *  an ordinary deployment guarantees they are local — openflare-git-builder
   *  is pulled by git-runner only when a build job needs it. Rollback evidence
   *  cannot wait for that first build: if local inspection cannot produce
   *  digest evidence, pull the immutable release-coordinate image now and let
   *  the normal evidence capture below perform the authoritative inspection.
   *  Images already carrying usable digest evidence are left untouched. */
  const ensurePullOnlyDigestEvidenceImages = async (images) => {
    for (const image of [...new Set(images)]) {
      let inspectError = null
      try {
        await inspectImageDigestEvidence([image], execTextImpl, {
          timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
        })
        continue
      } catch (error) {
        inspectError = error
      }
      assertPullableImageReference(image)
      await log(`preflight: local digest evidence for ${image} is unavailable; pulling it`)
      try {
        await execTextImpl('docker', ['pull', image], {
          env: composeEnv,
          timeoutMs: COMPOSE_PULL_TIMEOUT_MS,
        })
      } catch (error) {
        const pullMessage = error instanceof Error ? error.message : String(error)
        const inspectMessage =
          inspectError instanceof Error ? inspectError.message : String(inspectError)
        throw new Error(
          `unable to pull digest-evidence image ${image}: ${pullMessage} (local inspection failed with: ${inspectMessage})`
        )
      }
    }
  }

  try {
    if (!isVersionInChannel(target, updateChannel)) {
      throw new UpdateFailed(
        step,
        `target must be a release tag readable in the ${updateChannel} channel, got ${target}`
      )
    }
    await store.transition(job, 'RUNNING', step, { startedAt: new Date().toISOString() })
    await log(`preflight: target ${target}`)

    // Docker-in-Docker path translation: compose must read the same absolute
    // path that the daemon will use for bind-mount sources.
    const daemonMounts = await inspectDaemonMounts({
      hostname,
      execTextImpl,
      timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
    })
    const hostRepoDir = await resolveDaemonRepoPath({
      containerPath: repoDir,
      hostname,
      execTextImpl,
      mounts: daemonMounts,
      timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
    })
    await ensureDaemonPathAlias(hostRepoDir, repoDir)
    const repo = hostRepoDir
    composeEnvHostRepo = hostRepoDir
    await log(`preflight: repository visible to docker daemon at ${repo}`)

    if (!isAbsolute(envFile)) {
      throw new UpdateFailed(step, `OPENFLARE_ENV_FILE must be an absolute path, got ${envFile}`)
    }
    if (daemonMounts.some((mount) => mount?.Type === 'bind' && mount?.Destination === envFile)) {
      throw new UpdateFailed(
        step,
        `authoritative env file ${envFile} is itself bind-mounted; mount its parent config directory instead so atomic replacement is visible`
      )
    }
    if (pathWithin(envFile, repo)) {
      throw new UpdateFailed(
        step,
        `authoritative env file ${envFile} is inside the release checkout ${repo}; migrate it outside the checkout (normally /var/lib/openflare/.env) before updating`
      )
    }

    let envText
    try {
      envText = await readFile(envFile, 'utf8')
    } catch (error) {
      throw new UpdateFailed(
        step,
        `authoritative env file is not readable at ${envFile}; mount its parent directory at the same host path in the updater container (${error instanceof Error ? error.message : String(error)})`
      )
    }
    const declaredConfigRoot = readEnvValue(envText, 'OPENFLARE_CONFIG_ROOT')
    configRoot = explicitConfigRoot ?? declaredConfigRoot ?? dirname(envFile)
    digestRecordPath = join(configRoot, 'image-digests.txt')
    digestEvidence.canonicalRecordPath = digestRecordPath
    await assertExternalConfigLayout({ envFile, configRoot, repoDir: repo })
    validateDeclaredLocations({ envText, envFile, configRoot })
    await log(`preflight: authoritative env file ${envFile}; config root ${configRoot}`)
    // The target release's socket consumers (updater, git-runner,
    // build-runner) run unprivileged and join the Docker socket group from
    // the env file. Resolve it before any mutation so a host without a
    // detectable socket fails here instead of after compose recreated the
    // services with the compose fallback group.
    try {
      dockerSocketGid = await resolveDockerSocketGid(envText, {
        socketPath: dockerSocketPath,
        statImpl: dockerSocketStatImpl,
      })
    } catch (error) {
      throw new UpdateFailed(step, error instanceof Error ? error.message : String(error))
    }
    if (dockerSocketGid.persisted) {
      if (dockerSocketGid.socketGid !== null && dockerSocketGid.socketGid !== dockerSocketGid.gid) {
        await log(
          `preflight: warning: ${DOCKER_SOCKET_GID_ENV}=${dockerSocketGid.gid} differs from the group of ${dockerSocketPath} (${dockerSocketGid.socketGid}); keeping the recorded value`
        )
      }
    } else {
      await log(
        `preflight: ${DOCKER_SOCKET_GID_ENV} is not recorded; detected group ${dockerSocketGid.gid} from ${dockerSocketPath}`
      )
    }
    try {
      await assertStandaloneTrustRequirements({
        envText,
        execTextImpl,
        timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
      })
    } catch (error) {
      throw new UpdateFailed(step, error instanceof Error ? error.message : String(error))
    }

    // The pre-upgrade dump is sealed to the same age recipients as the
    // backup-runner's artifacts. A malformed list (or an identity pasted by
    // mistake) fails here, before any mutation, rather than silently falling
    // back to a plaintext dump.
    try {
      backupAgeRecipients = parseAgeRecipients(readEnvValue(envText, AGE_RECIPIENTS_ENV))
      pgDumpTimeoutMs = pgDumpTimeoutMsFromEnv(envText)
    } catch (error) {
      throw new UpdateFailed(step, error instanceof Error ? error.message : String(error))
    }

    overlays = composeOverlaysForEnv(envText)
    const overlayProfiles = composeProfilesForOverlays(overlays)
    const bootstrapProfiles = composeProfilesForEnv(envText)
    composeEnv = controlledComposeEnvironment({ profiles: bootstrapProfiles, envFile, configRoot })
    if (overlays.length) await log(`preflight: compose overlays ${overlays.join(', ')}`)
    compose = (args, options = {}) =>
      execTextImpl(
        'docker',
        ['compose', ...composeArgs(repo, composeFile, envFile, overlays), ...args],
        {
          env: composeEnv,
          ...options,
        }
      )
    const composeArgv = (args) => [
      'compose',
      ...composeArgs(repo, composeFile, envFile, overlays),
      ...args,
    ]

    // A previous job may have left a retired-container removal pending
    // after a transient docker failure. Retry it now — by container handle,
    // so it still works when the current compose file no longer lists the
    // retired service — before this job mutates anything.
    await retryPendingContainerCleanups({ store, compose, composeEnv, execTextImpl, log })

    await log('preflight: checking git deployment checkout')
    // The updater runs as an unprivileged user while the bind-mounted
    // checkout may be owned by another host uid. Git >=2.35 refuses such
    // "dubious ownership" repositories outright; scoping safe.directory to
    // this one path per invocation avoids a global container config mutation.
    const git = (args) =>
      execTextImpl('git', ['-c', `safe.directory=${repo}`, '-C', repo, ...args], {
        timeoutMs: GIT_OPERATION_TIMEOUT_MS,
      })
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
    const resolvedTag = await git(['rev-parse', '--verify', tagRef])
    const resolvedTagCommit = resolvedTag.stdout.trim()
    // Containers (and Standalone containers on top of it) are opt-in through
    // compose overlays. A target release without one would drop the cell
    // back onto the bridge network (or strand the runner) while the env
    // still says the feature is on; refuse before touching the checkout.
    for (const overlay of overlays) {
      try {
        await git(['cat-file', '-e', `refs/tags/${target}:${overlay}`])
      } catch {
        const { flag, feature } = OVERLAY_ENV_FLAGS[overlay] ?? {
          flag: 'its feature flag',
          feature: 'its feature',
        }
        throw new UpdateFailed(
          step,
          `release ${target} has no ${overlay} but ${feature} is enabled on this install (${flag}=1); choose a newer release, or disable ${feature.toLowerCase()} with the installer first`
        )
      }
    }

    await log('preflight: discovering the running compose services')
    const existingServices = lines(
      (await compose(['ps', '--services', '-a'], { timeoutMs: DOCKER_QUERY_TIMEOUT_MS })).stdout
    )
    if (!existingServices.includes('plane') || !existingServices.includes('console')) {
      throw new UpdateFailed(
        step,
        'the all-in-one plane/console containers are not present in this Docker project'
      )
    }
    // The external env file is the authoritative record of the operator's
    // chosen profiles — including future profiles this updater version does
    // not know about. Container inference is the fallback for profiles enabled
    // with `--profile` on the CLI instead of COMPOSE_PROFILES.
    const envProfiles = readEnvValue(envText, 'COMPOSE_PROFILES')
    profiles = [
      ...new Set([
        ...profileList(envProfiles),
        ...profilesForExistingServices(existingServices),
        ...overlayProfiles,
      ]),
    ]
    composeEnv = controlledComposeEnvironment({ profiles, envFile, configRoot })
    await log(
      `preflight: preserving active profiles ${profiles.length ? profiles.join(',') : '(none)'}`
    )
    // The OLD release's compose service set is the diff baseline for retired
    // service cleanup in both directions: services the target drops must not
    // be left running after a successful upgrade, and services the target
    // adds must not survive a rollback. It must be captured now — once the
    // checkout moves to the target tag this information is unrecoverable.
    oldComposeServices = lines(
      (
        await compose(['config', '--services'], {
          env: composeEnv,
          timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
        })
      ).stdout
    )
    // Desired vs observed. The env pin is only a desired-state declaration:
    // the updater pins the target tag BEFORE pulling and converging, so a
    // crash in that window strands the installation with the pin ahead of
    // the running containers. The rollback point must therefore be the
    // version the release-train containers actually run — never the pin
    // alone — and a deployment with no single running version (mixed tags)
    // or no readable version at all must be refused rather than guessed.
    const trainServices = existingServices.filter((service) =>
      OPENFLARE_PULL_SERVICES.includes(service)
    )
    const observation = await observeRunningVersions({
      compose,
      execTextImpl,
      trainServices,
      timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
      isReadableVersion: (tag) => isVersionInChannel(tag, updateChannel),
    })
    const configured = await detectConfiguredVersion(repo, composeFile, envFile, updateChannel)
    const desired = configured.version

    if (observation.state === 'mixed') {
      const detail = Object.entries(observation.images)
        .map(([service, entry]) => `${service}=${entry.tag ?? 'unreadable'}`)
        .join(', ')
      throw new VersionDivergenceError(
        'OBSERVED_VERSION_MIXED',
        `running release-train containers disagree about their version (${detail}) — the deployment is half-applied and there is no single running version, so no honest rollback point exists. Converge the deployment onto one version manually first (drive forward onto the pinned OPENFLARE_IMAGE_TAG with compose up, or restore every service to the older tag), then retry`
      )
    }
    if (observation.state === 'unreadable') {
      throw new VersionDivergenceError(
        'OBSERVED_VERSION_UNREADABLE',
        `cannot determine a stable running version: ${observation.unreadable.join('; ')} — release-train container images must carry stable vX.Y.Z tags (a digest-pin, image id or dev build is not a version the updater can roll back to). Reconcile the deployment onto stable release tags manually before updating`
      )
    }
    const observed = observation.state === 'converged' ? observation.version : null

    if (observed && desired && observed !== desired && target !== desired) {
      // The panel admission layer refuses new targets in the detectable
      // stranded-install case (a non-converged newest job whose target is the
      // pin). This branch is the residual shape: a divergence the admission
      // layer cannot see — a manually edited pin, or a disaster-recovered env
      // file. The update itself is still convergence-safe BECAUSE the
      // rollback point below is the observed running version rather than the
      // stale pin: worst case, the rollback restores exactly what ran before.
      // Say so loudly instead of pretending the divergence does not exist.
      previousVersion = observed
      await log(
        `preflight: WARNING — desired pin ${desired} and running containers ${observed} disagree; the deployment was already diverged before this job. Proceeding toward ${target} with the rollback point set to the observed running version ${observed}, NOT the stale pin ${desired}`
      )
    } else if (observed && desired && observed !== desired && target === desired) {
      // Recovery resume: the pin is already the target, so this job is not a
      // new upgrade at all — it resumes driving the deployment toward the
      // convergence the interrupted job never reached. The rollback point is
      // still the observed running version: if convergence fails again, the
      // platform must be restored to what actually ran, not to the pin.
      previousVersion = observed
      await log(
        `preflight: env pin ${desired} is ahead of the running containers ${observed}; target equals the pin, so this job resumes the interrupted convergence — rollback point is the observed running version ${observed}`
      )
    } else if (observed) {
      // Mismatch cases are handled above, so here the observation either
      // agrees with the pin or is the only version truth there is.
      previousVersion = observed
      const note = desired
        ? 'desired pin and running containers agree'
        : 'no valid configured version; observed containers are the only truth'
      await log(
        `preflight: running version ${observed} observed from containers (rollback point); ${note}`
      )
    } else {
      // Observation impossible: no release-train containers exist at all —
      // the fresh disaster-recovery reinstall shape, where the operator has
      // restored the checkout/env/config but not yet started the stack. The
      // env pin is the only remaining truth; say so honestly in the log.
      previousVersion = configured.valid ? configured.version : null
      await log(
        `preflight: no running release-train containers observed (fresh or disaster-recovery install); falling back to the configured env pin ${previousVersion ?? 'unknown'} as the rollback point — it cannot be verified against running containers`
      )
    }
    if (!previousVersion) {
      throw new UpdateFailed(
        step,
        'cannot determine the current release version; refusing to update without a rollback point'
      )
    }
    if (versionTrack(previousVersion) !== versionTrack(target)) {
      throw new UpdateFailed(
        step,
        `refusing to mix release tracks: rollback point ${previousVersion} is ${versionTrack(previousVersion)}, target ${target} is ${versionTrack(target)}`
      )
    }

    await log(`preflight: checking target release required-config manifest for ${target}`)
    try {
      targetRequirements = await readTargetReleaseRequirements({ git, target })
    } catch (error) {
      throw new UpdateFailed(step, error instanceof Error ? error.message : String(error), error)
    }
    // Generated secrets are applied later, in the atomic env-file mutation
    // after backup and checkout. Preflight evaluates against a deterministic
    // non-secret stand-in for those additions so a release can make a newly
    // generated key required without the old env file blocking the upgrade;
    // post-reconcile validation still checks the real random values. Existing
    // active assignments — including explicit empty ones — are not considered
    // generated and therefore still fail closed here when invalid.
    const generatedPreview = provisionGeneratedSecrets(envText, targetRequirements, {
      activeProfiles: profiles,
      randomBytesImpl: (size) => Buffer.alloc(size),
    })
    const requirementProblems = await evaluateReleaseRequirements(targetRequirements, {
      envText: generatedPreview.text,
      envFile,
      configRoot,
      activeProfiles: profiles,
    })
    if (requirementProblems.length) {
      throw new UpdateFailed(step, formatRequirementProblems(requirementProblems))
    }
    await log(
      generatedPreview.added.length
        ? 'preflight: target release required configuration is present or declared for generation'
        : 'preflight: target release required configuration is present'
    )

    // Download release-published build digest evidence before any mutation.
    // The record is small, exact and channel-aligned (stable and rc releases);
    // if it is absent or malformed there is no trustworthy way to know what
    // the immutable-looking target tag resolved to, so the update fails before
    // backup/checkout/env mutation rather than after pulling.
    releaseDigestEvidence = await fetchReleaseImageDigests(target, {
      fetchImpl,
      template: releaseImageDigestsUrlTemplate,
    })
    await log(
      `preflight: downloaded release image digest evidence (${releaseDigestEvidence.entries.size} images)`
    )

    // Sigstore verification of the release evidence, before any mutation.
    // This is the hard fail-closed boundary of the release trust chain: the
    // digest record is only trustworthy because the release workflow signed
    // exactly these bytes with exactly this tag's workflow identity. The
    // commit binding additionally ties the signed evidence to the commit the
    // target tag resolves to in the local checkout, so a moved/clobbered tag
    // cannot pair genuine signed evidence with different checkout content.
    if (sigstore.allowUnsignedReleaseAssets) {
      await log(
        'preflight: WARNING OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 - release evidence signature verification is DISABLED by explicit operator opt-in; the digest record is unauthenticated transport-only evidence. This is a security regression: re-enable verification as soon as possible (see docs/image-pinning.md)'
      )
    } else {
      try {
        const bundle = await fetchReleaseSignatureBundle(target, {
          fetchImpl,
          template: releaseImageDigestsUrlTemplate,
        })
        const report = await verifyReleaseEvidenceSignature({
          tag: target,
          digestText: releaseDigestEvidence.text,
          bundleText: bundle.text,
          execTextImpl,
          fetchImpl,
          cosignUrl: sigstore.cosignUrl,
          cosignSha256: sigstore.cosignSha256,
          cosignBin: sigstore.cosignBin,
          trustedRoot: sigstore.trustedRoot,
        })
        assertCommitBinding({
          digestText: releaseDigestEvidence.text,
          resolvedCommit: resolvedTagCommit,
          tag: target,
        })
        try {
          // Only forward the binding when the signed record itself names the
          // target tag, so two tags on the same commit cannot mix release
          // assets. Older evidence records predate these headers/bindings; the
          // refresh helper re-verifies the evidence itself and fails closed if
          // the target publishes an ofctl without a usable tag-bound binding.
          if (extractReleaseRecordTag(releaseDigestEvidence.text) === target) {
            expectedOfctlSha256 = extractReleaseAssetSha256(releaseDigestEvidence.text, 'ofctl')
          }
        } catch {
          expectedOfctlSha256 = null
        }
        await log(
          `preflight: verified release evidence signature (identity ${report.identity}, issuer ${report.issuer}, commit binding ${resolvedTagCommit.slice(0, 12)}, verifier sha256:${report.cosignSha256.slice(0, 16)}...)`
        )
      } catch (error) {
        if (error instanceof ReleaseSignatureError) {
          throw new UpdateFailed(step, error.message, error)
        }
        throw error
      }
    }

    // Capture the rollback point before any mutation. This evidence is
    // inspected from the local Docker daemon rather than trusting the prior
    // canonical file, so it describes the images actually available to the
    // automatic rollback path.
    const currentComposeModel = await readComposeModel()
    const currentDigestServices = Object.keys(currentComposeModel.services ?? {}).filter(
      (service) => existingServices.includes(service)
    )
    const currentPullOnlyImages =
      profiles.includes('gitdeploy') && currentDigestServices.includes('git-runner')
        ? [gitBuilderImageFromComposeModel(currentComposeModel)]
        : []
    await ensurePullOnlyDigestEvidenceImages(currentPullOnlyImages)
    const previousDigestEvidence = await captureImageDigests({
      phase: 'previous',
      version: previousVersion,
      services: currentDigestServices,
      composeModel: currentComposeModel,
      extraImages: currentPullOnlyImages,
    })
    await log(
      `preflight: recorded current image digest evidence (${previousDigestEvidence.entries.length} images)`
    )

    step = 'backup'
    await store.transition(job, 'RUNNING', step)
    // Automatic rollback never reads this dump (it restores images, the
    // checkout and the env pin only); it is the manual data-recovery point.
    // That is what makes it safe to seal it to the offline age identity: the
    // updater never needs to decrypt it. With recipients configured pg_dump
    // streams straight into age, so plaintext never lands on the volume.
    const backupEncrypted = backupAgeRecipients.length > 0
    const pgDumpArgv = composeArgv(['exec', '-T', 'postgres', 'pg_dump', '-U', 'of', 'of_plane'])
    const backupFile = join(
      store.backupsDir,
      `${job.id}-postgres.sql${backupEncrypted ? '.age' : ''}`
    )
    let dumpBytes
    const dumpStartedAt = Date.now()
    if (backupEncrypted) {
      await log(
        `backup: dumping Postgres through age (${backupAgeRecipients.length} recipient(s)) to updater volume (${backupFile})`
      )
      const result = await execToAgeFileImpl('docker', pgDumpArgv, backupFile, {
        env: composeEnv,
        timeoutMs: pgDumpTimeoutMs,
        recipients: backupAgeRecipients,
        ageBin,
      })
      dumpBytes = result?.bytes ?? 0
    } else {
      await log(
        `backup: WARNING ${AGE_RECIPIENTS_ENV} is not set; writing an unencrypted (0600) dump to updater volume (${backupFile})`
      )
      await execToFileImpl('docker', pgDumpArgv, backupFile, {
        env: composeEnv,
        timeoutMs: pgDumpTimeoutMs,
      })
      dumpBytes = (await stat(backupFile)).size
    }
    if (dumpBytes < 128) {
      throw new UpdateFailed(step, 'Postgres backup is unexpectedly small; aborting before update')
    }
    const backupStat = await stat(backupFile)
    const dumpDurationMs = Date.now() - dumpStartedAt
    await log(
      backupEncrypted
        ? `backup: wrote ${backupStat.size} encrypted bytes (${dumpBytes} bytes of dump) in ${dumpDurationMs} ms; pg_dump timeout ${pgDumpTimeoutMs} ms`
        : `backup: wrote ${backupStat.size} bytes in ${dumpDurationMs} ms; pg_dump timeout ${pgDumpTimeoutMs} ms`
    )

    step = 'checkout'
    await store.transition(job, 'RUNNING', step)
    await log(`checkout: switching deployment checkout to ${target}`)
    await git(['checkout', '--detach', `refs/tags/${target}`])
    checkoutDone = true

    step = 'env'
    await store.transition(job, 'RUNNING', step)
    const currentEnvText = await readFile(envFile, 'utf8')
    // One atomic replacement carries both the release pin and any generated
    // shared secrets. Generation is add-only and valueless in the log: an
    // existing assignment is never overwritten, and only key names/lengths are
    // recorded after the write succeeds.
    const generated = provisionGeneratedSecrets(currentEnvText, targetRequirements, {
      activeProfiles: profiles,
    })
    let nextEnvText = upsertEnvValue(generated.text, 'OPENFLARE_IMAGE_TAG', target)
    // Persist the detected socket group in the same atomic replacement so
    // compose never recreates a socket consumer with the fallback group.
    if (!dockerSocketGid.persisted) {
      nextEnvText = upsertEnvValue(nextEnvText, DOCKER_SOCKET_GID_ENV, String(dockerSocketGid.gid))
    }
    await writeEnvAtomic(envFile, nextEnvText)
    if (!dockerSocketGid.persisted) {
      await log(`env: recorded ${DOCKER_SOCKET_GID_ENV}=${dockerSocketGid.gid} in ${envFile}`)
    }
    if (generated.added.length) {
      const detail = generated.added.map((entry) => `${entry.key} (${entry.length} hex chars)`)
      await log(
        `env: generated missing shared secret(s) in ${envFile}: ${detail.join(', ')}; existing values were not overwritten`
      )
    }
    await log(`env: pinned OPENFLARE_IMAGE_TAG=${target} in ${envFile}`)

    step = 'reconcile'
    await store.transition(job, 'RUNNING', step)
    await runReconcileHook({
      repo,
      manifest: targetRequirements,
      envFile,
      configRoot,
      targetVersion: target,
      profiles,
      composeEnv,
      execTextImpl,
      log,
      label: 'reconcile',
    })
    await validateReconciledRelease({
      manifest: targetRequirements,
      envFile,
      configRoot,
      expectedVersion: target,
      activeProfiles: profiles,
      heading: 'post-reconcile required-configuration validation failed:',
    })
    await log('reconcile: target configuration contract validated')

    step = 'plan'
    await store.transition(job, 'RUNNING', step)
    const baseProfileEnv = { ...composeEnv, COMPOSE_PROFILES: overlayProfiles.join(',') }
    const baseServices = lines(
      (
        await compose(['config', '--services'], {
          env: baseProfileEnv,
          timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
        })
      ).stdout
    )
    targetServices = lines(
      (
        await compose(['config', '--services'], {
          env: composeEnv,
          timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
        })
      ).stdout
    )
    const targetComposeModel = await readComposeModel()
    try {
      validateComposeImageSupplyChain(targetComposeModel, target, releaseDigestEvidence.entries)
    } catch (error) {
      throw new UpdateFailed(step, error instanceof Error ? error.message : String(error), error)
    }
    // An explicitly enabled gitdeploy profile must be able to introduce the
    // runner during this update; failover-style emergency profiles remain
    // existing-container-only and are not auto-enabled here.
    const updateSelectionExisting = [...existingServices]
    if (profiles.includes('gitdeploy') && !updateSelectionExisting.includes('git-runner')) {
      updateSelectionExisting.push('git-runner')
    }
    updateServices = selectUpdateServices({
      baseServices,
      targetServices,
      existingServices: updateSelectionExisting,
    })
    const pullServices = selectPullServices(updateServices)
    // The static service inventory above is not a forward-compatibility
    // boundary: a newer target release may introduce a first-party service
    // this updater version does not know by name. Pull every service whose
    // rendered image is an openflare-* release-train reference, while treating
    // third-party infrastructure as deliberately out of scope. Services sharing
    // one image (for example plane and its one-shot materializers) need only
    // one compose pull.
    const coveredPullImages = new Set(
      pullServices
        .map((service) => targetComposeModel.services?.[service]?.image)
        .filter((image) => typeof image === 'string')
    )
    for (const service of updateServices) {
      if (pullServices.includes(service)) continue
      const image = targetComposeModel.services?.[service]?.image
      if (typeof image !== 'string' || coveredPullImages.has(image)) continue
      if (!imageReferenceBasename(image).startsWith('openflare-')) continue
      pullServices.push(service)
      coveredPullImages.add(image)
    }
    pullOnlyImages = []
    if (profiles.includes('gitdeploy') && targetServices.includes('git-runner')) {
      const builderImage = gitBuilderImageFromComposeModel(targetComposeModel)
      if (!/(^|\/)openflare-git-builder:[^\s]+$/.test(builderImage)) {
        throw new UpdateFailed(
          step,
          'git builder image pin must name the openflare-git-builder release image'
        )
      }
      if ((builderImage.match(/@/g) ?? []).length > 1) {
        throw new UpdateFailed(
          step,
          `git builder image pin ${builderImage} carries a malformed digest suffix`
        )
      }
      const builderDigestAt = builderImage.lastIndexOf('@')
      const builderTaggedReference =
        builderDigestAt === -1 ? builderImage : builderImage.slice(0, builderDigestAt)
      if (!builderTaggedReference.endsWith(`:${target}`)) {
        throw new UpdateFailed(
          step,
          `git builder image pin ${builderImage} does not match target release ${target}`
        )
      }
      if (builderDigestAt !== -1) {
        const builderDigest = builderImage.slice(builderDigestAt + 1)
        if (releaseDigestEvidence.entries.get('openflare-git-builder') !== builderDigest) {
          throw new UpdateFailed(
            step,
            `git builder image pin ${builderImage} does not match the release-evidence digest`
          )
        }
      }
      pullOnlyImages.push(builderImage)
    }
    // Pulling the updater image is safe: unlike recreating the service, a pull
    // does not disturb the process performing the job. Including it here makes
    // the complete release train available for digest evidence before the first
    // container is recreated; the actual self-refresh still happens only after
    // the core platform has converged and the job is durable.
    if (targetServices.includes(UPDATER_SERVICE) && !pullServices.includes(UPDATER_SERVICE)) {
      pullServices.push(UPDATER_SERVICE)
    }
    if (pullServices.length === 0 || updateServices.length === 0) {
      throw new UpdateFailed(step, 'target compose file produced an empty update plan')
    }
    await log(`plan: pull ${pullServices.join(', ')}`)
    await log(`plan: reconcile ${updateServices.join(', ')}`)

    step = 'pull'
    await store.transition(job, 'RUNNING', step)
    await compose(['pull', ...pullServices], {
      env: composeEnv,
      timeoutMs: COMPOSE_PULL_TIMEOUT_MS,
    })
    for (const image of pullOnlyImages) {
      await execTextImpl('docker', ['pull', image], {
        env: composeEnv,
        timeoutMs: COMPOSE_PULL_TIMEOUT_MS,
      })
    }
    await log('pull: OpenFlare release images are local')
    const targetDigestEvidence = await captureImageDigests({
      phase: 'target',
      version: target,
      services: pullServices,
      composeModel: targetComposeModel,
      extraImages: pullOnlyImages,
    })
    const platformEvidence =
      releaseDigestEvidence.platforms.length > 0
        ? await inspectImagePlatformEvidence(
            targetDigestEvidence.entries
              .filter((entry) => imageReferenceBasename(entry.image).startsWith('openflare-'))
              .map((entry) => entry.image),
            execTextImpl,
            { timeoutMs: DOCKER_QUERY_TIMEOUT_MS }
          )
        : []
    const verifiedReleaseImages = verifyReleaseImageDigestEntries({
      entries: targetDigestEvidence.entries,
      releaseEntries: releaseDigestEvidence.entries,
      releasePlatforms: releaseDigestEvidence.platforms,
      platformDigests: releaseDigestEvidence.platformDigests,
      platformEvidence,
    })
    digestEvidence.releaseVerification = {
      version: target,
      url: releaseDigestEvidence.url,
      verifiedImages: verifiedReleaseImages.length,
      verifiedAt: new Date().toISOString(),
    }
    await persistJobEvidence()
    await log(
      `pull: recorded target image digest evidence (${targetDigestEvidence.entries.length} images); release digest verification passed for ${verifiedReleaseImages.length} first-party images`
    )

    // Staged rollout with health gates. Compose recreate is NOT transactional
    // — once a container is stopped its replacement must start or the service
    // is down — so the order is chosen to minimize blast radius:
    //   1. control: plane first. Tenant traffic never touches plane; if the
    //      new control plane cannot boot, the runtime is still running the
    //      old version and tenants see nothing at all.
    //   2. edge: cell-router alone, while the old runtime still serves.
    //      Traefik's tenant-upgrade-hold retry covers its short restart.
    //   3. runtime: the of-* chain. The tenant-facing interruption window —
    //      requests are held at cell-router (EDGE_UPSTREAM_HOLD_MS) instead
    //      of failing, and released as soon as of-host listens again.
    //   4. console: management UI last — least important, and it confirms the
    //      update API's own host is back.
    const rollout = await executeRolloutStages({
      compose,
      composeEnv,
      services: updateServices,
      composeModel: targetComposeModel,
      verifyTimeoutMs,
      pollIntervalMs,
      log,
      onStage: async (stage) => {
        step = stage.name
        await store.transition(job, 'RUNNING', step)
      },
    })

    step = 'verify'
    await store.transition(job, 'RUNNING', step)
    const detected = await detectConfiguredVersion(repo, composeFile, envFile, updateChannel)
    await log(`verify: healthy; configured version is now ${detected.version}`)

    // The canonical config-root record is the last piece of upgrade state to
    // move. Until this point it still describes the previous installation, so
    // a failed rollout never leaves target digests masquerading as the active
    // deployment. The job-scoped evidence files above remain the durable audit
    // trail for exactly what was pulled.
    const convergedDigestServices = [
      ...new Set([
        ...updateServices,
        ...(targetServices.includes(UPDATER_SERVICE) ? [UPDATER_SERVICE] : []),
      ]),
    ]
    const convergedDigestEvidence = await captureImageDigests({
      phase: 'converged',
      version: target,
      services: convergedDigestServices,
      composeModel: targetComposeModel,
      extraImages: pullOnlyImages,
    })
    await writeImageDigestRecordAtomic(digestRecordPath, convergedDigestEvidence.entries)
    digestEvidence.canonical = {
      path: digestRecordPath,
      version: target,
      updatedAt: new Date().toISOString(),
    }
    await persistJobEvidence()
    await log(
      `verify: updated config-root image digest record (${convergedDigestEvidence.entries.length} images)`
    )

    // The release train is converged and verified. The host CLI now needs to
    // match the installation's new pin. This is deliberately attempted in the
    // target updater image rather than in this process: an installation that
    // predates the dedicated ofctl mount was created by an older compose file,
    // so the running updater cannot see the host directory. The one-shot
    // helper supplies its own mount, runs exactly one fixed operation, and its
    // failure is logged without rewriting the successful platform result. The
    // stale-CLI notice in `ofctl upgrade` remains the operator-visible
    // fallback if anything here fails.
    step = 'ofctl'
    await store.transition(job, 'RUNNING', step)
    try {
      if (!targetServices.includes(UPDATER_SERVICE)) {
        await log(
          'ofctl: target release does not include the updater service; the installed CLI was not changed'
        )
      } else {
        const ofctlImage = targetComposeModel.services?.[UPDATER_SERVICE]?.image
        if (typeof ofctlImage !== 'string' || ofctlImage === '') {
          throw new Error('target compose model does not define the updater image')
        }
        const ofctl = resolveOfctlPath(await readFile(envFile, 'utf8'))
        if (ofctl.error) throw new Error(ofctl.error)

        await log(`ofctl: replacing ${ofctl.path} with the verified ${target} release asset`)
        const helperArgs = [
          'run',
          '--rm',
          // Narrow fixed-purpose helper container; root is required to
          // atomically replace the host-root-owned CLI in the bind mount.
          '--user',
          '0:0',
          '--entrypoint',
          'node',
          '-v',
          `${ofctl.directory}:/run/openflare-ofctl`,
        ]
        // Air-gap operator configuration (pre-staged verifier or trusted root)
        // must be visible at the same path the updater uses. Mount exactly
        // those files — never the whole config root, which also carries
        // secrets and deployment state the fixed-operation helper does not need.
        for (const mountFile of await helperSigstoreFileMounts(sigstore)) {
          helperArgs.push('-v', `${mountFile}:${mountFile}:ro`)
        }
        helperArgs.push(
          '-e',
          `OPENFLARE_OFCTL_TARGET=${target}`,
          '-e',
          'OPENFLARE_OFCTL_MOUNT=/run/openflare-ofctl',
          '-e',
          `OPENFLARE_OFCTL_DESTINATION=${ofctl.name}`
        )
        // Never forward the unsigned-evidence hatch: the replaced CLI executes
        // as root on the host, so an unsigned asset is never acceptable even
        // when the operator disabled verification for image digest evidence.
        if (sigstore.cosignBin) {
          helperArgs.push('-e', `OPENFLARE_COSIGN_BIN=${sigstore.cosignBin}`)
        }
        if (sigstore.cosignUrl) {
          helperArgs.push('-e', `OPENFLARE_COSIGN_URL=${sigstore.cosignUrl}`)
        }
        if (sigstore.cosignSha256) {
          helperArgs.push('-e', `OPENFLARE_COSIGN_SHA256=${sigstore.cosignSha256}`)
        }
        if (sigstore.trustedRoot) {
          helperArgs.push('-e', `OPENFLARE_SIGSTORE_TRUSTED_ROOT=${sigstore.trustedRoot}`)
        }
        if (releaseImageDigestsUrlTemplate) {
          helperArgs.push(
            '-e',
            `OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE=${releaseImageDigestsUrlTemplate}`
          )
        }
        if (expectedOfctlSha256) {
          helperArgs.push('-e', `OPENFLARE_OFCTL_EXPECTED_SHA256=${expectedOfctlSha256}`)
        }
        helperArgs.push(ofctlImage, '/app/lib/ofctlRefreshHelper.mjs')
        const result = await execTextImpl('docker', helperArgs, {
          timeoutMs: OFCTL_REFRESH_TIMEOUT_MS,
        })
        const summary = lines(result.stdout ?? '').at(-1)
        await log(`ofctl: ${summary ?? 'replacement helper completed'}`)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await log(
        `ofctl: replacement failed (${message}); the installed CLI was not changed. The stale-release notice in 'ofctl upgrade' remains the fallback until it is replaced with the ${target} release asset`
      )
    }

    await store.transition(job, 'SUCCEEDED', 'done', {
      result: {
        backupFile,
        backupEncrypted,
        previousVersion,
        updatedServices: updateServices,
        pulledServices: pullServices,
        verifiedServices: rollout.verifiedServices,
      },
    })
    // The update has already succeeded and been recorded; a failing final
    // log line must not convert it into a failure (and a spurious rollback).
    await log(`done: updated to ${target}`).catch((logError) => {
      console.error(
        '[openflare-updater] update completion log persistence failed (non-fatal):',
        logError instanceof Error ? logError.message : logError
      )
    })
    completed = true
  } catch (error) {
    const failure = fail(step, error)
    // This job runs fire-and-forget: persistence failures in the failure
    // path degrade to stderr records, never an unhandled rejection.
    await store.appendLog(job, `failed: ${failure.message}`).catch((logError) => {
      console.error(
        '[openflare-updater] update job log persistence failed (non-fatal):',
        logError instanceof Error ? logError.message : logError
      )
    })

    // Diagnostics come after the failure verdict and before rollback starts:
    // rollback may recreate or remove the very containers whose logs explain
    // the failure, and the diagnostic line budget keeps these entries newer
    // than anything the JobStore 500-line trim can evict. Collection is
    // best-effort and must never mask the original failure.
    try {
      const diagnosticLines = await collectFailureDiagnostics({
        error: failure,
        compose,
        composeEnv,
        execTextImpl,
        redact: redactSecrets,
        timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
      })
      for (const line of diagnosticLines) {
        try {
          await store.appendLog(job, line)
        } catch (logError) {
          console.error(
            '[openflare-updater] update diagnostics log persistence failed (non-fatal):',
            logError instanceof Error ? logError.message : logError
          )
          break
        }
      }
    } catch (diagnosticError) {
      console.error(
        '[openflare-updater] update diagnostics collection failed (non-fatal):',
        diagnosticError instanceof Error ? diagnosticError.message : diagnosticError
      )
    }

    // Best-effort automatic rollback. The old images are immutable local tags
    // (never pruned by this workflow) and the old compose/templates are
    // restored by the same git mechanism that applied the upgrade. Generated
    // configuration lives outside the checkout, so the checked-out release's
    // reconcile hook is run again before reconciling containers; this is why
    // that hook must be idempotent and must never rotate secrets. One attempt
    // only — a rollback loop would be worse than a clear failure. Caveat:
    // plane schema changes are additive-only by project convention, which is
    // what makes running the old plane binary on the already-migrated database
    // usually safe; a release breaking that convention must be called out in
    // its release notes.
    let rollbackNote = 'no rollback needed (nothing was modified yet)'
    if (checkoutDone && previousVersion && compose) {
      step = 'rollback'
      await store.transition(job, 'RUNNING', step).catch((transitionError) => {
        console.error(
          '[openflare-updater] rollback transition persistence failed (non-fatal):',
          transitionError instanceof Error ? transitionError.message : transitionError
        )
      })
      try {
        const rollback = await restoreRelease({
          store,
          job,
          execTextImpl,
          compose,
          composeEnv,
          hostname,
          hostRepo: composeEnvHostRepo,
          envFile,
          configRoot,
          previousVersion,
          updateServices,
          targetServices,
          previousDigests: digestEvidence.previous,
          activeProfiles: profiles,
          verifyTimeoutMs,
          pollIntervalMs,
          sleepImpl,
        })
        digestEvidence.rollback = {
          version: previousVersion,
          sourceFile: digestEvidence.previous?.file,
          canonicalRecordRestored: true,
          restoredAt: new Date().toISOString(),
        }
        rollbackState = {
          targetVersion: previousVersion,
          verified: true,
          verifiedServices: rollback.verifiedServices,
          oneShotServices: rollback.oneShotServices,
          digestRecordRestored: true,
          completedAt: new Date().toISOString(),
        }
        await persistJobEvidence()
        rollbackNote = `rollback to ${previousVersion} verified healthy; image digest evidence restored`
        await store.appendLog(job, `rollback: ${rollbackNote}`)
      } catch (rollbackError) {
        const rollbackMessage =
          rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
        rollbackState = {
          targetVersion: previousVersion,
          verified: false,
          error: rollbackMessage,
          failedAt: new Date().toISOString(),
        }
        await persistJobEvidence().catch(() => {})
        rollbackNote = `ROLLBACK FAILED — rollback verification did not complete (${rollbackMessage}); manual intervention required; Postgres backup is in the updater-state volume`
        await store.appendLog(job, `rollback: ${rollbackNote}`).catch(() => {})
      }
    }
    await store
      .transition(job, 'FAILED', failure.step, {
        error: `${failure.message} (${rollbackNote})`,
      })
      .catch((transitionError) => {
        console.error(
          '[openflare-updater] update job failure recording failed (non-fatal):',
          transitionError instanceof Error ? transitionError.message : transitionError
        )
      })
  }

  // Inverse cleanup direction: services the target release removed no longer
  // have a compose definition, so nothing ever stops their leftover old
  // containers — with restart:unless-stopped they would leak forever. The
  // platform has already converged without them, so removal is best-effort
  // and must not convert the completed update into a failure.
  if (completed && compose) {
    const removedServices = oldComposeServices.filter(
      (service) => !targetServices.includes(service)
    )
    try {
      await removeProjectServiceContainers({
        compose,
        composeEnv,
        services: removedServices,
        execTextImpl,
        log: async (line) => store.appendLog(job, line),
        label: 'post-update cleanup',
        sleepImpl,
      })
    } catch (error) {
      let recordedNote = ''
      try {
        if (
          error?.pendingCleanup &&
          (await recordPendingContainerCleanup(store, {
            ...error.pendingCleanup,
            sourceJobId: job.id,
          }))
        ) {
          recordedNote = '; recorded for retry at the start of the next update or rollback job'
        }
      } catch {
        // The warning below still records the failure in the job log.
      }
      await store
        .appendLog(
          job,
          `post-update cleanup: WARNING — could not remove retired service containers (${error instanceof Error ? error.message : String(error)})${recordedNote}`
        )
        .catch(() => {})
    }
  }

  // The core release train is already marked complete before refreshing the
  // updater itself. The recreate must NOT be driven by a compose client inside
  // the updater container: compose recreates imperatively (stop -> rm -> create
  // -> start), so a client killed by its own stop would never issue create —
  // the updater would simply vanish. Instead a detached one-shot helper
  // container (the same image, which carries docker+compose) runs the recreate
  // from outside the compose project. The helper image id comes from this very
  // container, so no registry reference is needed and it is guaranteed local.
  //
  // Verification contract: before the helper is launched the job records
  // updaterRefresh.state='pending' with the marker path; the helper writes a
  // completion marker into the shared updater-state volume on success AND on
  // failure; the next updater process evaluates it and surfaces the outcome
  // in /v1/status. There is no automated recovery — the surfacing is the
  // feature, the repair is a deliberate operator action.
  if (completed && compose && targetServices.includes('updater')) {
    try {
      await store.appendLog(
        job,
        'updater: refreshing updater sidecar; service may disconnect briefly'
      )
      const hostRepo = composeEnvHostRepo
      const selfImage = (
        await execTextImpl('docker', ['inspect', '--format', '{{.Image}}', hostname], {
          timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
        })
      ).stdout.trim()
      if (!selfImage) {
        throw new Error('could not resolve updater container image for the self-refresh helper')
      }

      // Resolve how the updater-state directory reaches this container so the
      // helper can write its completion marker into the same volume. Volume
      // mounts are referenced by name, host binds by source path. Without any
      // mount the state directory is container-local and job state itself
      // does not survive the recreate — nothing could ever be verified there,
      // so no pending state is recorded (which honestly means: unverifiable).
      const stripTrailing = (path) => String(path ?? '').replace(/\/+$/, '')
      const selfMounts = await inspectDaemonMounts({
        hostname,
        execTextImpl,
        timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
      })
      const stateMount = selfMounts.find(
        (mount) => stripTrailing(mount?.Destination) === stripTrailing(store.root)
      )
      let stateSource = null
      if (stateMount?.Type === 'volume' && typeof stateMount.Name === 'string' && stateMount.Name) {
        stateSource = stateMount.Name
      } else if (
        stateMount?.Type === 'bind' &&
        typeof stateMount.Source === 'string' &&
        stateMount.Source
      ) {
        stateSource = stateMount.Source
      }
      const markerFile = stateSource ? join(store.root, selfRefreshMarkerName(job.id)) : null
      if (markerFile) {
        job.updaterRefresh = {
          state: 'pending',
          markerFile,
          image: selfImage,
          startedAt: new Date().toISOString(),
        }
        await store.save(job)
      } else {
        await store.appendLog(
          job,
          `updater: WARNING — ${store.root} is not a mounted volume/bind in this container; the self-refresh outcome cannot be verified`
        )
      }

      const recreateArgs = [
        'compose',
        ...composeArgs(hostRepo, composeFile, envFile, overlays),
        'up',
        '-d',
        'updater',
      ]
      const helperArgs = [
        'run',
        '-d',
        '--rm',
        // Narrow fixed-purpose helper container; root is required to write
        // the completion marker and drive the host compose recreate.
        '--user',
        '0:0',
        '--entrypoint',
        'node',
        '-v',
        '/var/run/docker.sock:/var/run/docker.sock',
        '-v',
        `${hostRepo}:${hostRepo}`,
      ]
      // The env file is atomically renamed. Bind its containing directory —
      // never the file itself — or the helper would keep seeing the old inode.
      // The config root uses the same host/container path contract as the
      // updater service so compose file secret/bind sources resolve correctly.
      for (const mountDir of helperConfigMountDirs(configRoot, envFile)) {
        helperArgs.push('-v', `${mountDir}:${mountDir}:ro`)
      }
      if (stateSource) {
        helperArgs.push('-v', `${stateSource}:${stripTrailing(store.root)}`)
      }
      helperArgs.push(
        '-e',
        `COMPOSE_PROFILES=${profiles.join(',')}`,
        '-e',
        `OPENFLARE_ENV_FILE=${envFile}`,
        '-e',
        `OPENFLARE_CONFIG_ROOT=${configRoot}`,
        '-e',
        `OPENFLARE_SELF_REFRESH_COMPOSE_ARGS=${JSON.stringify(recreateArgs)}`
      )
      if (markerFile) {
        helperArgs.push(
          '-e',
          `OPENFLARE_SELF_REFRESH_MARKER=${markerFile}`,
          '-e',
          `OPENFLARE_SELF_REFRESH_JOB_ID=${job.id}`
        )
      }
      helperArgs.push(selfImage, '/app/lib/selfRefreshHelper.mjs')
      await execTextImpl('docker', helperArgs, { timeoutMs: DOCKER_QUERY_TIMEOUT_MS })
      await store.appendLog(job, 'updater: detached self-refresh helper started')
    } catch (error) {
      // A failed self-refresh must not convert the completed platform update
      // into a failed job; the old sidecar remains operable and can be updated
      // manually or on the next release. When the helper never even started,
      // say so in durable job state — the boot-time evaluation can then
      // surface 'start-failed' immediately instead of waiting out the grace
      // window for a marker that can never arrive.
      const message = error instanceof Error ? error.message : String(error)
      if (job.updaterRefresh?.state === 'pending') {
        job.updaterRefresh = {
          ...job.updaterRefresh,
          state: 'start-failed',
          error: message,
          failedAt: new Date().toISOString(),
        }
        await store.save(job).catch(() => {})
      }
      await store
        .appendLog(job, `updater: self-refresh did not complete (${message})`)
        .catch(() => {})
    }
  }
  // Bounded retention: full Postgres dumps and job records accumulate
  // otherwise. Best-effort — pruning failure must never fail the update.
  await store.pruneArtifacts().catch(() => {})
}

/** Execute an operator-triggered rollback to the previous release recorded by
 *  the latest succeeded update job. This is not a second downgrade channel:
 *  the server admits only that recorded target and the execution path
 *  re-validates the durable evidence before mutating anything. Data is never
 *  restored here — when the plane schema moved, the job fails closed and
 *  points at the update job's pre-upgrade backup. */
export async function performRollback(job, store, config) {
  const {
    repoDir,
    composeFile = 'docker-compose.all-in-one.yml',
    envFile: configuredEnvFile,
    configRoot: configuredConfigRoot,
    execTextImpl = execText,
    hostname = process.env.HOSTNAME,
    verifyTimeoutMs = 180_000,
    pollIntervalMs = 2_000,
    updateChannel = 'stable',
    sourceJob = null,
    sleepImpl = sleep,
  } = config
  const envFile = configuredEnvFile ?? process.env.OPENFLARE_ENV_FILE ?? '/var/lib/openflare/.env'
  const explicitConfigRoot = configuredConfigRoot ?? process.env.OPENFLARE_CONFIG_ROOT ?? null
  const target = job.targetVersion
  const fromVersion = job.fromVersion
  const log = (line) => store.appendLog(job, line)
  const redactSecrets = createEnvSecretRedactor(envFile)
  const fail = (step, error) => {
    if (error instanceof UpdateFailed) return error
    const message = error instanceof Error ? error.message : String(error)
    return new UpdateFailed(step, redactSecrets(message), error)
  }

  let step = 'preflight'
  let compose = null
  let composeEnv = process.env
  let configRoot = explicitConfigRoot ?? dirname(envFile)
  let targetServices = []
  let updateServices = []
  let backupFile = null

  try {
    if (!target || !fromVersion || fromVersion === target) {
      throw new UpdateFailed(
        step,
        'rollback job is missing a distinct fromVersion and targetVersion'
      )
    }
    const recorded = recordedPreviousVersion(sourceJob)
    if (recorded !== target || sourceJob?.targetVersion !== fromVersion) {
      throw new UpdateFailed(
        step,
        `rollback job does not match the recorded update evidence: expected ${fromVersion} -> ${target}, found ${
          sourceJob ? `${sourceJob.targetVersion} -> ${recorded ?? 'unrecorded'}` : 'no source job'
        }`
      )
    }
    const previousDigests = previousDigestEvidence(sourceJob)
    if (!previousDigests) {
      throw new UpdateFailed(
        step,
        'the update job did not record pre-upgrade image digest evidence; roll back manually from the pre-upgrade backup'
      )
    }
    backupFile = sourceJob.result?.backupFile ?? null

    await store.transition(job, 'RUNNING', step, { startedAt: new Date().toISOString() })
    await log(`preflight: rolling back ${fromVersion} -> ${target}`)

    const daemonMounts = await inspectDaemonMounts({
      hostname,
      execTextImpl,
      timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
    })
    const hostRepoDir = await resolveDaemonRepoPath({
      containerPath: repoDir,
      hostname,
      execTextImpl,
      mounts: daemonMounts,
      timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
    })
    await ensureDaemonPathAlias(hostRepoDir, repoDir)
    const repo = hostRepoDir
    await log(`preflight: repository visible to docker daemon at ${repo}`)

    if (!isAbsolute(envFile)) {
      throw new UpdateFailed(step, `OPENFLARE_ENV_FILE must be an absolute path, got ${envFile}`)
    }
    if (daemonMounts.some((mount) => mount?.Type === 'bind' && mount?.Destination === envFile)) {
      throw new UpdateFailed(
        step,
        `authoritative env file ${envFile} is itself bind-mounted; mount its parent config directory instead so atomic replacement is visible`
      )
    }
    if (pathWithin(envFile, repo)) {
      throw new UpdateFailed(
        step,
        `authoritative env file ${envFile} is inside the release checkout ${repo}; migrate it outside the checkout before rolling back`
      )
    }

    let envText
    try {
      envText = await readFile(envFile, 'utf8')
    } catch (error) {
      throw new UpdateFailed(
        step,
        `authoritative env file is not readable at ${envFile}; mount its parent directory at the same host path in the updater container (${
          error instanceof Error ? error.message : String(error)
        })`
      )
    }
    const declaredConfigRoot = readEnvValue(envText, 'OPENFLARE_CONFIG_ROOT')
    configRoot = explicitConfigRoot ?? declaredConfigRoot ?? dirname(envFile)
    await assertExternalConfigLayout({ envFile, configRoot, repoDir: repo })
    validateDeclaredLocations({ envText, envFile, configRoot })
    await log(`preflight: authoritative env file ${envFile}; config root ${configRoot}`)

    const overlays = composeOverlaysForEnv(envText)
    const overlayProfiles = composeProfilesForOverlays(overlays)
    const bootstrapProfiles = composeProfilesForEnv(envText)
    composeEnv = controlledComposeEnvironment({
      profiles: bootstrapProfiles,
      envFile,
      configRoot,
    })
    compose = (args, options = {}) =>
      execTextImpl(
        'docker',
        ['compose', ...composeArgs(repo, composeFile, envFile, overlays), ...args],
        { env: composeEnv, ...options }
      )
    const git = (args) =>
      execTextImpl('git', ['-c', `safe.directory=${repo}`, '-C', repo, ...args], {
        timeoutMs: GIT_OPERATION_TIMEOUT_MS,
      })

    // Same pending-cleanup retry as the upgrade job, before any rollback
    // mutation: a leaked target-only daemon from an earlier failure must
    // not keep running against the rolled-back plane.
    await retryPendingContainerCleanups({ store, compose, composeEnv, execTextImpl, log })

    await log('preflight: checking git deployment checkout')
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

    // The compose service set captured below decides which target-only
    // containers cleanup may remove. Verify the checkout really is the release
    // the env pin claims, so an unexpected checkout cannot make cleanup act on
    // a different release's services.
    let headCommit = ''
    let tagCommit = ''
    try {
      headCommit = (await git(['rev-parse', 'HEAD'])).stdout.trim()
      tagCommit = (await git(['rev-parse', `refs/tags/${fromVersion}^{commit}`])).stdout.trim()
    } catch {
      headCommit = ''
      tagCommit = ''
    }
    if (!headCommit || headCommit !== tagCommit) {
      throw new UpdateFailed(
        step,
        `the release checkout is not the deployed release ${fromVersion}; reconcile the checkout to that tag before rolling back`
      )
    }

    const configured = await detectConfiguredVersion(repo, composeFile, envFile, updateChannel)
    if (configured.version !== fromVersion) {
      throw new UpdateFailed(
        step,
        `the deployment is pinned to ${configured.version ?? 'no readable release tag'}, not ${fromVersion}; the recorded rollback point no longer describes this deployment`
      )
    }

    const existingServices = lines(
      (await compose(['ps', '--services', '-a'], { timeoutMs: DOCKER_QUERY_TIMEOUT_MS })).stdout
    )
    const profiles = [
      ...new Set([
        ...profileList(readEnvValue(envText, 'COMPOSE_PROFILES')),
        ...profilesForExistingServices(existingServices),
        ...overlayProfiles,
      ]),
    ]
    composeEnv = controlledComposeEnvironment({ profiles, envFile, configRoot })
    targetServices = lines(
      (
        await compose(['config', '--services'], {
          env: composeEnv,
          timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
        })
      ).stdout
    )

    // The newer plane applies schema.sql at boot, so a differing schema file
    // means migrations ran after the rollback target was last deployed. The
    // endpoint refuses instead of running the older binary against a database
    // it may not understand, and points at the update job's backup.
    let schema
    try {
      schema = await planeSchemaChangedBetweenReleases({
        git,
        fromVersion,
        toVersion: target,
      })
    } catch (error) {
      throw new UpdateFailed(
        step,
        `${error instanceof Error ? error.message : String(error)}; refusing to roll back without schema evidence. ${
          backupFile
            ? `The pre-upgrade backup for update job ${sourceJob.id} is at ${backupFile}.`
            : `The pre-upgrade backup for update job ${sourceJob.id} is in the updater-state volume.`
        }`,
        error
      )
    }
    if (schema.changed) {
      throw new UpdateFailed(
        step,
        schemaMigrationRefusalMessage({
          fromVersion,
          toVersion: target,
          sourceJobId: sourceJob.id,
          backupFile,
        })
      )
    }
    await log(`preflight: plane schema is unchanged between ${target} and ${fromVersion}`)

    const plannedServices = Array.isArray(sourceJob.result?.updatedServices)
      ? sourceJob.result.updatedServices
      : []
    updateServices = plannedServices.length ? plannedServices : targetServices

    step = 'rollback'
    await store.transition(job, 'RUNNING', step)
    const rollback = await restoreRelease({
      store,
      job,
      execTextImpl,
      compose,
      composeEnv,
      hostname,
      hostRepo: repo,
      envFile,
      configRoot,
      previousVersion: target,
      updateServices,
      targetServices,
      previousDigests,
      activeProfiles: profiles,
      verifyTimeoutMs,
      pollIntervalMs,
      sleepImpl,
    })
    const completedAt = new Date().toISOString()
    job.rollback = {
      targetVersion: target,
      verified: true,
      verifiedServices: rollback.verifiedServices,
      oneShotServices: rollback.oneShotServices,
      digestRecordRestored: true,
      completedAt,
    }
    job.imageDigests = {
      rollback: {
        version: target,
        sourceJobId: sourceJob.id,
        sourceFile: rollback.sourceFile,
        canonicalRecordRestored: true,
        restoredAt: completedAt,
      },
    }
    await store.transition(job, 'SUCCEEDED', 'done', {
      result: {
        rolledBackFrom: fromVersion,
        backupFile,
        backupEncrypted: sourceJob.result?.backupEncrypted ?? null,
        restoredServices: rollback.restoredServices,
        verifiedServices: rollback.verifiedServices,
      },
    })
    // The rollback has already succeeded and been recorded; a failing final
    // log line must not convert it into a FAILED job via the catch below.
    await log(`done: rolled back to ${target}`).catch((logError) => {
      console.error(
        '[openflare-updater] rollback completion log persistence failed (non-fatal):',
        logError instanceof Error ? logError.message : logError
      )
    })
  } catch (error) {
    const failure = fail(step, error)
    await store.appendLog(job, `failed: ${failure.message}`).catch(() => {})
    const backupHint = backupFile
      ? `the pre-upgrade Postgres backup for update job ${job.sourceUpdateJobId ?? 'unknown'} is at ${backupFile}`
      : 'the pre-upgrade Postgres backup is in the updater-state volume'
    if (step === 'rollback') {
      job.rollback = {
        targetVersion: target,
        verified: false,
        error: failure.message,
        failedAt: new Date().toISOString(),
      }
      await store.save(job).catch(() => {})
    }
    const rollbackNote =
      step === 'rollback'
        ? `ROLLBACK FAILED — operator-triggered rollback did not complete; manual intervention required; ${backupHint}`
        : 'no rollback was attempted (nothing was modified yet)'
    await store
      .transition(job, 'FAILED', failure.step, {
        error: `${failure.message} (${rollbackNote})`,
      })
      .catch((transitionError) => {
        console.error(
          '[openflare-updater] rollback job failure recording failed (non-fatal):',
          transitionError instanceof Error ? transitionError.message : transitionError
        )
      })
  }
}
