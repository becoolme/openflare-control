// Extension lifecycle jobs: install, upgrade and remove an extension as a
// generated Compose service. Each mutation is executed as an updater job
// under the same interruption/active-job gates as core updates and edge-mode
// changes, and failed installs/upgrades compensate what they created.

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  composeArgs,
  composeOverlaysForEnv,
  composeProfilesForEnv,
  ensureDaemonPathAlias,
  inspectDaemonMounts,
  parseComposePs,
  resolveDaemonRepoPath,
} from './dockerCompose.mjs'
import { createEnvSecretRedactor } from './redaction.mjs'
import { execText } from './proc.mjs'
import { sleep } from './timers.mjs'
import {
  EXTENSIONS_NETWORK,
  normalizeExtensionInstallInput,
  normalizeExtensionRemoveInput,
  normalizeExtensionUpgradeInput,
  normalizeRegistryAuthForImage,
  renderExtensionOverride,
  serviceNameForExtension,
  validateExtensionId,
} from './extensionOverride.mjs'
import { RegistryAuthStore } from './extensionRegistryAuth.mjs'
import {
  createPlaneExtensionAdmin,
  createPlaneRequest,
  ExtensionPlaneError,
  planeLastSeen,
  waitForExtensionRegistration,
} from './extensionPlane.mjs'

const DOCKER_QUERY_TIMEOUT_MS = 30_000
const CONTAINER_REMOVE_TIMEOUT_MS = 60_000
const PULL_TIMEOUT_MS = 600_000
const COMPOSE_TIMEOUT_MS = 300_000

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

async function writeAtomic(file, text, mode = 0o640) {
  await mkdir(dirname(file), { recursive: true, mode: 0o770 })
  const tmp = `${file}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`
  let handle
  try {
    handle = await open(tmp, 'wx', 0o600)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await chmod(tmp, mode)
    await rename(tmp, file)
    await fsyncDirectory(dirname(file))
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function pathExists(path) {
  try {
    await readFile(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'EISDIR') return false
    throw error
  }
}

function extensionPaths(configRoot, id) {
  const extensionId = validateExtensionId(id)
  const dir = join(configRoot, 'extensions', extensionId)
  return {
    dir,
    stateFile: join(dir, 'state.json'),
    overrideFile: join(dir, 'extension.yml'),
    // The credential sits in its own 0700 directory so only root on the host
    // can reach it, while the file itself is world-readable: Compose file
    // secrets are bind mounts that keep host permissions, and an extension
    // image may run as any non-root user.
    secretDir: join(dir, 'secret'),
    credentialFile: join(dir, 'secret', 'credential'),
  }
}

function metadataFor({
  id,
  image,
  version,
  scopes,
  env,
  credentialId,
  installedAt,
  updatedAt,
  cleanupPending,
}) {
  return {
    schemaVersion: 1,
    id,
    image,
    version: typeof version === 'string' && version.length > 0 ? version : null,
    scopes,
    env,
    credentialId,
    installedAt,
    updatedAt,
    ...(cleanupPending ? { cleanupPending } : {}),
  }
}

async function readMetadata(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('extension state metadata is unreadable')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('extension state metadata is malformed')
  }
  return parsed
}

/** Installed extension summaries for `GET /v1/extensions` / `ofctl ext list`.
 *  Secrets, the credential id and operator environment are deliberately not
 *  returned. */
export async function listInstalledExtensions({ configRoot }) {
  const root = join(configRoot, 'extensions')
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const extensions = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    let id
    try {
      id = validateExtensionId(entry.name)
    } catch {
      continue
    }
    const paths = extensionPaths(configRoot, id)
    let metadata
    try {
      metadata = await readMetadata(paths.stateFile)
    } catch {
      continue
    }
    if (!metadata || metadata.id !== id) continue
    extensions.push({
      id,
      image: metadata.image ?? null,
      version: typeof metadata.version === 'string' ? metadata.version : null,
      scopes: Array.isArray(metadata.scopes) ? metadata.scopes : [],
      service: serviceNameForExtension(id),
      installedAt: metadata.installedAt ?? null,
      updatedAt: metadata.updatedAt ?? null,
      cleanupPending: metadata.cleanupPending ?? null,
    })
  }
  extensions.sort((a, b) => a.id.localeCompare(b.id))
  return extensions
}

export async function extensionInstallState({ configRoot, id }) {
  const paths = extensionPaths(configRoot, id)
  const [state, override] = await Promise.all([
    pathExists(paths.stateFile),
    pathExists(paths.overrideFile),
  ])
  return { installed: state || override, state, override }
}

function createRedactor(envFile, extraSecrets = []) {
  const envRedact = createEnvSecretRedactor(envFile)
  const needles = [...new Set(extraSecrets.filter((s) => typeof s === 'string' && s.length > 0))]
  return (message) => {
    let out = envRedact(String(message))
    for (const needle of needles) out = out.split(needle).join('[redacted]')
    return out
  }
}

function lookedLikeMissingContainer(error) {
  const text = error instanceof Error ? error.message : String(error)
  return /no such (container|object)|No stopped containers|service .* not found/i.test(text)
}

async function prepareComposeContext({
  repoDir,
  composeFile,
  envFile,
  configRoot,
  hostname,
  execTextImpl,
}) {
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
  const envText = await readFile(envFile, 'utf8')
  const overlays = composeOverlaysForEnv(envText)
  const profiles = composeProfilesForEnv(envText)
  const composeEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ...(typeof process.env.COMPOSE_PROJECT_NAME === 'string'
      ? { COMPOSE_PROJECT_NAME: process.env.COMPOSE_PROJECT_NAME }
      : {}),
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('DOCKER_') && typeof value === 'string') composeEnv[key] = value
  }
  composeEnv.OPENFLARE_ENV_FILE = envFile
  composeEnv.OPENFLARE_CONFIG_ROOT = configRoot
  composeEnv.COMPOSE_PROFILES = profiles.join(',')
  const base = ['compose', ...composeArgs(hostRepoDir, composeFile, envFile, overlays)]
  const run = (overrideFile, args, { timeoutMs = COMPOSE_TIMEOUT_MS } = {}) =>
    execTextImpl('docker', [...base, '-f', overrideFile, ...args], {
      cwd: hostRepoDir,
      env: composeEnv,
      timeoutMs,
    })
  return { composeEnv, hostRepoDir, run, overlays }
}

async function pullExtensionImage({
  image,
  registryAuth,
  composeEnv,
  execTextImpl,
  timeoutMs = PULL_TIMEOUT_MS,
}) {
  let tempConfigDir = null
  let env = composeEnv
  try {
    if (registryAuth) {
      tempConfigDir = await mkdtemp(join(tmpdir(), 'openflare-extension-pull-'))
      await chmod(tempConfigDir, 0o700)
      const authKey = registryAuth.server
      const config = {
        auths: {
          [authKey]: {
            auth: Buffer.from(`${registryAuth.username}:${registryAuth.password}`, 'utf8').toString(
              'base64'
            ),
          },
        },
      }
      const configFile = join(tempConfigDir, 'config.json')
      const handle = await open(configFile, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify(config), 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await chmod(configFile, 0o600)
      env = { ...composeEnv, DOCKER_CONFIG: tempConfigDir }
    }
    await execTextImpl('docker', ['pull', image], { env, timeoutMs })
  } finally {
    if (tempConfigDir) await rm(tempConfigDir, { recursive: true, force: true }).catch(() => {})
  }
}

function createComposeContext(options, execTextImpl) {
  return prepareComposeContext({ ...options, execTextImpl }).then((ctx) => {
    // A raw compose runner (without an extension override) is needed for the
    // plane bridge's `compose ps -q plane`.
    const base = [
      'compose',
      ...composeArgs(ctx.hostRepoDir, options.composeFile, options.envFile, ctx.overlays),
    ]
    ctx.runRaw = (args, runOptions = {}) =>
      execTextImpl('docker', [...base, ...args], {
        cwd: ctx.hostRepoDir,
        env: ctx.composeEnv,
        timeoutMs: runOptions.timeoutMs ?? DOCKER_QUERY_TIMEOUT_MS,
      })
    return ctx
  })
}

function defaultAdminFactory({ options, composeCtx, execTextImpl }) {
  if (options.planeAdmin) return options.planeAdmin
  if (options.planeRequest) {
    return createPlaneExtensionAdmin({ request: options.planeRequest })
  }
  if (!composeCtx?.runRaw) {
    throw new ExtensionPlaneError('cannot reach the plane: compose context is unavailable')
  }
  const request = createPlaneRequest({
    compose: composeCtx.runRaw,
    execTextImpl,
    timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
  })
  return createPlaneExtensionAdmin({ request })
}

async function stopAndRemoveProjectService({ composeCtx, service, execTextImpl, log }) {
  // Enumerate through this compose project (including orphans) instead of
  // removing a container by name: an unrelated container outside the project
  // must never be force-removed even if it happens to share a name.
  const ps = await composeCtx.runRaw(['ps', '--all', '--orphans=true', '--format', 'json'], {
    timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
  })
  const rows = parseComposePs(String(ps.stdout ?? '')).filter((row) => row.Service === service)
  const handles = [...new Set(rows.map((row) => row.ID ?? row.Name).filter(Boolean))]
  if (!handles.length) {
    await log(`cleanup: no container for ${service} was present`)
    return false
  }
  try {
    await execTextImpl('docker', ['stop', ...handles], {
      env: composeCtx.composeEnv,
      timeoutMs: CONTAINER_REMOVE_TIMEOUT_MS,
    })
  } catch (error) {
    if (!lookedLikeMissingContainer(error)) throw error
  }
  await execTextImpl('docker', ['rm', ...handles], {
    env: composeCtx.composeEnv,
    timeoutMs: CONTAINER_REMOVE_TIMEOUT_MS,
  })
  await log(`cleanup: removed container(s) for ${service}`)
  return true
}

async function stopAndRemoveService({ composeCtx, overrideFile, service, execTextImpl, log }) {
  if (composeCtx && overrideFile && (await pathExists(overrideFile))) {
    try {
      await composeCtx.run(overrideFile, ['rm', '-f', '-s', service], {
        timeoutMs: CONTAINER_REMOVE_TIMEOUT_MS,
      })
      await log(`cleanup: removed service ${service}`)
      return
    } catch (error) {
      if (!lookedLikeMissingContainer(error)) {
        await log(
          `cleanup: compose rm for ${service} failed, enumerating project containers: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      }
    }
  }
  if (!composeCtx?.runRaw) {
    throw new Error(`cannot remove ${service}: compose context is unavailable`)
  }
  await stopAndRemoveProjectService({ composeCtx, service, execTextImpl, log })
}

async function failJob(store, job, step, message) {
  await store.appendLog(job, `error: ${message}`).catch(() => {})
  await store.transition(job, 'FAILED', step, { error: message }).catch((error) => {
    console.error(
      '[openflare-updater] extension job failure recording failed (non-fatal):',
      error instanceof Error ? error.message : error
    )
  })
}

export async function performExtensionInstall(job, store, options) {
  const input = normalizeExtensionInstallInput(options.input)
  const {
    repoDir,
    composeFile = 'docker-compose.all-in-one.yml',
    envFile,
    configRoot,
    stateDir,
    hostname = process.env.HOSTNAME,
    execTextImpl = execText,
    sleepImpl = sleep,
    pollIntervalMs,
    registrationTimeoutMs,
    pullTimeoutMs = PULL_TIMEOUT_MS,
    now = () => new Date(),
  } = options
  const paths = extensionPaths(configRoot, input.id)
  const service = serviceNameForExtension(input.id)
  const registryAuth = normalizeRegistryAuthForImage(input.registryAuth, input.image)
  const authStore = options.registryAuthStore ?? new RegistryAuthStore(stateDir)
  const redact = createRedactor(envFile, [registryAuth?.password])
  const log = async (line) => store.appendLog(job, redact(line))
  let step = 'preflight'
  let composeCtx = null
  let credential = null
  let credentialRequested = false
  let credentialFileWritten = false
  let overrideWritten = false
  let stateWritten = false
  let authWritten = false
  let metadata = null
  let planeAdmin = null
  let credentialSecret = null
  const redactWithCredential = (line) =>
    redact(credentialSecret ? String(line).split(credentialSecret).join('[redacted]') : line)
  const safeLog = async (line) => store.appendLog(job, redactWithCredential(line))

  try {
    await store.transition(job, 'RUNNING', step)
    const current = await extensionInstallState({ configRoot, id: input.id })
    if (current.installed) {
      throw new Error(
        `extension ${input.id} is already installed; use extension.upgrade or extension.remove`
      )
    }
    await log(`preflight: installing extension ${input.id} from ${input.image}`)
    composeCtx = await createComposeContext(
      { repoDir, composeFile, envFile, configRoot, hostname },
      execTextImpl
    )
    planeAdmin = options.planeAdmin ?? defaultAdminFactory({ options, composeCtx, execTextImpl })

    if (registryAuth) {
      step = 'registry-auth'
      await store.transition(job, 'RUNNING', step)
      await authStore.set(input.id, registryAuth)
      authWritten = true
      await safeLog('registry-auth: stored encrypted registry credentials for this extension')
    }

    step = 'pull'
    await store.transition(job, 'RUNNING', step)
    await safeLog(`pull: pulling digest-pinned image ${input.image}`)
    await pullExtensionImage({
      image: input.image,
      registryAuth,
      composeEnv: composeCtx.composeEnv,
      execTextImpl,
      timeoutMs: pullTimeoutMs,
    })
    await safeLog('pull: image is local')

    step = 'credential'
    await store.transition(job, 'RUNNING', step)
    credentialRequested = true
    credential = await planeAdmin.createCredential({ id: input.id, scopes: input.scopes })
    if (typeof credential?.token !== 'string' || credential.token.length === 0) {
      throw new ExtensionPlaneError('plane returned no extension credential token')
    }
    credentialSecret = credential.token
    await mkdir(paths.secretDir, { recursive: true, mode: 0o700 })
    await chmod(paths.secretDir, 0o700)
    await writeAtomic(paths.credentialFile, credential.token, 0o444)
    credentialFileWritten = true
    await safeLog(`credential: created scoped credential (${input.scopes.length} scope(s))`)
    const nowIso = now().toISOString()
    metadata = metadataFor({
      id: input.id,
      image: input.image,
      scopes: input.scopes,
      env: input.env,
      credentialId: credential.credentialId ?? null,
      installedAt: nowIso,
      updatedAt: nowIso,
    })
    await writeAtomic(paths.stateFile, `${JSON.stringify(metadata, null, 2)}\n`, 0o640)
    stateWritten = true

    step = 'override'
    await store.transition(job, 'RUNNING', step)
    const overrideText = renderExtensionOverride({
      id: input.id,
      image: input.image,
      env: input.env,
      credentialFile: paths.credentialFile,
    })
    await writeAtomic(paths.overrideFile, overrideText, 0o640)
    overrideWritten = true
    await safeLog(`override: wrote generated Compose override for ${service}`)

    step = 'start'
    await store.transition(job, 'RUNNING', step)
    await composeCtx.run(paths.overrideFile, ['up', '-d', '--no-deps', '--wait', service], {
      timeoutMs: COMPOSE_TIMEOUT_MS,
    })
    await safeLog(`start: ${service} is running`)

    step = 'register'
    await store.transition(job, 'RUNNING', step)
    const registered = await waitForExtensionRegistration({
      planeAdmin,
      id: input.id,
      timeoutMs: registrationTimeoutMs,
      ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
      sleepImpl,
      now: () => now().getTime(),
    })
    if (metadata) {
      metadata = {
        ...metadata,
        version:
          typeof registered?.version === 'string' && registered.version.length > 0
            ? registered.version
            : null,
        updatedAt: now().toISOString(),
      }
      await writeAtomic(paths.stateFile, `${JSON.stringify(metadata, null, 2)}\n`, 0o640)
    }
    await safeLog(`register: ${input.id} registered healthy`)

    await store.transition(job, 'SUCCEEDED', 'done', {
      result: {
        id: input.id,
        image: input.image,
        version: metadata?.version ?? null,
        scopes: input.scopes,
        service,
      },
    })
    await safeLog(`done: extension ${input.id} installed`).catch(() => {})
  } catch (error) {
    const message = redactWithCredential(error instanceof Error ? error.message : String(error))
    const notes = []
    try {
      if (composeCtx && overrideWritten) {
        await stopAndRemoveService({
          composeCtx,
          overrideFile: paths.overrideFile,
          service,
          execTextImpl,
          log: async (line) => store.appendLog(job, redactWithCredential(line)).catch(() => {}),
        })
      }
    } catch (cleanupError) {
      notes.push(
        `service cleanup failed: ${redactWithCredential(
          cleanupError instanceof Error ? cleanupError.message : cleanupError
        )}`
      )
    }
    if (overrideWritten) await rm(paths.overrideFile, { force: true }).catch(() => {})
    let credentialRevoked = !credential && !credentialRequested
    if (credential || credentialRequested) {
      try {
        const revoker = planeAdmin ?? defaultAdminFactory({ options, composeCtx, execTextImpl })
        if (credential) {
          await revoker.revokeCredential({
            credentialId: credential.credentialId,
            id: input.id,
          })
        }
        // A create call that failed on our side (timeout, bad response) may
        // still have committed on the plane: revoke anything this updater
        // minted for the id.
        await revoker.revokeUpdaterCredentials({ id: input.id })
        credentialRevoked = true
        await store.appendLog(job, 'rollback: revoked extension credential').catch(() => {})
      } catch (revokeError) {
        notes.push(
          `credential revoke failed: ${redactWithCredential(
            revokeError instanceof Error ? revokeError.message : revokeError
          )}`
        )
      }
    }
    if (credentialFileWritten)
      await rm(paths.secretDir, { recursive: true, force: true }).catch(() => {})
    if (credentialRevoked) {
      if (stateWritten && metadata) await rm(paths.stateFile, { force: true }).catch(() => {})
    } else {
      const cleanupMetadata =
        metadata ??
        metadataFor({
          id: input.id,
          image: input.image,
          scopes: input.scopes,
          env: input.env,
          credentialId: credential?.credentialId ?? null,
          installedAt: now().toISOString(),
          updatedAt: now().toISOString(),
        })
      await writeAtomic(
        paths.stateFile,
        `${JSON.stringify({ ...cleanupMetadata, cleanupPending: 'credential_revoke' }, null, 2)}\n`,
        0o640
      ).catch(() => {})
    }
    if (authWritten) await authStore.delete(input.id).catch(() => {})
    const suffix = notes.length ? ` (rollback incomplete: ${notes.join('; ')})` : ''
    await failJob(store, job, step, `${message}${suffix}`)
  }
}

export async function performExtensionUpgrade(job, store, options) {
  const input = normalizeExtensionUpgradeInput(options.input)
  const {
    repoDir,
    composeFile = 'docker-compose.all-in-one.yml',
    envFile,
    configRoot,
    stateDir,
    hostname = process.env.HOSTNAME,
    execTextImpl = execText,
    sleepImpl = sleep,
    pollIntervalMs,
    registrationTimeoutMs,
    pullTimeoutMs = PULL_TIMEOUT_MS,
    now = () => new Date(),
  } = options
  const paths = extensionPaths(configRoot, input.id)
  const service = serviceNameForExtension(input.id)
  const authStore = options.registryAuthStore ?? new RegistryAuthStore(stateDir)
  const baseRedact = createRedactor(envFile, [input.registryAuth?.password])
  // Registry passwords loaded from the encrypted store are only known after
  // preflight, so they are added here once read.
  const registrySecrets = []
  const redact = (line) => {
    let out = baseRedact(line)
    for (const secret of registrySecrets) out = out.split(secret).join('[redacted]')
    return out
  }
  let step = 'preflight'
  let composeCtx = null
  let previousOverride = null
  let previousMetadata
  let previousAuth = null
  let authChanged = false
  let overrideChanged = false
  let credentialToken = null

  try {
    await store.transition(job, 'RUNNING', step)
    previousMetadata = await readMetadata(paths.stateFile)
    if (!previousMetadata) {
      throw new Error(`extension ${input.id} is not installed`)
    }
    if (previousMetadata.id !== input.id) {
      throw new Error('extension state metadata does not match the requested id')
    }
    if (previousMetadata.cleanupPending) {
      throw new Error(
        `extension ${input.id} has pending cleanup (${previousMetadata.cleanupPending}); remove it before upgrading`
      )
    }
    if (previousMetadata.image === input.image) {
      throw new Error(`extension ${input.id} is already using ${input.image}`)
    }
    previousOverride = await readFile(paths.overrideFile, 'utf8')
    try {
      credentialToken = (await readFile(paths.credentialFile, 'utf8')).trim() || null
    } catch {
      credentialToken = null
    }
    const redactWithCredential = (line) =>
      redact(credentialToken ? String(line).split(credentialToken).join('[redacted]') : line)
    const safeLog = async (line) => store.appendLog(job, redactWithCredential(line))

    let registryAuth = null
    if (input.registryAuth) {
      registryAuth = normalizeRegistryAuthForImage(input.registryAuth, input.image)
      previousAuth = await authStore.get(input.id).catch(() => null)
      if (previousAuth?.password) registrySecrets.push(previousAuth.password)
      step = 'registry-auth'
      await store.transition(job, 'RUNNING', step)
      await authStore.set(input.id, registryAuth)
      authChanged = true
      await safeLog('registry-auth: updated encrypted registry credentials')
    } else {
      registryAuth = await authStore.get(input.id)
      if (registryAuth) {
        if (registryAuth.password) registrySecrets.push(registryAuth.password)
        registryAuth = normalizeRegistryAuthForImage(registryAuth, input.image)
      }
    }
    await safeLog(`pull: upgrading ${input.id} from ${previousMetadata.image} to ${input.image}`)
    composeCtx = await createComposeContext(
      { repoDir, composeFile, envFile, configRoot, hostname },
      execTextImpl
    )
    const planeAdmin =
      options.planeAdmin ?? defaultAdminFactory({ options, composeCtx, execTextImpl })

    step = 'pull'
    await store.transition(job, 'RUNNING', step)
    await pullExtensionImage({
      image: input.image,
      registryAuth,
      composeEnv: composeCtx.composeEnv,
      execTextImpl,
      timeoutMs: pullTimeoutMs,
    })
    await safeLog('pull: new image is local')

    step = 'override'
    await store.transition(job, 'RUNNING', step)
    const overrideText = renderExtensionOverride({
      id: input.id,
      image: input.image,
      env: previousMetadata.env ?? {},
      credentialFile: paths.credentialFile,
    })
    await writeAtomic(paths.overrideFile, overrideText, 0o640)
    overrideChanged = true
    await safeLog(`override: updated generated Compose override for ${service}`)

    step = 'start'
    await store.transition(job, 'RUNNING', step)
    // Stop the old container first, then read the plane's lastSeenAt for the
    // id: only a healthy heartbeat recorded after this point can satisfy the
    // registration wait, so neither the old container nor a re-registration
    // that keeps its stale status can advance it. Both timestamps come from
    // the plane's clock.
    await composeCtx.run(paths.overrideFile, ['stop', service], {
      timeoutMs: COMPOSE_TIMEOUT_MS,
    })
    const since = await planeLastSeen(planeAdmin, input.id)
    await composeCtx.run(paths.overrideFile, ['up', '-d', '--no-deps', '--wait', service], {
      timeoutMs: COMPOSE_TIMEOUT_MS,
    })
    await safeLog(`start: ${service} recreated with the new digest`)

    step = 'register'
    await store.transition(job, 'RUNNING', step)
    const registered = await waitForExtensionRegistration({
      planeAdmin,
      id: input.id,
      since,
      timeoutMs: registrationTimeoutMs,
      ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
      sleepImpl,
      now: () => now().getTime(),
    })
    await safeLog(`register: ${input.id} registered healthy`)

    const updatedAt = now().toISOString()
    const metadata = metadataFor({
      id: input.id,
      image: input.image,
      version:
        typeof registered?.version === 'string' && registered.version.length > 0
          ? registered.version
          : null,
      scopes: previousMetadata.scopes ?? [],
      env: previousMetadata.env ?? {},
      credentialId: previousMetadata.credentialId ?? null,
      installedAt: previousMetadata.installedAt ?? updatedAt,
      updatedAt,
    })
    await writeAtomic(paths.stateFile, `${JSON.stringify(metadata, null, 2)}\n`, 0o640)
    await store.transition(job, 'SUCCEEDED', 'done', {
      result: {
        id: input.id,
        image: input.image,
        version: metadata.version,
        previousImage: previousMetadata.image,
        service,
      },
    })
    await safeLog(`done: extension ${input.id} upgraded`).catch(() => {})
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error))
    const notes = []
    if (overrideChanged && previousOverride) {
      try {
        await writeAtomic(paths.overrideFile, previousOverride, 0o640)
        if (composeCtx) {
          await composeCtx.run(paths.overrideFile, ['up', '-d', '--no-deps', '--wait', service], {
            timeoutMs: COMPOSE_TIMEOUT_MS,
          })
        }
        await store
          .appendLog(job, 'rollback: restored the previous extension override')
          .catch(() => {})
      } catch (restoreError) {
        notes.push(
          `previous service restore failed: ${redact(
            restoreError instanceof Error ? restoreError.message : restoreError
          )}`
        )
      }
    }
    if (authChanged) {
      try {
        if (previousAuth) await authStore.set(input.id, previousAuth)
        else await authStore.delete(input.id)
      } catch (authError) {
        notes.push(
          `registry auth restore failed: ${redact(
            authError instanceof Error ? authError.message : authError
          )}`
        )
      }
    }
    const suffix = notes.length ? ` (rollback incomplete: ${notes.join('; ')})` : ''
    await failJob(store, job, step, `${message}${suffix}`)
  }
}

export async function performExtensionRemove(job, store, options) {
  const input = normalizeExtensionRemoveInput(options.input)
  const {
    repoDir,
    composeFile = 'docker-compose.all-in-one.yml',
    envFile,
    configRoot,
    stateDir,
    hostname = process.env.HOSTNAME,
    execTextImpl = execText,
  } = options
  const paths = extensionPaths(configRoot, input.id)
  const service = serviceNameForExtension(input.id)
  const authStore = options.registryAuthStore ?? new RegistryAuthStore(stateDir)
  const redact = createRedactor(envFile, [])
  const log = async (line) => store.appendLog(job, redact(line))
  let step = 'preflight'
  let metadata

  try {
    await store.transition(job, 'RUNNING', step)
    metadata = await readMetadata(paths.stateFile)
    const overrideExists = await pathExists(paths.overrideFile)
    if (!metadata && !overrideExists) {
      throw new Error(`extension ${input.id} is not installed`)
    }

    step = 'stop'
    await store.transition(job, 'RUNNING', step)
    let composeCtx = null
    try {
      composeCtx = await createComposeContext(
        { repoDir, composeFile, envFile, configRoot, hostname },
        execTextImpl
      )
    } catch {
      composeCtx = null
    }
    await stopAndRemoveService({
      composeCtx,
      overrideFile: overrideExists ? paths.overrideFile : null,
      service,
      execTextImpl,
      log,
    })
    await rm(paths.overrideFile, { force: true })
    await log(`stop: removed ${service} and its Compose override`)

    step = 'deregister'
    await store.transition(job, 'RUNNING', step)
    const planeAdmin = defaultAdminFactory({ options, composeCtx, execTextImpl })
    const deregistered = await planeAdmin.deregister({ id: input.id })
    await log(
      `deregister: removed ${input.id} from the plane registry and revoked ${Number(
        deregistered?.credentialsRevoked ?? 0
      )} credential(s)`
    )

    await rm(paths.secretDir, { recursive: true, force: true })
    await rm(join(paths.dir, 'credential'), { force: true })
    await rm(paths.stateFile, { force: true })
    await authStore.delete(input.id).catch(() => {})
    if (input.purge) {
      await rm(paths.dir, { recursive: true, force: true })
      await log(`purge: removed extension files under extensions/${input.id}`)
    } else {
      await mkdir(paths.dir, { recursive: true, mode: 0o770 }).catch(() => {})
      await log(
        `purge: kept extension config directory extensions/${input.id} (use --purge to remove)`
      )
    }

    await store.transition(job, 'SUCCEEDED', 'done', {
      result: {
        id: input.id,
        service,
        purged: input.purge,
      },
    })
    await log(`done: extension ${input.id} removed`).catch(() => {})
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error))
    await failJob(store, job, step, message)
  }
}

// Exported for unit tests and for callers that inspect the fixed network
// name the generated override joins.
export { EXTENSIONS_NETWORK }
