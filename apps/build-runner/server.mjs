import { Redactor, WorkspaceManager, conciseText } from 'openflare-runner-core'
import { loadConfig } from './lib/config.mjs'
import { BuildContextExtractor } from './lib/context.mjs'
import { BuildKitExecutor } from './lib/buildkit.mjs'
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

  const executor = new BuildKitExecutor({
    redactor,
    networkImage: config.networkImage,
    dnsServers: config.dnsServers,
    denyCidrs: config.denyCidrs,
  })
  try {
    const sweep = await executor.sweepOrphanedDaemons({ runnerId: config.runnerId })
    logger.info(
      `orphaned BuildKit daemon sweep removed ${sweep.removed.length} of ${sweep.listed} container(s); ` +
        `skipped ${sweep.skipped} active and failed ${sweep.failed.length}`
    )
    if (sweep.failed.length > 0) {
      logger.warn(
        `${sweep.failed.length} orphaned BuildKit daemon container(s) could not be removed`
      )
    }
  } catch (error) {
    logger.warn(
      `orphaned BuildKit daemon sweep failed (non-fatal): ${conciseText(error instanceof Error ? error.message : error, 300)}`
    )
  }

  const service = new BuildRunnerService({
    config,
    planeClient,
    executor,
    contextExtractor: new BuildContextExtractor(),
    workspaceManager,
    redactor,
    logger,
  })

  process.on('SIGTERM', () => service.stop())
  process.on('SIGINT', () => service.stop())
  logger.info(`build-runner ${config.runnerId} polling ${config.planeUrl}`)
  await service.run()
} catch (error) {
  const message = error instanceof Error ? error.message : 'unexpected startup error'
  fallbackLogger.error(`startup failed: ${conciseText(message, 500)}`)
  process.exitCode = 1
}
