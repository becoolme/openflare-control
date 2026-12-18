// Scale-to-zero switching for the all-in-one cell. The console never edits
// of-host.toml directly: operator intent is persisted in the authoritative
// env file, cell-init re-renders the host config, and the of-host chain is
// recreated so the static runtime configuration is re-read.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  composeArgs,
  composeOverlaysForEnv,
  composeProfilesForEnv,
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
  let hostRepoDir = null
  let originalEnvText = null
  let envWritten = false
  let restartAttempted = false

  // Rollback logging must never abort the rollback itself: a broken state
  // volume is precisely the condition under which restoring the previous
  // policy matters most.
  const safeLog = async (line) => {
    try {
      await log(line)
    } catch (error) {
      console.error(
        '[openflare-updater] scale-to-zero job log persistence failed (non-fatal):',
        error instanceof Error ? error.message : error
      )
    }
  }

  const runReconcile = async (logImpl, label) => {
    const scriptPath = join(hostRepoDir, 'scripts', 'all-in-one-reconcile.mjs')
    // No --target-version: this is a same-release host-configuration change.
    await execTextImpl('node', [scriptPath, '--env-file', envFile, '--config-root', configRoot], {
      cwd: hostRepoDir,
      env: { ...process.env, OPENFLARE_REPO_DIR: hostRepoDir },
      timeoutMs: RECONCILE_TIMEOUT_MS,
    })
    await logImpl(label)
  }

  // cell-init is the sole renderer for /etc/of/of-host.toml, and of-host reads
  // it only at process start, so converging the runtime is always: render
  // with cell-init, then recreate the chain in dependency order. Shared by
  // the forward switch and the rollback below so both converge the runtime
  // through exactly the same steps.
  const recreateRuntimeChain = async (
    logImpl,
    {
      cellInitLabel = 'restart: cell-init re-rendered of-host scale-to-zero configuration',
      chainLabel = 'restart: of-host chain recreated with the new scale-to-zero policy',
    } = {}
  ) => {
    const envNow = await readFile(envFile, 'utf8')
    const overlays = composeOverlaysForEnv(envNow)
    const profiles = composeProfilesForEnv(envNow)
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
    // Run cell-init in the foreground rather than recreating it detached:
    // `compose up -d` returns after process start, which can race the
    // of-host recreate and leave the runtime reading the previous TOML.
    // `compose run` only returns after the one-shot renderer has exited, so
    // a nonzero renderer exit also fails before tenant traffic is restarted.
    // Mark the attempt before the call: a renderer that dies mid-render may
    // already have replaced the TOML the runtime will read next.
    restartAttempted = true
    await compose(['run', '--rm', '--no-deps', '-T', 'cell-init'])
    await logImpl(cellInitLabel)
    // The companions share the owner's network namespace, so recreate the
    // chain in dependency order rather than restarting the owner underneath
    // them. Tenant traffic sees a brief interruption window here. With the
    // Containers overlay plane-loopback is retired and must not be
    // reactivated in the host netns.
    const chain = overlays.length
      ? ['of-host', 'cell-controller', 'of-provider']
      : ['of-host', 'cell-controller', 'plane-loopback', 'of-provider']
    await compose(['up', '-d', '--force-recreate', '--no-deps', ...chain])
    await logImpl(chainLabel)
  }

  try {
    await store.transition(job, 'RUNNING', step)
    if (typeof targetEnabled !== 'boolean') {
      fail(step, `target enabled state must be boolean (got ${targetEnabled})`)
    }
    const envText = await readFile(envFile, 'utf8')
    originalEnvText = envText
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
    hostRepoDir = await resolveDaemonRepoPath({
      containerPath: repoDir,
      hostname: process.env.HOSTNAME,
      execTextImpl,
      timeoutMs: 30_000,
    })
    await ensureDaemonPathAlias(hostRepoDir, repoDir)
    const updated = upsertEnvValue(envText, 'OPENFLARE_SCALE_TO_ZERO', targetEnabled ? '1' : '0')
    await writeEnvAtomic(envFile, updated)
    envWritten = true
    await log(`env: OPENFLARE_SCALE_TO_ZERO=${targetEnabled ? '1' : '0'} written to ${envFile}`)

    step = 'reconcile'
    await store.transition(job, 'RUNNING', step)
    await runReconcile(log, 'reconcile: compose model and generated configuration validated')

    step = 'restart'
    await store.transition(job, 'RUNNING', step)
    await recreateRuntimeChain(log)

    await store.transition(job, 'SUCCEEDED', 'done', {
      result: { enabled: targetEnabled, changed: true },
    })
    // The switch has already succeeded and been recorded; a failing final
    // log line must not drop into the catch below and roll the policy back.
    await log(`done: scale-to-zero is now ${targetEnabled ? 'enabled' : 'disabled'}`).catch(
      (logError) => {
        console.error(
          '[openflare-updater] scale-to-zero completion log persistence failed (non-fatal):',
          logError instanceof Error ? logError.message : logError
        )
      }
    )
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error))
    const failedStep = step
    // The env file is the status payload's only source, so a switch that
    // persisted the target intent but then failed would read as applied —
    // and a retry would no-op against it while the runtime still runs the
    // old policy (or a half-recreated chain). Restore the previous policy
    // before recording the failure: rewrite the original env text, re-render
    // generated configuration against it, and — when the runtime restart was
    // already attempted — re-render and recreate the chain so the running
    // policy matches the restored intent. Each sub-step is attempted even
    // if an earlier one failed; failures are collected into the job error
    // instead of replacing it.
    const rollbackErrors = []
    if (envWritten) {
      try {
        await writeEnvAtomic(envFile, originalEnvText)
        await safeLog('rollback: restored the previous scale-to-zero env value')
      } catch (rollbackError) {
        rollbackErrors.push(
          redactSecrets(
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
          )
        )
      }
      if (hostRepoDir) {
        try {
          await runReconcile(
            safeLog,
            'rollback: re-rendered configuration for the previous scale-to-zero policy'
          )
        } catch (rollbackError) {
          rollbackErrors.push(
            redactSecrets(
              rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
            )
          )
        }
      }
      if (restartAttempted && hostRepoDir) {
        try {
          await recreateRuntimeChain(safeLog, {
            cellInitLabel: 'rollback: cell-init re-rendered the previous of-host configuration',
            chainLabel: 'rollback: of-host chain recreated with the previous scale-to-zero policy',
          })
        } catch (rollbackError) {
          rollbackErrors.push(
            redactSecrets(
              rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
            )
          )
        }
      }
    }
    const rollbackNote =
      rollbackErrors.length > 0
        ? `; rollback to the previous scale-to-zero policy also failed (${rollbackErrors.join(
            '; '
          )}); inspect and repair the deployment manually before retrying`
        : envWritten
          ? '; previous scale-to-zero policy restored'
          : ''
    const failureMessage = `${message}${rollbackNote}`
    // Guarded like the edge-mode switch: this job runs fire-and-forget, so
    // persistence failures in the failure path must degrade to stderr
    // records, never an unhandled rejection that kills the updater.
    await safeLog(`error: ${failureMessage}`)
    await store.transition(job, 'FAILED', failedStep, { error: failureMessage }).catch((e) => {
      console.error(
        '[openflare-updater] scale-to-zero job failure recording failed (non-fatal):',
        e instanceof Error ? e.message : e
      )
    })
  }
}
