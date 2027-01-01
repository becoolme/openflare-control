import {
  convergenceState,
  noRestartServicesFromComposeModel,
  oneShotServicesFromComposeModel,
  parseComposePs,
} from './dockerCompose.mjs'
import { annotateFailureStage } from './failureDiagnostics.mjs'
import { sleep } from './timers.mjs'
import { UpdateFailed } from './updateErrors.mjs'

// A single staged `compose up -d`: container create/start is fast because
// images are pre-pulled; health convergence is bounded separately by
// verifyTimeoutMs inside the convergence loop.
const COMPOSE_UP_TIMEOUT_MS = 300_000

/** Plane must keep the same container start timestamp and restart count for
 * this long after compose first reports it healthy. A crash-looping plane is
 * typically healthy for a few seconds between exits; the momentary snapshot
 * alone is therefore not evidence that the process will stay up. */
export const PLANE_STABILITY_WINDOW_MS = 12_000

const STABILITY_INSPECT_FORMAT = '{{.State.StartedAt}}|{{.RestartCount}}'

export function containerStabilitySignature(stdout) {
  const match = /^(.+)\|(\d+)\s*$/.exec(stdout.trim())
  if (!match) throw new Error('docker inspect returned malformed container stability evidence')
  return `${match[1]}|${match[2]}`
}

/** Plan the fixed control -> ingress -> edge -> runtime -> console stages. Every service in a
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
const INGRESS_SERVICE = 'traefik'

export function rolloutStagePlan(services, composeModel) {
  const oneShotServices = oneShotServicesFromComposeModel(composeModel, services)
  const noRestartServices = noRestartServicesFromComposeModel(composeModel, services)
  const runtimeServices = services.filter(
    (service) =>
      service !== 'plane' &&
      service !== 'console' &&
      service !== EDGE_ROUTER_SERVICE &&
      service !== INGRESS_SERVICE
  )
  const controlServices = services.includes('plane')
    ? ['postgres', 'plane'].filter((service) => services.includes(service))
    : []
  const stages = [
    { name: 'control', upServices: controlServices },
    // The public ingress (Traefik) is replaced on its own, while every
    // service behind it is still running. Nothing in front of Traefik can
    // hold a request, so its downtime is exactly its own stop + start. In the
    // runtime stage it would be stopped with the whole chain and, because it
    // depends on of-host, started last — every tenant request is refused for
    // the full chain recreate (v0.20.0 on prod: ~40 s of 521s) even though
    // cell-router's hold covers that window for everything behind it.
    {
      name: 'ingress',
      upServices: services.includes(INGRESS_SERVICE) ? [INGRESS_SERVICE] : [],
    },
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
  execTextImpl,
  services,
  oneShotServices,
  noRestartServices = [],
  stabilityServices = [],
  stabilityWindowMs = 0,
  stabilityState = new Map(),
  dockerQueryTimeoutMs,
  label,
  step,
  verifyTimeoutMs,
  pollIntervalMs,
  sleepImpl = sleep,
}) {
  const deadline = Date.now() + verifyTimeoutMs
  const stableSince = stabilityState
  for (;;) {
    const ps = await compose(['ps', '--all', '--format', 'json'], {
      env: composeEnv,
      timeoutMs: dockerQueryTimeoutMs,
    })
    const rows = parseComposePs(ps.stdout)
    let state = convergenceState(rows, services, {
      oneShotServices,
      noRestartServices,
    })
    if (stabilityWindowMs > 0 && execTextImpl) {
      // Observe on every poll, not only once compose reports health: the
      // stability clock then starts when the container is first seen after
      // the stage's recreate, so a slow-but-steady boot (for example a long
      // schema migration) does not have the quiet window eat into the
      // convergence deadline. A crash loop resets the clock at every restart
      // either way, because the start timestamp and restart count change.
      const watchedServices = stabilityServices.filter((service) => services.includes(service))
      for (const service of watchedServices) {
        const row = rows.find((candidate) => candidate.Service === service)
        const handle = row?.ID ?? row?.Name
        let signature = null
        if (handle) {
          try {
            const inspect = await execTextImpl(
              'docker',
              ['inspect', '--format', STABILITY_INSPECT_FORMAT, handle],
              { env: composeEnv, timeoutMs: dockerQueryTimeoutMs }
            )
            signature = containerStabilitySignature(inspect.stdout)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (!/No such (object|container)/.test(message)) throw error
          }
        }
        const observed = signature ? stableSince.get(service) : null
        if (!signature || observed?.signature !== signature) {
          stableSince.set(service, { signature, since: Date.now() })
        }
      }
      if (state.done) {
        const now = Date.now()
        const waitingForStability = watchedServices.filter((service) => {
          const observed = stableSince.get(service)
          return !observed?.signature || now - observed.since < stabilityWindowMs
        })
        if (waitingForStability.length) {
          state = {
            ...state,
            done: false,
            pending: [
              ...state.pending,
              ...waitingForStability.map(
                (service) => `${service} stability observation in progress`
              ),
            ],
          }
        }
      }
    }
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
    await sleepImpl(pollIntervalMs)
  }
}

function stageMessage(rollback, stage, phase) {
  if (rollback) {
    const messages = {
      control: {
        start: 'rollback control: restoring plane',
        success: 'rollback control: plane verified healthy on the rollback version',
      },
      ingress: {
        start: 'rollback ingress: restoring traefik',
        success: 'rollback ingress: traefik verified healthy on the rollback version',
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
    ingress: {
      start: 'ingress: updating traefik (new connections are refused only while it restarts)',
      success: 'ingress: traefik is healthy on the target version',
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
export async function executeRolloutStages({
  compose,
  composeEnv,
  execTextImpl,
  services,
  composeModel,
  dockerQueryTimeoutMs,
  verifyTimeoutMs,
  pollIntervalMs,
  stabilityWindowMs = PLANE_STABILITY_WINDOW_MS,
  sleepImpl = sleep,
  log,
  rollback = false,
  onStage = null,
}) {
  const stages = rolloutStagePlan(services, composeModel)
  const verifiedServices = []
  const oneShotServices = [...new Set(stages.flatMap((stage) => stage.oneShotServices))]
  const noRestartServices = [...new Set(stages.flatMap((stage) => stage.noRestartServices))]
  const stabilityServices = services.includes('plane') ? ['plane'] : []
  // Stage gates deliberately share stability observations: once the control
  // stage has proven the plane stable, the edge/runtime/final plane re-checks
  // do not each add another full quiet window unless the plane restarts.
  const stabilityState = new Map()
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
          execTextImpl,
          services: ['plane'],
          oneShotServices: [],
          noRestartServices: [],
          stabilityServices,
          stabilityWindowMs,
          stabilityState,
          dockerQueryTimeoutMs,
          label,
          step: rollback ? 'rollback' : stage.name,
          verifyTimeoutMs,
          pollIntervalMs,
          sleepImpl,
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
      // --pull never makes the rollout reuse the immutable local images the
      // pull stage or rollback point already verified. Without it a missing
      // tag on the rollback path would be fetched again from the registry
      // instead of failing fast, silently defeating the recorded digest
      // evidence. --no-deps on every staged up, matching the edge-mode and
      // scale-to-zero restarts: the stage's up set is explicit and complete,
      // so compose must never expand it through depends_on to containers
      // outside the stage. Expansion is what pulled console (via traefik) and
      // the plane health gate into the runtime stage in issue #805.
      // Dependencies *within* the named set still order the starts — one-shot
      // init services complete before their dependents run — and health is
      // enforced by the polling convergence gate below, not by compose's
      // dependency snapshot.
      await compose(['up', '-d', '--pull', 'never', '--no-deps', ...stage.upServices], {
        env: composeEnv,
        timeoutMs: COMPOSE_UP_TIMEOUT_MS,
      })
      await waitForServiceConvergence({
        compose,
        composeEnv,
        execTextImpl,
        services: stage.waitServices,
        oneShotServices: stage.oneShotServices,
        noRestartServices: stage.noRestartServices,
        stabilityServices,
        stabilityWindowMs,
        stabilityState,
        dockerQueryTimeoutMs,
        label,
        step: rollback ? 'rollback' : stage.name,
        verifyTimeoutMs,
        pollIntervalMs,
        sleepImpl,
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
        execTextImpl,
        services: allVerifiedServices,
        oneShotServices,
        noRestartServices,
        stabilityServices,
        stabilityWindowMs,
        stabilityState,
        dockerQueryTimeoutMs,
        label: rollback ? 'rollback final' : 'final',
        step: rollback ? 'rollback' : 'verify',
        verifyTimeoutMs,
        pollIntervalMs,
        sleepImpl,
      })
    } catch (error) {
      annotateFailureStage(error, { name: 'final', services: allVerifiedServices })
      throw error
    }
  }
  return { verifiedServices: allVerifiedServices, oneShotServices }
}
