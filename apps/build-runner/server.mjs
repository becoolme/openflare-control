import { BuildCacheMetrics } from 'openflare-build-cache'
import { Redactor, WorkspaceManager, conciseText } from 'openflare-runner-core'
import { startBuildCacheMetricsServer } from './lib/cacheMetricsServer.mjs'
import { loadConfig } from './lib/config.mjs'
import { BuildContextExtractor } from './lib/context.mjs'
import { BuildKitExecutor } from './lib/buildkit.mjs'
import { BuildCacheSlotManager } from './lib/cacheSlots.mjs'
import { BuildCacheEvictionManager } from './lib/cacheEviction.mjs'
import { createConsoleLogger } from './lib/logger.mjs'
import { PlaneClient } from './lib/planeClient.mjs'
import { trustRegistryCa } from './lib/registryClient.mjs'
import { BuildRunnerService } from './lib/runner.mjs'

const redactor = new Redactor()
const fallbackLogger = createConsoleLogger(redactor)

try {
  const config = loadConfig()
  redactor.addStatic(config.bearerToken)
  const logger = createConsoleLogger(redactor)
  if (config.registryCaFile !== null) {
    const added = trustRegistryCa(config.registryCaFile)
    logger.info(`registry CA bundle trusted for the secret-leak scan (${added} certificate(s))`)
  }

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
  // §9.2 counters exist in both cache modes: cache-off builds still count
  // as `skipped` solves, and the gauges stay at zero without cache state.
  const cacheMetrics = new BuildCacheMetrics({
    maxOwnerLabelSets: config.cacheMetricsMaxOwnerLabels,
  })

  /** @type {BuildCacheSlotManager | null} */
  let cacheSlots = null
  /** @type {BuildCacheEvictionManager | null} */
  let cacheEviction = null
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
      `build cache sweep removed ${initialized.sweep.removedWorkDirs} stale work dirs, ` +
        `${initialized.sweep.removedEvictionDirs} interrupted eviction dirs and cleared ` +
        `${initialized.sweep.clearedLeases} expired leases`
    )
    cacheEviction = new BuildCacheEvictionManager({
      cacheRoot: config.cacheRoot,
      config: config.cacheConfig,
      slots: cacheSlots,
      logger,
      metrics: cacheMetrics,
    })
  }

  const executor = new BuildKitExecutor({
    redactor,
    cacheSlots,
    runnerCacheKey,
    cacheAdmission: cacheEviction,
    cacheMetrics,
    logger,
    networkImage: config.networkImage,
    dnsServers: config.dnsServers,
    denyCidrs: config.denyCidrs,
    registryCaFile: config.registryCaFile,
    runtime: config.runtime,
  })
  try {
    const sweep = await executor.sweepOrphanedDaemons({ runnerId: config.runnerId })
    logger.info(
      `orphaned build-resource sweep removed ${sweep.removed.length} of ${sweep.listed} daemon container(s); ` +
        `skipped ${sweep.skipped} active and failed ${sweep.failed.length}; ` +
        `removed ${sweep.holders.removed.length} of ${sweep.holders.listed} holder(s) and ` +
        `${sweep.networks.removed.length} of ${sweep.networks.listed} network(s)`
    )
    if (sweep.failed.length > 0) {
      logger.warn(
        `${sweep.failed.length} orphaned BuildKit daemon container(s) could not be removed`
      )
    }
    if (sweep.holders.failed.length > 0) {
      logger.warn(
        `${sweep.holders.failed.length} orphaned build-network holder(s) could not be removed`
      )
    }
    if (sweep.networks.failed.length > 0) {
      logger.warn(`${sweep.networks.failed.length} orphaned build network(s) could not be removed`)
    }
  } catch (error) {
    logger.warn(
      `orphaned build-resource sweep failed (non-fatal): ${conciseText(error instanceof Error ? error.message : error, 300)}`
    )
  }

  if (cacheEviction !== null) {
    // Enforce the cap and TTL once before the first claim, after any
    // crashed runner's daemon containers are gone. The queued-owner snapshot
    // is unavailable until a claim arrives, so this pass runs in degraded
    // mode by design.
    await cacheEviction.run('startup')
    cacheEviction.start()
  }

  const service = new BuildRunnerService({
    config,
    planeClient,
    executor,
    contextExtractor: new BuildContextExtractor(),
    workspaceManager,
    redactor,
    logger,
    cacheMaintenance: cacheEviction ?? undefined,
  })

  process.on('SIGTERM', () => service.stop())
  process.on('SIGINT', () => service.stop())

  // Loopback-only §9.2 endpoint. A bind failure (for example a busy port on
  // a host-mode runner) must not block builds: the endpoint is
  // observability, so it logs and the runner continues without it.
  /** @type {Awaited<ReturnType<typeof startBuildCacheMetricsServer> | null>} */
  let cacheMetricsServer = null
  if (config.cacheMetricsPort > 0) {
    try {
      cacheMetricsServer = await startBuildCacheMetricsServer({
        metrics: cacheMetrics,
        port: config.cacheMetricsPort,
      })
      logger.info(
        `build cache metrics listening on ${cacheMetricsServer.host}:${cacheMetricsServer.port}`
      )
    } catch (error) {
      logger.warn(
        `build cache metrics endpoint could not start (non-fatal): ${conciseText(error instanceof Error ? error.message : error, 300)}`
      )
    }
  }

  logger.info(`build-runner ${config.runnerId} polling ${config.planeUrl}`)
  try {
    await service.run()
  } finally {
    cacheEviction?.stop()
    if (cacheMetricsServer !== null) await cacheMetricsServer.close().catch(() => {})
  }
  // Stop idle cache workers on shutdown; their state stays for next start.
  await cacheSlots?.close()
} catch (error) {
  const message = error instanceof Error ? error.message : 'unexpected startup error'
  fallbackLogger.error(`startup failed: ${conciseText(message, 500)}`)
  process.exitCode = 1
}
