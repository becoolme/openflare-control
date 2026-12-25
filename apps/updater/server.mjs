#!/usr/bin/env node
/**
 * Narrow in-panel update agent for the all-in-one Docker deployment.
 *
 * Security boundary: this service is the only component with the Docker
 * socket, is never published on a host port, and exposes only fixed release
 * check/update operations. The console proxies these endpoints with a
 * server-side token; arbitrary shell, image or compose input is not accepted.
 */
import { readFileSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, isAbsolute, join } from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import { setImmediate } from 'node:timers'
import { evaluateTargetAdmission } from './lib/admission.mjs'
import { edgeModeState, normalizeEdgeMode, performEdgeModeSwitch } from './lib/edgeMode.mjs'
import { performScaleZeroSwitch, scaleZeroState } from './lib/scaleZero.mjs'
import { JobStore, jobSummary, serializeJob } from './lib/jobs.mjs'
import { queryReleaseUpdate, RELEASE_EVIDENCE_GATE, UpdateCheckError } from './lib/registry.mjs'
import { releaseNotesForUpdate } from './lib/releaseNotes.mjs'
import { evaluateSelfRefresh } from './lib/selfRefresh.mjs'
import { compareReleaseVersions, isVersionInChannel, versionTrack } from './lib/semver.mjs'
import { normalizeUpdateChannel, updateChannelFromEnvText } from './lib/updateChannel.mjs'
import { readEnvValue, upsertEnvValue, writeEnvAtomic } from './lib/envFile.mjs'
import { createLastCheckWriter, readLastCheckFile } from './lib/lastCheck.mjs'
import { performRollback, performUpdate } from './lib/update.mjs'
import {
  evaluateRollbackAdmission,
  latestSucceededUpdateJob,
  planeSchemaChangedBetweenReleases,
  recordedPreviousVersion,
  schemaMigrationRefusalMessage,
} from './lib/rollback.mjs'
import { execText } from './lib/proc.mjs'
import { startReleaseImageSweep } from './lib/releaseImageSweep.mjs'
import { createEnvSecretRedactor } from './lib/redaction.mjs'
import { sigstoreConfigFromEnv } from './lib/releaseSignatureVerification.mjs'
import { detectConfiguredVersion } from './lib/version.mjs'
import { AdvisoryFeedStore, advisoryConfigFromEnv } from './lib/securityAdvisories.mjs'
import {
  extensionInstallState,
  listInstalledExtensions,
  performExtensionInstall,
  performExtensionRemove,
  performExtensionUpgrade,
} from './lib/extensions.mjs'
import {
  ExtensionInputError,
  normalizeExtensionInstallInput,
  normalizeExtensionRemoveInput,
  normalizeExtensionUpgradeInput,
} from './lib/extensionOverride.mjs'

const secret = (name) => {
  const file = process.env[`${name}_FILE`]
  if (file) {
    const value = readFileSync(file, 'utf8').trim()
    if (!value) throw new Error(`${name}_FILE is empty`)
    return value
  }
  return process.env[name] ?? ''
}

const port = Number(process.env.UPDATER_PORT ?? 8790)
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('UPDATER_PORT must be 1..65535')
}
const token = secret('OPENFLARE_UPDATER_TOKEN')
if (!token) throw new Error('OPENFLARE_UPDATER_TOKEN is required')
if (token.length < 32) throw new Error('OPENFLARE_UPDATER_TOKEN must be at least 32 characters')

const registry = process.env.OPENFLARE_REGISTRY ?? 'ghcr.io/becoolme'
const repoDir = process.env.OPENFLARE_REPO_DIR ?? '/openflare'
// OPENFLARE_STATE_DIR is deliberately container-internal job state (/state).
// Host configuration is a separate, explicit path contract.
const stateDir = process.env.OPENFLARE_STATE_DIR ?? '/state'
const composeFile = process.env.OPENFLARE_COMPOSE_FILE ?? 'docker-compose.all-in-one.yml'
const envFile = process.env.OPENFLARE_ENV_FILE ?? '/var/lib/openflare/.env'
const configRoot = process.env.OPENFLARE_CONFIG_ROOT ?? null
if (!isAbsolute(envFile)) throw new Error('OPENFLARE_ENV_FILE must be an absolute path')
if (configRoot !== null && !isAbsolute(configRoot)) {
  throw new Error('OPENFLARE_CONFIG_ROOT must be an absolute path')
}
// Sigstore verification policy is validated once at boot so a malformed
// operator override fails fast and loudly instead of surfacing halfway
// through a mutating update job. allowUnsignedReleaseAssets is the explicit
// security-regression hatch documented in docs/image-pinning.md.
const sigstore = sigstoreConfigFromEnv()
if (sigstore.allowUnsignedReleaseAssets) {
  console.warn(
    '[openflare-updater] WARNING: OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 - release evidence signature verification is disabled; release evidence is unauthenticated'
  )
}

const extensionConfigRoot = () => configRoot ?? dirname(envFile)
const store = new JobStore(stateDir)
await mkdir(stateDir, { recursive: true, mode: 0o700 })
await store.init()
const advisoryFeed = new AdvisoryFeedStore(
  join(stateDir, 'advisory-feed.json'),
  advisoryConfigFromEnv()
)
advisoryFeed.start()
const lastCheckFile = join(stateDir, 'last-check.json')
const readLastCheck = () => readLastCheckFile(lastCheckFile)
const writeLastCheck = createLastCheckWriter(lastCheckFile)

// Read-only git queries for rollback admission. The updater container mounts
// the release checkout at the same path, so this borrows the same
// dubious-ownership scope as the update job.
const ROLLBACK_GIT_TIMEOUT_MS = 120_000
const releaseGit = (args) =>
  execText('git', ['-c', `safe.directory=${repoDir}`, '-C', repoDir, ...args], {
    timeoutMs: ROLLBACK_GIT_TIMEOUT_MS,
  })

/** The self-refresh handoff is deliberately not waited on by the job that
 *  launches it, so the truth about it is evaluated from durable evidence:
 *  the newest job that recorded updaterRefresh state, plus the completion
 *  marker the helper writes into this same state volume. */
async function selfRefreshStatus() {
  const refreshJob = (await store.list()).find((job) => job?.updaterRefresh)
  if (!refreshJob) return null
  const evaluation = await evaluateSelfRefresh(refreshJob.updaterRefresh)
  if (!evaluation) return null
  return { jobId: refreshJob.id, targetVersion: refreshJob.targetVersion, ...evaluation }
}

// Boot-time surfacing: the first truth about the handoff is told in the
// container log even before anyone polls the API. A non-verified state is
// a warning, not a crash — the update surface must stay up to show it.
try {
  const bootRefresh = await selfRefreshStatus()
  if (bootRefresh && bootRefresh.state !== 'verified' && bootRefresh.state !== 'pending') {
    console.error(`[openflare-updater] WARNING — ${bootRefresh.summary} (job ${bootRefresh.jobId})`)
  }
} catch (error) {
  console.error(
    '[openflare-updater] self-refresh evaluation failed (non-fatal):',
    error instanceof Error ? error.message : error
  )
}

const expectedAuth = Buffer.from(`Bearer ${token}`)
const authorized = (req) => {
  const got = Buffer.from(req.headers.authorization ?? '')
  return got.length === expectedAuth.length && timingSafeEqual(got, expectedAuth)
}

const send = (res, status, body) => {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(`${JSON.stringify(body)}\n`)
}
const ok = (res, data, status = 200) => send(res, status, { data })
const fail = (res, status, code, message) => send(res, status, { error: { code, message } })
const UPDATE_CHECK_FAILED_MESSAGE = 'update check failed; details are in the updater logs'
const logUpdateCheckFailure = (operation, error) => {
  console.error(`[openflare-updater] ${operation} failed:`, error)
}

async function readJsonBody(req, limit = 16 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('request body must be JSON')
  }
}

/** Only checks produced by the digest-evidence-gated discovery algorithm may
 *  become offers. In particular, a last-check.json written by an older updater
 *  during the mutable-tag-only window must disappear after the updater is
 *  repaired/refreshed instead of continuing to offer a half-published release. */
function usableLastCheck(storedCheck, channel) {
  if (storedCheck?.evidenceGate !== RELEASE_EVIDENCE_GATE) return null
  if ((storedCheck?.channel ?? 'stable') !== channel) return null
  return storedCheck
}

async function updateChannelState() {
  try {
    const state = updateChannelFromEnvText(await readFile(envFile, 'utf8'))
    return { ...state, available: true, error: null }
  } catch (error) {
    // Missing/unreadable/invalid configuration fails closed for mutation. The
    // effective stable fallback is retained only so status/check rendering can
    // never accidentally leak rc discovery into a stable deployment.
    return {
      channel: 'stable',
      configured: null,
      source: 'unavailable',
      available: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function currentVersionInfo(channel = 'stable') {
  try {
    return await detectConfiguredVersion(repoDir, composeFile, envFile, channel)
  } catch (error) {
    return {
      version: null,
      source: 'unavailable',
      valid: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function supportFor(versionInfo, channelState) {
  if (!channelState.available) {
    return {
      supported: false,
      reason: `the update channel configuration is unreadable or invalid: ${channelState.error}`,
    }
  }
  if (!versionInfo.valid) {
    return {
      supported: false,
      reason:
        channelState.channel === 'rc'
          ? 'the deployment is not pinned to a readable stable or rc release tag (source builds/dev tags must be updated manually)'
          : 'the deployment is not pinned to a stable release tag (source builds/dev tags must be updated manually)',
    }
  }
  if (!String(registry).replace(/\/+$/, '').startsWith('ghcr.io/')) {
    return {
      supported: false,
      reason: 'in-panel update checks currently support the default ghcr.io release registry',
    }
  }
  return { supported: true, reason: null }
}

async function edgeModePayload() {
  try {
    const envText = await readFile(envFile, 'utf8')
    const state = edgeModeState(envText)
    return { mode: state.mode, baseDomain: state.baseDomain, available: true }
  } catch {
    return { mode: null, baseDomain: null, available: false }
  }
}

const DEFAULT_EDGE_UPSTREAM_HOLD_MS = 60_000
const MAX_EDGE_UPSTREAM_HOLD_MS = 300_000

/** Report the configured request-hold window so the console can state the
 *  tenant-traffic impact before a platform update starts. The compose default
 *  applies when the env file does not set the key; invalid values fall back to
 *  that default because the cell-router would reject them on start. */
async function edgeUpstreamHoldMsPayload() {
  try {
    const envText = await readFile(envFile, 'utf8')
    const raw = readEnvValue(envText, 'OPENFLARE_EDGE_UPSTREAM_HOLD_MS')
    if (raw === null) return DEFAULT_EDGE_UPSTREAM_HOLD_MS
    const trimmed = raw.trim()
    if (!/^[0-9]+$/.test(trimmed)) return DEFAULT_EDGE_UPSTREAM_HOLD_MS
    const value = Number(trimmed)
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_EDGE_UPSTREAM_HOLD_MS)
      return DEFAULT_EDGE_UPSTREAM_HOLD_MS
    return value
  } catch {
    return DEFAULT_EDGE_UPSTREAM_HOLD_MS
  }
}

async function scaleZeroPayload() {
  try {
    const envText = await readFile(envFile, 'utf8')
    const state = scaleZeroState(envText)
    return {
      enabled: state.enabled,
      configured: state.configured,
      idleMs: state.idleMs,
      source: state.source,
      available: true,
      error: null,
    }
  } catch (error) {
    return {
      enabled: null,
      configured: null,
      idleMs: null,
      source: 'unavailable',
      available: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function statusPayload() {
  const channelState = await updateChannelState()
  const versionInfo = await currentVersionInfo(channelState.channel)
  const storedCheck = await readLastCheck()
  // A check performed under another channel or by pre-evidence discovery is
  // stale discovery truth, not an offer. In particular a pre-switch stable
  // check must never become an rc suggestion merely because the operator
  // enabled the rc channel, and a legacy mutable-tag-only check must never
  // survive the updater refresh that closes the release-visibility race.
  const lastCheck = usableLastCheck(storedCheck, channelState.channel)
  const active = await store.active()
  const job = active ?? (await store.latest())
  let updateAvailable = false
  if (
    lastCheck?.latestVersion &&
    versionInfo.valid &&
    versionTrack(lastCheck.latestVersion) === versionTrack(versionInfo.version)
  ) {
    try {
      updateAvailable = compareReleaseVersions(lastCheck.latestVersion, versionInfo.version) > 0
    } catch {
      updateAvailable = false
    }
  }
  const advisoryState = await advisoryFeed.current({
    version: versionInfo.valid ? versionInfo.version : null,
  })
  return {
    enabled: true,
    mode: 'git-checkout-compose',
    edgeUpstreamHoldMs: await edgeUpstreamHoldMsPayload(),
    edgeMode: await edgeModePayload(),
    advisoryFeed: {
      status: advisoryState.status,
      error: advisoryState.error,
      feed: advisoryState.feed,
    },
    advisories: advisoryState.advisories,
    scaleZero: await scaleZeroPayload(),
    updateChannel: channelState,
    registry,
    currentVersion: versionInfo.version,
    currentVersionSource: versionInfo.source,
    currentVersionValid: versionInfo.valid,
    latestVersion: lastCheck?.latestVersion ?? null,
    updateAvailable,
    releaseNotes: lastCheck?.releaseNotes ?? null,
    incompleteVersion: lastCheck?.incompleteVersion ?? null,
    checkedAt: lastCheck?.checkedAt ?? null,
    support: supportFor(versionInfo, channelState),
    job: jobSummary(job),
    updaterSelfRefresh: await selfRefreshStatus(),
  }
}

/** Evaluate whether an operator-triggered rollback is currently admitted
 *  without creating a job. The read-only preview (`GET /v1/rollback`) and the
 *  mutating request share this function, so `ofctl rollback --dry-run` reports
 *  exactly the refusals a real run would hit. `requestedTarget` stays
 *  undefined for the preview, which then asks admission about the recorded
 *  previous release; a POST passes the operator's target (or null when it is
 *  missing) and keeps the arbitrary-downgrade refusal. */
async function evaluateRollbackOpportunity({ requestedTarget } = {}) {
  const channelState = await updateChannelState()
  const versionInfo = await currentVersionInfo(channelState.channel)
  const sourceJob = latestSucceededUpdateJob(await store.list())
  const admission = evaluateRollbackAdmission({
    requestedTarget:
      requestedTarget === undefined ? recordedPreviousVersion(sourceJob) : requestedTarget,
    latestSucceededJob: sourceJob,
    currentVersion: versionInfo.version,
  })
  if (!admission.allowed) {
    return { refused: { status: 409, code: admission.code, message: admission.message } }
  }
  let schema
  try {
    schema = await planeSchemaChangedBetweenReleases({
      git: releaseGit,
      fromVersion: admission.fromVersion,
      toVersion: admission.targetVersion,
    })
  } catch (error) {
    const backup = sourceJob.result?.backupFile
      ? `at ${sourceJob.result.backupFile}`
      : 'in the updater-state volume'
    return {
      refused: {
        status: 409,
        code: 'ROLLBACK_SCHEMA_UNVERIFIED',
        message: `cannot verify whether the plane schema changed between ${admission.targetVersion} and ${admission.fromVersion} (${
          error instanceof Error ? error.message : String(error)
        }); refusing to roll back without schema evidence. The pre-upgrade backup recorded by update job ${sourceJob.id} is ${backup}.`,
      },
    }
  }
  if (schema.changed) {
    return {
      refused: {
        status: 409,
        code: 'ROLLBACK_REQUIRES_BACKUP',
        message: schemaMigrationRefusalMessage({
          fromVersion: admission.fromVersion,
          toVersion: admission.targetVersion,
          sourceJobId: sourceJob.id,
          backupFile: sourceJob.result?.backupFile ?? null,
        }),
      },
    }
  }
  return {
    allowed: true,
    channel: channelState.channel,
    targetVersion: admission.targetVersion,
    fromVersion: admission.fromVersion,
    sourceJobId: admission.sourceJobId,
    backupFile: sourceJob.result?.backupFile ?? null,
    sourceJob,
  }
}

async function checkPayload() {
  const channelState = await updateChannelState()
  const versionInfo = await currentVersionInfo(channelState.channel)
  const result = await queryReleaseUpdate({
    registry,
    currentVersion: versionInfo.valid ? versionInfo.version : null,
    channel: channelState.channel,
    allowUnsignedReleaseAssets: sigstore.allowUnsignedReleaseAssets,
  })
  const releaseNotes = await releaseNotesForUpdate({
    currentVersion: versionInfo.valid ? versionInfo.version : null,
    targetVersion: result.latestVersion,
  })
  const advisoryState = await advisoryFeed.current({
    version: versionInfo.valid ? versionInfo.version : null,
  })
  return writeLastCheck({
    ...result,
    releaseNotes,
    advisories: advisoryState.advisories,
    advisoryFeed: {
      status: advisoryState.status,
      error: advisoryState.error,
      feed: advisoryState.feed,
    },
  })
}

let starting = false

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://updater.local')
    if (url.pathname === '/healthz') {
      ok(res, { ok: true })
      return
    }
    if (!authorized(req)) {
      fail(res, 401, 'UNAUTHORIZED', 'unauthorized')
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1/status') {
      ok(res, await statusPayload())
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/check') {
      try {
        ok(res, await checkPayload())
      } catch (error) {
        logUpdateCheckFailure('update check', error)
        const code = error instanceof UpdateCheckError ? error.code : 'REGISTRY_UNAVAILABLE'
        fail(res, 502, code, UPDATE_CHECK_FAILED_MESSAGE)
      }
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1/extensions') {
      const latestExtensionJob =
        (await store.list()).find(
          (job) => typeof job?.kind === 'string' && job.kind.startsWith('extension.')
        ) ?? null
      ok(res, {
        extensions: await listInstalledExtensions({ configRoot: extensionConfigRoot() }),
        job: jobSummary(latestExtensionJob),
      })
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/extensions/install') {
      const body = await readJsonBody(req, 64 * 1024)
      let input
      try {
        input = normalizeExtensionInstallInput(body)
      } catch (error) {
        if (error instanceof ExtensionInputError) {
          fail(res, 400, 'EXTENSION_INVALID', error.message)
          return
        }
        throw error
      }
      const interrupted = await store.interruptedBlockingJob()
      if (interrupted) {
        fail(
          res,
          409,
          'INTERRUPTED_JOB_UNRESOLVED',
          `update job ${interrupted.id} was interrupted — inspect and repair the deployment, then acknowledge the interruption with POST /v1/jobs/${interrupted.id}/acknowledge-interrupted before installing an extension.`
        )
        return
      }
      if (starting) {
        fail(res, 409, 'JOB_ALREADY_RUNNING', 'an update or extension job is already active')
        return
      }
      starting = true
      try {
        if (await store.active()) {
          fail(res, 409, 'JOB_ALREADY_RUNNING', 'an update or extension job is already active')
          return
        }
        const state = await extensionInstallState({
          configRoot: extensionConfigRoot(),
          id: input.id,
        })
        if (state.installed) {
          fail(
            res,
            409,
            'EXTENSION_ALREADY_INSTALLED',
            `extension ${input.id} is already installed; use extension.upgrade or extension.remove`
          )
          return
        }
        const job = await store.create(`ext-${input.id}`)
        job.kind = 'extension.install'
        job.extension = {
          action: 'install',
          id: input.id,
          image: input.image,
          scopes: input.scopes,
          envKeys: Object.keys(input.env).sort(),
        }
        await store.save(job)
        setImmediate(() => {
          void performExtensionInstall(job, store, {
            repoDir,
            composeFile,
            envFile,
            configRoot: extensionConfigRoot(),
            stateDir,
            input,
          })
        })
        ok(res, { job: serializeJob(job) }, 202)
      } finally {
        starting = false
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/extensions/upgrade') {
      const body = await readJsonBody(req, 64 * 1024)
      let input
      try {
        input = normalizeExtensionUpgradeInput(body)
      } catch (error) {
        if (error instanceof ExtensionInputError) {
          fail(res, 400, 'EXTENSION_INVALID', error.message)
          return
        }
        throw error
      }
      const interrupted = await store.interruptedBlockingJob()
      if (interrupted) {
        fail(
          res,
          409,
          'INTERRUPTED_JOB_UNRESOLVED',
          `update job ${interrupted.id} was interrupted — inspect and repair the deployment, then acknowledge the interruption with POST /v1/jobs/${interrupted.id}/acknowledge-interrupted before upgrading an extension.`
        )
        return
      }
      if (starting) {
        fail(res, 409, 'JOB_ALREADY_RUNNING', 'an update or extension job is already active')
        return
      }
      starting = true
      try {
        if (await store.active()) {
          fail(res, 409, 'JOB_ALREADY_RUNNING', 'an update or extension job is already active')
          return
        }
        const state = await extensionInstallState({
          configRoot: extensionConfigRoot(),
          id: input.id,
        })
        if (!state.installed) {
          fail(res, 404, 'EXTENSION_NOT_FOUND', `extension ${input.id} is not installed`)
          return
        }
        const job = await store.create(`ext-${input.id}`)
        job.kind = 'extension.upgrade'
        job.extension = { action: 'upgrade', id: input.id, image: input.image }
        await store.save(job)
        setImmediate(() => {
          void performExtensionUpgrade(job, store, {
            repoDir,
            composeFile,
            envFile,
            configRoot: extensionConfigRoot(),
            stateDir,
            input,
          })
        })
        ok(res, { job: serializeJob(job) }, 202)
      } finally {
        starting = false
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/extensions/remove') {
      const body = await readJsonBody(req, 64 * 1024)
      let input
      try {
        input = normalizeExtensionRemoveInput(body)
      } catch (error) {
        if (error instanceof ExtensionInputError) {
          fail(res, 400, 'EXTENSION_INVALID', error.message)
          return
        }
        throw error
      }
      const interrupted = await store.interruptedBlockingJob()
      if (interrupted) {
        fail(
          res,
          409,
          'INTERRUPTED_JOB_UNRESOLVED',
          `update job ${interrupted.id} was interrupted — inspect and repair the deployment, then acknowledge the interruption with POST /v1/jobs/${interrupted.id}/acknowledge-interrupted before removing an extension.`
        )
        return
      }
      if (starting) {
        fail(res, 409, 'JOB_ALREADY_RUNNING', 'an update or extension job is already active')
        return
      }
      starting = true
      try {
        if (await store.active()) {
          fail(res, 409, 'JOB_ALREADY_RUNNING', 'an update or extension job is already active')
          return
        }
        const state = await extensionInstallState({
          configRoot: extensionConfigRoot(),
          id: input.id,
        })
        if (!state.installed) {
          fail(res, 404, 'EXTENSION_NOT_FOUND', `extension ${input.id} is not installed`)
          return
        }
        const job = await store.create(`ext-${input.id}`)
        job.kind = 'extension.remove'
        job.extension = { action: 'remove', id: input.id, purge: input.purge }
        await store.save(job)
        setImmediate(() => {
          void performExtensionRemove(job, store, {
            repoDir,
            composeFile,
            envFile,
            configRoot: extensionConfigRoot(),
            stateDir,
            input,
          })
        })
        ok(res, { job: serializeJob(job) }, 202)
      } finally {
        starting = false
      }
      return
    }

    const jobMatch = /^\/v1\/jobs\/([a-z0-9-]+)$/.exec(url.pathname)
    if (req.method === 'GET' && jobMatch) {
      const job = await store.get(jobMatch[1])
      if (!job) {
        fail(res, 404, 'JOB_NOT_FOUND', 'update job not found')
        return
      }
      ok(res, { job: serializeJob(job) })
      return
    }

    const acknowledgeMatch = /^\/v1\/jobs\/([a-z0-9-]+)\/acknowledge-interrupted$/.exec(
      url.pathname
    )
    if (req.method === 'POST' && acknowledgeMatch) {
      const body = await readJsonBody(req)
      const job = await store.get(acknowledgeMatch[1])
      if (!job) {
        fail(res, 404, 'JOB_NOT_FOUND', 'update job not found')
        return
      }
      if (job.status !== 'INTERRUPTED') {
        fail(
          res,
          409,
          'JOB_NOT_INTERRUPTED',
          `update job ${job.id} is ${job.status}, not INTERRUPTED — there is no interruption to acknowledge`
        )
        return
      }
      if (body.confirmJobId !== job.id) {
        fail(
          res,
          400,
          'CONFIRMATION_REQUIRED',
          'confirmJobId must exactly match the id of the interrupted job being acknowledged'
        )
        return
      }
      await store.acknowledgeInterruption(job)
      ok(res, {
        job: serializeJob(await store.get(job.id)),
        notice:
          'interruption acknowledged: by this acknowledgment the operator asserts they have manually inspected the deployment and repaired or verified its state; the updater does not and cannot verify that. The job keeps its INTERRUPTED status as truthful history but no longer blocks new updates.',
      })
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/update-channel') {
      const body = await readJsonBody(req)
      const targetChannel = normalizeUpdateChannel(body.channel)
      if (!targetChannel) {
        fail(res, 400, 'CHANNEL_INVALID', 'channel must be stable or rc')
        return
      }
      if (body.confirmChannel !== targetChannel) {
        fail(res, 400, 'CONFIRMATION_REQUIRED', 'confirmChannel must exactly match channel')
        return
      }
      const interrupted = await store.interruptedBlockingJob()
      if (interrupted) {
        fail(
          res,
          409,
          'UPDATE_INTERRUPTED_UNRESOLVED',
          `update job ${interrupted.id} (target ${interrupted.targetVersion}) was interrupted mid-update; inspect, repair, and acknowledge it before changing update policy`
        )
        return
      }
      if (starting) {
        fail(res, 409, 'JOB_ALREADY_RUNNING', 'an update or edge-mode job is already active')
        return
      }
      // Hold the same start mutex while doing the read-modify-write: the env
      // file is atomic per replacement, but a concurrent update pin write
      // could otherwise be lost between this read and rename.
      starting = true
      try {
        // Re-check under the mutex. Reading the job store before taking
        // `starting` lets a request whose read raced another start resume
        // after that start released the mutex, holding a stale empty snapshot.
        if (await store.active()) {
          fail(res, 409, 'JOB_ALREADY_RUNNING', 'an update or edge-mode job is already active')
          return
        }
        const envText = await readFile(envFile, 'utf8')
        await writeEnvAtomic(
          envFile,
          upsertEnvValue(envText, 'OPENFLARE_UPDATE_CHANNEL', targetChannel)
        )
        ok(res, {
          updateChannel: await updateChannelState(),
          notice: `update channel set to ${targetChannel}; subsequent release checks use it immediately`,
        })
      } finally {
        starting = false
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/edge-mode') {
      const body = await readJsonBody(req)
      // The same unresolved-interruption gate as release updates: a job that
      // died mid-convergence means the deployment may be half-applied, and no
      // further infrastructure mutation may stack on top of that unknown.
      const interrupted = await store.interruptedBlockingJob()
      if (interrupted) {
        fail(
          res,
          409,
          'INTERRUPTED_JOB_UNRESOLVED',
          `update job ${interrupted.id} was interrupted mid-update — inspect and repair the deployment, then acknowledge the interruption with POST /v1/jobs/${interrupted.id}/acknowledge-interrupted before switching edge mode.`
        )
        return
      }
      const targetMode = normalizeEdgeMode(body.mode)
      if (!targetMode) {
        fail(res, 400, 'MODE_INVALID', 'mode must be proxied or dns-only')
        return
      }
      if (body.confirmMode !== targetMode) {
        fail(res, 400, 'CONFIRMATION_REQUIRED', 'confirmMode must exactly match mode')
        return
      }
      if (starting) {
        fail(res, 409, 'JOB_ALREADY_RUNNING', 'an update or edge-mode job is already active')
        return
      }
      starting = true
      try {
        // Re-check under the mutex. Reading the job store before taking
        // `starting` lets a request whose read raced another start resume
        // after that start released the mutex, holding a stale empty snapshot.
        if (await store.active()) {
          fail(res, 409, 'JOB_ALREADY_RUNNING', 'an update or edge-mode job is already active')
          return
        }
        const versionInfo = await currentVersionInfo()
        const job = await store.create(versionInfo.version ?? 'unknown')
        job.kind = 'edge-mode'
        job.edgeModeTarget = targetMode
        await store.save(job)
        setImmediate(() => {
          void performEdgeModeSwitch(job, store, {
            repoDir,
            composeFile,
            envFile,
            configRoot: configRoot ?? '/var/lib/openflare',
            targetMode,
          })
        })
        ok(res, { job: serializeJob(job) }, 202)
      } finally {
        starting = false
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/scale-zero') {
      const body = await readJsonBody(req)
      // The same unresolved-interruption gate as release updates: a job that
      // died mid-convergence means the deployment may be half-applied, and no
      // further infrastructure mutation may stack on top of that unknown.
      const interrupted = await store.interruptedBlockingJob()
      if (interrupted) {
        fail(
          res,
          409,
          'INTERRUPTED_JOB_UNRESOLVED',
          `update job ${interrupted.id} was interrupted mid-update — inspect and repair the deployment, then acknowledge the interruption with POST /v1/jobs/${interrupted.id}/acknowledge-interrupted before switching scale-to-zero.`
        )
        return
      }
      if (typeof body.enabled !== 'boolean') {
        fail(res, 400, 'ENABLED_INVALID', 'enabled must be a boolean')
        return
      }
      const targetEnabled = body.enabled
      if (body.confirmEnabled !== targetEnabled) {
        fail(res, 400, 'CONFIRMATION_REQUIRED', 'confirmEnabled must exactly match enabled')
        return
      }
      if (starting) {
        fail(res, 409, 'JOB_ALREADY_RUNNING', 'an update or configuration job is already active')
        return
      }
      starting = true
      try {
        // Re-check under the mutex. Reading the job store before taking
        // `starting` lets a request whose read raced another start resume
        // after that start released the mutex, holding a stale empty snapshot.
        if (await store.active()) {
          fail(res, 409, 'JOB_ALREADY_RUNNING', 'an update or configuration job is already active')
          return
        }
        const versionInfo = await currentVersionInfo()
        const job = await store.create(versionInfo.version ?? 'unknown')
        job.kind = 'scale-zero'
        job.scaleZeroTarget = targetEnabled
        await store.save(job)
        setImmediate(() => {
          void performScaleZeroSwitch(job, store, {
            repoDir,
            composeFile,
            envFile,
            configRoot: configRoot ?? '/var/lib/openflare',
            targetEnabled,
          })
        })
        ok(res, { job: serializeJob(job) }, 202)
      } finally {
        starting = false
      }
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1/rollback') {
      // Read-only admission preview. It never creates a job; `ofctl rollback`
      // uses it to learn the only admitted target and to print the same
      // refusals a real run would hit, including under --dry-run.
      const interrupted = await store.interruptedBlockingJob()
      if (interrupted) {
        fail(
          res,
          409,
          'INTERRUPTED_JOB_UNRESOLVED',
          `update job ${interrupted.id} (target ${interrupted.targetVersion}) was interrupted mid-update — the deployment may be half-applied. Inspect and repair it, then acknowledge the interruption with POST /v1/jobs/${interrupted.id}/acknowledge-interrupted before rolling back.`
        )
        return
      }
      if (starting) {
        fail(
          res,
          409,
          'JOB_ALREADY_RUNNING',
          'an update, rollback or configuration job is already active'
        )
        return
      }
      const activeJob = await store.active()
      if (activeJob) {
        fail(
          res,
          409,
          'JOB_ALREADY_RUNNING',
          `an update, rollback or configuration job is already active (${activeJob.id})`
        )
        return
      }
      const plan = await evaluateRollbackOpportunity()
      if (plan.refused) {
        fail(res, plan.refused.status, plan.refused.code, plan.refused.message)
        return
      }
      ok(res, {
        targetVersion: plan.targetVersion,
        fromVersion: plan.fromVersion,
        sourceJobId: plan.sourceJobId,
        backupFile: plan.backupFile,
      })
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/rollback') {
      const body = await readJsonBody(req)
      // Rollback is a mutating release operation and shares the same gates as
      // an upgrade: an unresolved interruption means the deployment may be
      // half-applied, and a second mutating job must never stack on that.
      const interrupted = await store.interruptedBlockingJob()
      if (interrupted) {
        fail(
          res,
          409,
          'INTERRUPTED_JOB_UNRESOLVED',
          `update job ${interrupted.id} (target ${interrupted.targetVersion}) was interrupted mid-update — the deployment may be half-applied. Inspect and repair it, then acknowledge the interruption with POST /v1/jobs/${interrupted.id}/acknowledge-interrupted before rolling back.`
        )
        return
      }
      if (starting) {
        fail(
          res,
          409,
          'JOB_ALREADY_RUNNING',
          'an update, rollback or configuration job is already active'
        )
        return
      }
      starting = true
      try {
        // Re-check under the mutex (see /v1/update-channel).
        const activeJob = await store.active()
        if (activeJob) {
          fail(
            res,
            409,
            'JOB_ALREADY_RUNNING',
            `an update, rollback or configuration job is already active (${activeJob.id})`
          )
          return
        }
        const plan = await evaluateRollbackOpportunity({
          requestedTarget: typeof body.targetVersion === 'string' ? body.targetVersion : null,
        })
        if (plan.refused) {
          fail(res, plan.refused.status, plan.refused.code, plan.refused.message)
          return
        }
        if (body.confirmTarget !== plan.targetVersion) {
          fail(res, 400, 'CONFIRMATION_REQUIRED', 'confirmTarget must exactly match targetVersion')
          return
        }

        const job = await store.create(plan.targetVersion)
        job.kind = 'rollback'
        job.fromVersion = plan.fromVersion
        job.sourceUpdateJobId = plan.sourceJobId
        await store.save(job)
        setImmediate(() => {
          void performRollback(job, store, {
            repoDir,
            composeFile,
            envFile,
            updateChannel: plan.channel,
            sourceJob: plan.sourceJob,
            ...(configRoot === null ? {} : { configRoot }),
          })
        })
        ok(res, { job: serializeJob(job) }, 202)
      } finally {
        starting = false
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/update') {
      const body = await readJsonBody(req)
      if (body.keepImages !== undefined && typeof body.keepImages !== 'boolean') {
        fail(res, 400, 'KEEP_IMAGES_INVALID', 'keepImages must be a boolean')
        return
      }
      // Fail closed on an unresolved interruption before any other check: a
      // job interrupted mid-update means the deployment may be half-applied,
      // and no mutating update may start until the operator has inspected the
      // deployment and explicitly acknowledged the interruption. This gate is
      // deliberately ahead of the support/target validation so the block is
      // never masked by a secondary error.
      const interrupted = await store.interruptedBlockingJob()
      if (interrupted) {
        fail(
          res,
          409,
          'INTERRUPTED_JOB_UNRESOLVED',
          `update job ${interrupted.id} (target ${interrupted.targetVersion}) was interrupted mid-update — the updater restarted while it was active — so the deployment may be in a half-applied state. Inspect and repair the deployment manually, then acknowledge the interruption with POST /v1/jobs/${interrupted.id}/acknowledge-interrupted before starting another update. Acknowledgment is the operator's assertion that manual inspection/repair happened; it is not verified.`
        )
        return
      }
      const channelState = await updateChannelState()
      const versionInfo = await currentVersionInfo(channelState.channel)
      const support = supportFor(versionInfo, channelState)
      if (!support.supported) {
        fail(res, 409, 'UPDATE_UNSUPPORTED', support.reason)
        return
      }
      if (starting) {
        fail(res, 409, 'UPDATE_ALREADY_RUNNING', 'an update job is already active')
        return
      }
      // Acquire the start mutex synchronously and hold it until the job row
      // exists. Otherwise two concurrent
      // requests both pass the check, both await the registry, and both
      // mutate the same checkout/env/containers.
      starting = true
      try {
        // Re-check under the mutex. Reading the job store before taking
        // `starting` lets a request whose read raced another start resume
        // after that start released the mutex, holding a stale empty snapshot.
        if (await store.active()) {
          fail(res, 409, 'UPDATE_ALREADY_RUNNING', 'an update job is already active')
          return
        }
        let target = typeof body.targetVersion === 'string' ? body.targetVersion : null
        const previousCheck = usableLastCheck(await readLastCheck(), channelState.channel)
        if (!target) {
          target = previousCheck?.latestVersion ?? null
        }
        if (!target || !isVersionInChannel(target, channelState.channel)) {
          fail(
            res,
            400,
            'TARGET_INVALID',
            channelState.channel === 'rc'
              ? 'targetVersion must be a stable vX.Y.Z or rc vX.Y.Z-rc.N release tag'
              : 'targetVersion must be a stable vX.Y.Z release tag'
          )
          return
        }
        if (body.confirmTarget !== target) {
          fail(res, 400, 'CONFIRMATION_REQUIRED', 'confirmTarget must exactly match targetVersion')
          return
        }

        // Do not trust a stale UI check for a mutating operation. Re-query the
        // registry and release evidence now: a normal upgrade may only start
        // the newest complete digest-backed release-train tag, and even the
        // recovery resume (same-target retry of an interrupted convergence)
        // still requires the target to be present on every published OpenFlare
        // image.
        let queried
        try {
          queried = await queryReleaseUpdate({
            registry,
            currentVersion: versionInfo.version,
            channel: channelState.channel,
            allowUnsignedReleaseAssets: sigstore.allowUnsignedReleaseAssets,
          })
        } catch (error) {
          logUpdateCheckFailure('pre-update release check', error)
          const code = error instanceof UpdateCheckError ? error.code : 'REGISTRY_UNAVAILABLE'
          fail(res, 502, code, UPDATE_CHECK_FAILED_MESSAGE)
          return
        }
        // last-check.json is an offer cache, not update state. A failed local
        // write must not refuse an update that the registry query just allowed,
        // and must not be reported as a registry outage.
        try {
          await writeLastCheck({
            ...queried,
            releaseNotes:
              previousCheck?.latestVersion === queried.latestVersion &&
              previousCheck?.currentVersion === queried.currentVersion
                ? (previousCheck.releaseNotes ?? null)
                : null,
          })
        } catch (error) {
          console.error(
            '[openflare-updater] failed to persist last check (non-fatal):',
            error instanceof Error ? error.message : error
          )
        }
        const admission = evaluateTargetAdmission({
          target,
          currentVersion: versionInfo.version,
          latestJob: await store.latest(),
          latestVersion: queried.latestVersion,
          tagsByImage: queried.tagsByImage,
        })
        if (!admission.allowed) {
          fail(res, 409, admission.code, admission.message)
          return
        }

        const job = await store.create(target, { keepImages: body.keepImages === true })
        setImmediate(() => {
          void performUpdate(job, store, {
            repoDir,
            composeFile,
            envFile,
            updateChannel: channelState.channel,
            sigstore,
            ...(configRoot === null ? {} : { configRoot }),
          })
        })
        ok(res, { job: serializeJob(job) }, 202)
      } finally {
        starting = false
      }
      return
    }

    fail(res, 404, 'NOT_FOUND', 'not found')
  } catch (error) {
    console.error('[openflare-updater]', error)
    if (!res.headersSent) {
      fail(res, 500, 'INTERNAL', 'internal error')
    } else {
      res.end()
    }
  }
})

server.listen(port, () => {
  const bound = server.address()?.port ?? port
  console.log(`openflare-updater listening on :${bound} (registry ${registry})`)
})

// Daily sweep of old release images, using the same selection as the
// post-upgrade prune, so the root disk does not wait for the next upgrade.
startReleaseImageSweep({
  store,
  readEnvText: () => readFile(envFile, 'utf8'),
  currentVersion: () => currentVersionInfo(),
  execTextImpl: execText,
  // A fresh redactor per message so rotated env secrets are still covered.
  redact: (message) => createEnvSecretRedactor(envFile)(message),
})
