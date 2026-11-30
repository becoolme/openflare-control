import { GitArtifactPipeline } from './lib/artifactPipeline.mjs'
import { loadConfig } from './lib/config.mjs'
import { DockerBuildExecutor } from './lib/dockerBuild.mjs'
import { conciseText } from './lib/errors.mjs'
import { GitCloner } from './lib/gitClone.mjs'
import { GitHubAppClient } from './lib/githubApp.mjs'
import { createConsoleLogger } from './lib/logger.mjs'
import { PlaneClient } from './lib/planeClient.mjs'
import { SpawnProcessRunner } from './lib/process.mjs'
import { Redactor } from './lib/redaction.mjs'
import { GitRunnerService } from './lib/runner.mjs'
import { WorkspaceManager } from './lib/workspace.mjs'

const redactor = new Redactor()
const fallbackLogger = createConsoleLogger(redactor)

try {
  const config = loadConfig()
  redactor.add(config.bearerToken)
  redactor.add(config.githubPrivateKey)
  const logger = createConsoleLogger(redactor)

  const processRunner = new SpawnProcessRunner()
  const planeClient = new PlaneClient({
    baseUrl: config.planeUrl,
    token: config.bearerToken,
    timeoutMs: config.planeTimeoutMs,
  })
  const githubClient = new GitHubAppClient({
    appId: config.githubAppId,
    privateKey: config.githubPrivateKey,
    apiBaseUrl: config.githubApiUrl,
    timeoutMs: config.githubTimeoutMs,
  })
  const cloner = new GitCloner({
    processRunner,
    gitBinary: config.gitBinary,
    timeoutMs: config.cloneTimeoutMs,
    redactor,
  })
  const buildExecutor = new DockerBuildExecutor({
    processRunner,
    dockerBinary: config.dockerBinary,
    image: config.builderImage,
    resources: config.build,
    redactor,
  })
  const workspaceManager = new WorkspaceManager({ rootDir: config.workspaceRoot })
  await workspaceManager.cleanupStale()
  const service = new GitRunnerService({
    config,
    planeClient,
    githubClient,
    cloner,
    buildExecutor,
    artifactPipeline: new GitArtifactPipeline({
      planeClient,
      runnerId: config.runnerId,
      ofBinary: config.ofBinary,
      processRunner,
      verifyTimeoutMs: config.artifactVerifyTimeoutMs,
      workerBaseDomain: config.workerBaseDomain,
      probeMode: config.verifyProbeMode,
      probeTimeoutMs: config.verifyProbeTimeoutMs,
      probeWindowMs: config.verifyProbeWindowMs,
      redactor,
      logger,
      hostEnv: { PATH: process.env.PATH },
    }),
    workspaceManager,
    redactor,
    logger,
  })

  process.on('SIGTERM', () => service.stop())
  process.on('SIGINT', () => service.stop())
  logger.info(
    `git-runner ${config.runnerId} polling ${config.planeUrl}; build network=${config.build.networkEgress}`
  )
  await service.run()
} catch (error) {
  const message = error instanceof Error ? error.message : 'unexpected startup error'
  fallbackLogger.error(`startup failed: ${conciseText(message, 500)}`)
  process.exitCode = 1
}
