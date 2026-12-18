import { GitArtifactPipeline } from './lib/artifactPipeline.mjs'
import { createCatalogServer } from './lib/catalogServer.mjs'
import { loadConfig } from './lib/config.mjs'
import { DockerBuildExecutor } from './lib/dockerBuild.mjs'
import { conciseText, SpawnProcessRunner, Redactor, WorkspaceManager } from 'openflare-runner-core'
import { GitCloner } from './lib/gitClone.mjs'
import { GitHubAppClient } from './lib/githubApp.mjs'
import { createConsoleLogger } from './lib/logger.mjs'
import { PlaneClient } from './lib/planeClient.mjs'
import { GiteaProvider, GitLabProvider } from './lib/providers/forge.mjs'
import { GitHubProvider } from './lib/providers/github.mjs'
import { GitProviderRegistry } from './lib/providers/index.mjs'
import { GitRunnerService } from './lib/runner.mjs'
import { sweepStaleGitBuildResources } from './lib/staleDockerSweep.mjs'
const redactor = new Redactor()
const fallbackLogger = createConsoleLogger(redactor)

try {
  const config = loadConfig()
  redactor.addStatic(config.bearerToken)
  if (config.githubPrivateKey) redactor.addStatic(config.githubPrivateKey)
  const logger = createConsoleLogger(redactor)

  const processRunner = new SpawnProcessRunner()
  const planeClient = new PlaneClient({
    baseUrl: config.planeUrl,
    token: config.bearerToken,
    timeoutMs: config.planeTimeoutMs,
  })
  const githubClient = config.githubPrivateKey
    ? new GitHubAppClient({
        appId: config.githubAppId,
        privateKey: config.githubPrivateKey,
        apiBaseUrl: config.githubApiUrl,
        timeoutMs: config.githubTimeoutMs,
      })
    : null
  // Commit statuses are sent with a plane-minted installation token, which
  // needs no App signing credentials. A keyless runner therefore gets a
  // token-only client for status delivery even though `githubClient` (the
  // signing client, also used by the catalog server) stays null.
  const githubStatusClient =
    githubClient ??
    new GitHubAppClient({
      appId: null,
      privateKey: null,
      apiBaseUrl: config.githubApiUrl,
      timeoutMs: config.githubTimeoutMs,
    })
  const cloner = new GitCloner({
    processRunner,
    gitBinary: config.gitBinary,
    timeoutMs: config.cloneTimeoutMs,
    redactor,
    workspaceLimits: {
      maxBytes: config.build.workspaceLimitBytes,
      maxEntries: config.build.workspaceLimitEntries,
    },
  })
  const buildExecutor = new DockerBuildExecutor({
    processRunner,
    dockerBinary: config.dockerBinary,
    image: config.builderImage,
    resources: config.build,
    runnerId: config.runnerId,
    networkImage: config.networkImage,
    dnsServers: config.dnsServers,
    denyCidrs: config.denyCidrs,
    redactor,
  })
  const workspaceManager = new WorkspaceManager({ rootDir: config.workspaceRoot })
  await workspaceManager.cleanupStale()
  // Sweep docker resources leaked by a previous crashed runner: labels mark
  // every build container, network and workspace volume, and at startup none
  // can legitimately be in flight. Best-effort — a sweep failure is logged,
  // not fatal, because pre-attempt cleanup still reconciles per-job leftovers
  // before building.
  try {
    await sweepStaleGitBuildResources({
      processRunner,
      dockerBinary: config.dockerBinary,
      runnerId: config.runnerId,
    })
  } catch (error) {
    console.error('[openflare-git-runner] stale docker resource sweep failed (non-fatal):', error)
  }
  const service = new GitRunnerService({
    config,
    planeClient,
    githubClient,
    // Forge providers need no runner config: the plane hands each claimed
    // GitLab/Gitea job its connection base URL and token.
    providers: new GitProviderRegistry([
      new GitHubProvider(githubClient, {
        statusClient: githubStatusClient,
        ...(githubClient
          ? {}
          : {
              tokenProvider: (job) => planeClient.createInstallationToken(job),
            }),
      }),
      new GitLabProvider(),
      new GiteaProvider(),
    ]),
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
  const catalog =
    githubClient &&
    process.env.GIT_RUNNER_CATALOG_PORT &&
    config.bearerTokenName === 'GIT_RUNNER_TOKEN'
      ? createCatalogServer(githubClient, config.bearerToken, { logger })
      : null
  catalog?.listen(Number(process.env.GIT_RUNNER_CATALOG_PORT), '0.0.0.0')
  try {
    await service.run()
  } finally {
    catalog?.close()
  }
} catch (error) {
  const message = error instanceof Error ? error.message : 'unexpected startup error'
  fallbackLogger.error(`startup failed: ${conciseText(message, 500)}`)
  process.exitCode = 1
}
