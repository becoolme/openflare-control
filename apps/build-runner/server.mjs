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

  const service = new BuildRunnerService({
    config,
    planeClient,
    executor: new BuildKitExecutor({
      redactor,
      networkImage: config.networkImage,
      dnsServers: config.dnsServers,
      denyCidrs: config.denyCidrs,
    }),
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
