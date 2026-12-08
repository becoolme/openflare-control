// Scale-to-zero switching for the all-in-one cell. The console never edits
// of-host.toml directly: operator intent is persisted in the authoritative
// env file, cell-init re-renders the host config, and the of-host chain is
// recreated so the static runtime configuration is re-read.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  composeArgs,
  composeOverlaysForEnv,
  composeProfilesForOverlays,
  ensureDaemonPathAlias,
  resolveDaemonRepoPath,
} from './dockerCompose.mjs'
import { readEnvValue, upsertEnvValue, writeEnvAtomic } from './envFile.mjs'
import { execText } from './proc.mjs'
import { createEnvSecretRedactor } from './redaction.mjs'

export class ScaleZeroError extends Error {
  constructor(step, message) {
    super(message)
    this.name = 'ScaleZeroError'
    this.step = step
  }
}

const COMPOSE_TIMEOUT_MS = 10 * 60 * 1000
const RECONCILE_TIMEOUT_MS = 5 * 60 * 1000
const MIN_IDLE_MS = 1000
const MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_IDLE_MS = 600000

function fail(step, message) {
  throw new ScaleZeroError(step, message)
}

/** The scale-to-zero slice of the deployment env file. Absence means the
 *  shipped default: enabled with a ten-minute idle timeout. Invalid explicit
 *  values fail closed because they would make cell-init fail on recreate. */
export function scaleZeroState(envText) {
  const configured = readEnvValue(envText, 'OPENFLARE_SCALE_TO_ZERO')
  if (configured !== null && configured !== '0' && configured !== '1') {
    throw new Error(`OPENFLARE_SCALE_TO_ZERO must be 1 or 0 in the env file (got ${configured})`)
  }
  const idleConfigured = readEnvValue(envText, 'OPENFLARE_SCALE_TO_ZERO_IDLE_MS')
  let idleMs = DEFAULT_IDLE_MS
  if (idleConfigured !== null) {
    if (!/^[0-9]+$/.test(idleConfigured)) {
      throw new Error('OPENFLARE_SCALE_TO_ZERO_IDLE_MS must be an integer number of milliseconds')
    }
    idleMs = Number(idleConfigured)
    if (idleMs < MIN_IDLE_MS || idleMs > MAX_IDLE_MS) {
      throw new Error(`OPENFLARE_SCALE_TO_ZERO_IDLE_MS must be ${MIN_IDLE_MS}..${MAX_IDLE_MS}`)
    }
  }
  return {
    enabled: configured === null ? true : configured === '1',
    configured,
    idleMs,
    source: configured === null ? 'default' : 'env',
  }
}

export async function performScaleZeroSwitch(job, store, options) {
  const {
    repoDir,
    composeFile,
    envFile,
    configRoot,
    targetEnabled,
    execTextImpl = execText,
  } = options

  const log = (line) => store.appendLog(job, line)
  // A compose or reconcile failure can echo a credential from the deployment
  // env file, so both the log line and the stored error are scrubbed exactly
  // as the update job does.
  const redactSecrets = createEnvSecretRedactor(envFile)
  let step = 'inspect'
  await store.transition(job, 'RUNNING', step)

  try {
    if (typeof targetEnabled !== 'boolean') {
      fail(step, `target enabled state must be boolean (got ${targetEnabled})`)
    }
    const envText = await readFile(envFile, 'utf8')
    const state = scaleZeroState(envText)
    if (state.enabled === targetEnabled) {
      await log(
        `inspect: scale-to-zero is already ${targetEnabled ? 'enabled' : 'disabled'}; nothing to do`
      )
      await store.transition(job, 'SUCCEEDED', 'done', {
        result: { enabled: targetEnabled, changed: false },
      })
      return
    }
    await log(
      `inspect: current scale-to-zero state is ${state.enabled ? 'enabled' : 'disabled'} (${state.source}); target is ${targetEnabled ? 'enabled' : 'disabled'}`
    )

    step = 'env'
    await store.transition(job, 'RUNNING', step)
    // Docker-in-Docker path translation: compose resolves bind-mount sources
    // on the daemon's filesystem, so the project directory must be the
    // host-visible checkout path, not the container-internal one.
    const hostRepoDir = await resolveDaemonRepoPath({
      containerPath: repoDir,
      hostname: process.env.HOSTNAME,
      execTextImpl,
      timeoutMs: 30_000,
    })
    await ensureDaemonPathAlias(hostRepoDir, repoDir)
    const updated = upsertEnvValue(envText, 'OPENFLARE_SCALE_TO_ZERO', targetEnabled ? '1' : '0')
    await writeEnvAtomic(envFile, updated)
    await log(`env: OPENFLARE_SCALE_TO_ZERO=${targetEnabled ? '1' : '0'} written to ${envFile}`)

    step = 'reconcile'
    await store.transition(job, 'RUNNING', step)
    const scriptPath = join(hostRepoDir, 'scripts', 'all-in-one-reconcile.mjs')
    // No --target-version: this is a same-release host-configuration change.
    await execTextImpl('node', [scriptPath, '--env-file', envFile, '--config-root', configRoot], {
      cwd: hostRepoDir,
      env: { ...process.env, OPENFLARE_REPO_DIR: hostRepoDir },
      timeoutMs: RECONCILE_TIMEOUT_MS,
    })
    await log('reconcile: compose model and generated configuration validated')

    step = 'restart'
    await store.transition(job, 'RUNNING', step)
    const envNow = await readFile(envFile, 'utf8')
    const overlays = composeOverlaysForEnv(envNow)
    const profiles = [
      ...new Set([
        ...(readEnvValue(envNow, 'COMPOSE_PROFILES') ?? '')
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean),
        ...composeProfilesForOverlays(overlays),
      ]),
    ]
    const composeEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...(typeof process.env.COMPOSE_PROJECT_NAME === 'string'
        ? { COMPOSE_PROJECT_NAME: process.env.COMPOSE_PROJECT_NAME }
        : {}),
      OPENFLARE_ENV_FILE: envFile,
      OPENFLARE_CONFIG_ROOT: configRoot,
      COMPOSE_PROFILES: profiles.join(','),
    }
    const base = ['compose', ...composeArgs(hostRepoDir, composeFile, envFile, overlays)]
    const compose = (args) =>
      execTextImpl('docker', [...base, ...args], {
        cwd: hostRepoDir,
        env: composeEnv,
        timeoutMs: COMPOSE_TIMEOUT_MS,
      })
    // cell-init is the sole renderer for /etc/of/of-host.toml. Run it in
    // the foreground rather than recreating it detached: `compose up -d`
    // returns after process start, which can race the of-host recreate and
    // leave the runtime reading the previous TOML. `compose run` only returns
    // after the one-shot renderer has exited, so a nonzero renderer exit also
    // fails the job before tenant traffic is restarted.
    await compose(['run', '--rm', '--no-deps', '-T', 'cell-init'])
    await log('restart: cell-init re-rendered of-host scale-to-zero configuration')
    // of-host reads its TOML only at process start. The companions share its
    // network namespace, so recreate the chain in dependency order rather than
    // restarting the owner underneath them. Tenant traffic sees a brief
    // interruption window here. With the Containers overlay plane-loopback is
    // retired and must not be reactivated in the host netns.
    const chain = overlays.length
      ? ['of-host', 'cell-controller', 'of-provider']
      : ['of-host', 'cell-controller', 'plane-loopback', 'of-provider']
    await compose(['up', '-d', '--force-recreate', '--no-deps', ...chain])
    await log('restart: of-host chain recreated with the new scale-to-zero policy')

    await store.transition(job, 'SUCCEEDED', 'done', {
      result: { enabled: targetEnabled, changed: true },
    })
    await log(`done: scale-to-zero is now ${targetEnabled ? 'enabled' : 'disabled'}`)
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error))
    await log(`error: ${message}`)
    await store.transition(job, 'FAILED', step, { error: message })
  }
}
