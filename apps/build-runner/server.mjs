import { Redactor, WorkspaceManager, conciseText } from 'openflare-runner-core'
import { loadConfig } from './lib/config.mjs'
import { BuildContextExtractor } from './lib/context.mjs'
import { BuildKitExecutor } from './lib/buildkit.mjs'
import { BuildCacheSlotManager } from './lib/cacheSlots.mjs'
import { createConsoleLogger } from './lib/logger.mjs'
import { PlaneClient } from './lib/planeClient.mjs'
import { BuildRunnerService } from './lib/runner.mjs'

const redactor = new Redactor()
const fallbackLogger = createConsoleLogger(redactor)

try {
  const config = loadConfig()
  redactor.addStatic(config.bearerToken)
  const logger = createConsoleLogger(redactor)

  const planeClient = new PlaneClient({
    baseUrl: config.planeUrl,
    token: config.bearerToken,
    timeoutMs: config.planeTimeoutMs,
  })
  const workspaceManager = new WorkspaceManager({ rootDir: config.workspaceRoot })
  // A crashed runner can leave a context extraction directory behind. No
  // other runner process shares this root, so every leftover build workspace
  // is stale at startup (§12.4).
  await workspaceManager.cleanupStale()

  // Per-owner cache workers (§4.2) exist only when the runner is configured
  // for them; a claim still needs a recorded `per-project` policy and a
  // complete owner tuple before the executor uses a slot. Initialization
  // runs the startup sweep (abandoned work dirs, expired leases only) and
  // loads or creates the runner cache key before any build is claimed.
  /** @type {BuildCacheSlotManager | null} */
  let cacheSlots = null
  /** @type {Uint8Array | null} */
  let runnerCacheKey = null
  if (config.cacheMode === 'per-project') {
    cacheSlots = new BuildCacheSlotManager({
      cacheRoot: config.cacheRoot,
      workerIdleMs: config.cacheWorkerIdleMs,
      leaseMs: config.cacheLeaseMs,
      logger,
    })
    const initialized = await cacheSlots.initialize()
    runnerCacheKey = initialized.runnerCacheKey
    logger.info(
      `build cache sweep removed ${initialized.sweep.removedWorkDirs} stale work dirs and cleared ${initialized.sweep.clearedLeases} expired leases`
    )
  }

  const service = new BuildRunnerService({
    config,
    planeClient,
    executor: new BuildKitExecutor({ redactor, cacheSlots, runnerCacheKey }),
    contextExtractor: new BuildContextExtractor(),
    workspaceManager,
    redactor,
    logger,
  })

  process.on('SIGTERM', () => service.stop())
  process.on('SIGINT', () => service.stop())
  logger.info(`build-runner ${config.runnerId} polling ${config.planeUrl}`)
  await service.run()
  // Stop idle cache workers on shutdown; their state stays for next start.
  await cacheSlots?.close()
} catch (error) {
  const message = error instanceof Error ? error.message : 'unexpected startup error'
  fallbackLogger.error(`startup failed: ${conciseText(message, 500)}`)
  process.exitCode = 1
}
