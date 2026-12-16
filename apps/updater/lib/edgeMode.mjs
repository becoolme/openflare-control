// Edge-mode switching: flip the Cloudflare wildcard record's proxied state
// and converge the cell's client-IP trust chain to match. The two must never
// drift apart — in proxied mode traefik/of-host trust the Cloudflare edge
// ranges so tenant client IPs survive the proxy hop; in dns-only mode they
// trust nothing, because internet-supplied forwarding headers would then be
// spoofable.
//
// Ordering is fail-closed in both directions:
//   -> proxied:  flip DNS first, then converge. A convergence failure leaves
//      CF-terminated traffic with misattributed client IPs — degraded, never
//      spoofable.
//   -> dns-only: converge first, then flip DNS. A flip failure leaves the
//      still-proxied traffic untrusted — again degraded, never spoofable.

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
import {
  fetchCloudflareEdgeCidrs,
  findWildcardRecord,
  resolveZoneForName,
  setRecordProxied,
} from './cloudflareDns.mjs'

export class EdgeModeError extends Error {
  constructor(step, message) {
    super(message)
    this.name = 'EdgeModeError'
    this.step = step
  }
}

const VALID_MODES = new Set(['proxied', 'dns-only'])
const COMPOSE_TIMEOUT_MS = 10 * 60 * 1000
const RECONCILE_TIMEOUT_MS = 5 * 60 * 1000
const CF_API_TIMEOUT_MS = 30 * 1000

function fail(step, message) {
  throw new EdgeModeError(step, message)
}

export function normalizeEdgeMode(mode) {
  return VALID_MODES.has(mode) ? mode : null
}

/** The edge-mode relevant slice of the deployment env file. */
export function edgeModeState(envText) {
  const mode = readEnvValue(envText, 'OPENFLARE_CLOUDFLARE_EDGE_MODE')
  const baseDomain =
    readEnvValue(envText, 'OPENFLARE_WORKER_BASE_DOMAIN') ?? readEnvValue(envText, 'WORKERS_DOMAIN')
  return {
    mode: mode ?? null,
    trustedIps: readEnvValue(envText, 'OPENFLARE_TRAEFIK_TRUSTED_IPS') ?? '',
    baseDomain: baseDomain ?? null,
  }
}

// Exported for the deadline regression test; the timeout parameter exists
// only so the test does not wait out the production 30 seconds. One signal
// covers the whole exchange — headers AND body: undici aborts an in-flight
// body stream when the signal fires, while the previous manual controller
// was cleared as soon as the header phase resolved, so a peer that sent
// headers promptly and then stalled the body held the edge-mode job
// non-terminal forever, and every later mutating updater request 409ed
// behind it. AbortSignal.timeout needs no cleanup: firing after completion
// is a no-op and the runtime does not hold the process open for it.
export function timedFetch(url, init, timeoutMs = CF_API_TIMEOUT_MS) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
}

export async function performEdgeModeSwitch(job, store, options) {
  const {
    repoDir,
    composeFile,
    envFile,
    configRoot,
    targetMode,
    fetchImpl = timedFetch,
    execTextImpl = execText,
  } = options

  const log = (line) => store.appendLog(job, line)
  // A compose or reconcile failure can echo a credential from the deployment
  // env file, so both the log line and the stored error are scrubbed exactly
  // as the update job does.
  const redactSecrets = createEnvSecretRedactor(envFile)
  let step = 'inspect'

  try {
    await store.transition(job, 'RUNNING', step)
    if (!VALID_MODES.has(targetMode)) {
      fail(step, `target mode must be proxied or dns-only (got ${targetMode})`)
    }
    const envText = await readFile(envFile, 'utf8')
    const state = edgeModeState(envText)
    if (!state.baseDomain) {
      fail(
        step,
        'neither OPENFLARE_WORKER_BASE_DOMAIN nor WORKERS_DOMAIN is set in the env file; cannot locate the wildcard record'
      )
    }
    if (state.mode === targetMode) {
      await log(`inspect: edge mode is already ${targetMode}; nothing to do`)
      await store.transition(job, 'SUCCEEDED', 'done', {
        result: { mode: targetMode, changed: false },
      })
      return
    }
    await log(`inspect: current edge mode is ${state.mode ?? '(unset)'}; target is ${targetMode}`)

    const proxied = targetMode === 'proxied'
    const tokenFile = join(configRoot, 'secrets', 'cloudflare_dns_api_token')
    let token
    try {
      token = (await readFile(tokenFile, 'utf8')).trim()
    } catch {
      fail(
        step,
        `cannot read the Cloudflare DNS API token at ${tokenFile}; the edge-mode switch needs DNS-write access to flip the wildcard record`
      )
    }
    if (!token) fail(step, `Cloudflare DNS API token at ${tokenFile} is empty`)

    step = 'dns-flip'
    const flipDns = async () => {
      await store.transition(job, 'RUNNING', step)
      const zone = await resolveZoneForName(fetchImpl, token, state.baseDomain)
      await log(`dns-flip: zone ${zone.name} (${zone.id})`)
      const record = await findWildcardRecord(fetchImpl, token, zone.id, state.baseDomain)
      if (!record) {
        fail(
          step,
          `no A record for *.${state.baseDomain} exists in zone ${zone.name}; create it (or rerun the installer) before switching edge mode`
        )
      }
      if (Boolean(record.proxied) === proxied) {
        await log(`dns-flip: *.${state.baseDomain} already has proxied=${proxied}`)
        return
      }
      await setRecordProxied(fetchImpl, token, zone.id, record, proxied)
      await log(`dns-flip: *.${state.baseDomain} proxied=${!proxied} -> ${proxied}`)
    }

    const converge = async () => {
      step = 'env'
      await store.transition(job, 'RUNNING', step)
      // Docker-in-Docker path translation: compose resolves bind-mount
      // sources on the daemon's filesystem, so the project directory must be
      // the host-visible checkout path, not the container-internal one. The
      // reconcile hook shells out to compose internally, so the translation
      // must happen before it runs.
      const hostRepoDir = await resolveDaemonRepoPath({
        containerPath: repoDir,
        hostname: process.env.HOSTNAME,
        execTextImpl,
        timeoutMs: 30_000,
      })
      await ensureDaemonPathAlias(hostRepoDir, repoDir)
      let trustedIps = ''
      if (proxied) {
        const cidrs = await fetchCloudflareEdgeCidrs(fetchImpl)
        trustedIps = cidrs.join(',')
        await log(`env: fetched ${cidrs.length} Cloudflare edge CIDRs for trusted-proxy rendering`)
      }
      let updated = await readFile(envFile, 'utf8')
      updated = upsertEnvValue(updated, 'OPENFLARE_CLOUDFLARE_EDGE_MODE', targetMode)
      updated = upsertEnvValue(updated, 'OPENFLARE_TRAEFIK_TRUSTED_IPS', trustedIps)
      await writeEnvAtomic(envFile, updated)
      await log(`env: OPENFLARE_CLOUDFLARE_EDGE_MODE=${targetMode} written to ${envFile}`)

      step = 'reconcile'
      await store.transition(job, 'RUNNING', step)
      const scriptPath = join(hostRepoDir, 'scripts', 'all-in-one-reconcile.mjs')
      // No --target-version: the switch does not move the release pin, so the
      // reconcile converges against whatever the deployment is pinned to
      // (including source-build/dev pins the updater itself would refuse).
      await execTextImpl('node', [scriptPath, '--env-file', envFile, '--config-root', configRoot], {
        cwd: hostRepoDir,
        env: { ...process.env, OPENFLARE_REPO_DIR: hostRepoDir },
        timeoutMs: RECONCILE_TIMEOUT_MS,
      })
      await log('reconcile: edge configuration re-rendered')

      step = 'restart'
      await store.transition(job, 'RUNNING', step)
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
      // --no-deps on every mutation: the job must never touch containers
      // outside its explicit set. Without it, compose converges the dependency
      // graph of the named services — harmless on a coherent release
      // deployment, but any local compose divergence turns that into a
      // cascade recreating half the stack with the wrong model.
      // Traefik's trustedIPs is static config — a file-content change the
      // compose model cannot see — so recreation is mandatory, not optional.
      await compose(['up', '-d', '--force-recreate', '--no-deps', 'traefik'])
      await log('restart: traefik recreated with re-rendered trusted-proxy configuration')
      // cell-init re-renders the of-host client-IP contract from the updated
      // env values; it is a one-shot service, so recreate forces a fresh run.
      await compose(['up', '-d', '--force-recreate', '--no-deps', 'cell-init'])
      await log('restart: cell-init re-ran the client-IP config render')
      // of-host reads the rendered config from its config volume. The
      // companions share its network namespace, and a plain restart of the
      // owner leaves them attached to a dead namespace — recreate the chain
      // in one compose operation so dependency ordering applies. Tenant
      // traffic sees a brief interruption window here. With the Containers
      // overlay the chain runs in the host netns and plane-loopback is
      // retired: naming it would re-activate its profile and bind
      // 127.0.0.1:8787 on the host, colliding with the plane's own port.
      const chain = overlays.length
        ? ['of-host', 'cell-controller', 'of-provider']
        : ['of-host', 'cell-controller', 'plane-loopback', 'of-provider']
      await compose(['up', '-d', '--force-recreate', '--no-deps', ...chain])
      await log('restart: of-host chain recreated; client-IP trust now matches the edge mode')
    }

    // Fail-closed ordering: the spoof-risky half of the transition never
    // comes first. See the module header for the two directions.
    if (proxied) {
      await flipDns()
      await converge()
    } else {
      await converge()
      step = 'dns-flip'
      await flipDns()
    }

    await store.transition(job, 'SUCCEEDED', 'done', {
      result: { mode: targetMode, changed: true },
    })
    // The switch has already succeeded and been recorded; a failing final
    // log line must not convert it into a FAILED job via the catch below.
    await log(`done: edge mode is now ${targetMode}`).catch((logError) => {
      console.error(
        '[openflare-updater] edge-mode completion log persistence failed (non-fatal):',
        logError instanceof Error ? logError.message : logError
      )
    })
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error))
    // The failure path must never throw: this job runs fire-and-forget, so a
    // persistence failure here (full state volume, EIO) would otherwise
    // become an unhandled rejection that terminates the whole updater
    // process instead of merely failing the job. Log to stderr as the
    // fallback record, mirroring update.mjs self-refresh bookkeeping.
    await log(`error: ${message}`).catch((logError) => {
      console.error(
        '[openflare-updater] edge-mode job log persistence failed (non-fatal):',
        logError instanceof Error ? logError.message : logError
      )
    })
    await store.transition(job, 'FAILED', step, { error: message }).catch((transitionError) => {
      console.error(
        '[openflare-updater] edge-mode job failure recording failed (non-fatal):',
        transitionError instanceof Error ? transitionError.message : transitionError
      )
    })
  }
}
