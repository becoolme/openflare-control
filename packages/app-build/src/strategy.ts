import {
  APP_BUILD_STRATEGY_VERSION,
  type AppBuildError,
  type AppBuildPlanResult,
  type AppBuildSettings,
  type AppBuildStrategyPreference,
  type AppDetectionContext,
} from './types.js'
import { detectAppWithFramework, parseNodeVersionBuildArg } from './detect.js'
import { NODE_BASE_IMAGE_VERSIONS } from './baseImages.js'
import { resolveAppDockerignore } from './dockerignore.js'
import { normalizeAppFiles } from './files.js'
import { renderAppDockerfile } from './render.js'
import { parseDockerfilePath, validateBuildArgs, validateOverrides } from './validate.js'

export const DOCKERFILE_STRATEGY_VERSION = 'dockerfile-v1'

const CHECKED_INPUTS = [
  'Dockerfile at the configured path',
  'package.json framework dependencies',
  'framework config files (nuxt.config.*, next.config.*, svelte.config.*, astro.config.*, vite.config.*, angular.json)',
  'package.json scripts',
  'dependency lockfiles',
  'NODE_VERSION build argument / .nvmrc / .node-version / package.json engines',
  'requirements.txt / pyproject.toml',
  'go.mod',
  'index.html at the app root',
] as const

function failure(
  code: AppBuildError['code'],
  message: string,
  checked: readonly string[] = CHECKED_INPUTS
): AppBuildPlanResult {
  return { ok: false, error: { code, message, checked } }
}

function strategyOf(settings: AppBuildSettings): AppBuildStrategyPreference {
  const value = settings.strategy ?? 'auto'
  if (value === 'auto' || value === 'dockerfile' || value === 'generated') return value
  throw new Error(`Unsupported build strategy: ${String(value)}`)
}

/**
 * Resolve one build strategy, render a Dockerfile when needed, and report the
 * exact evidence used. This is the single entry point for plane, console and
 * runner callers.
 *
 * A configured Dockerfile always wins under `auto`. Pinning `dockerfile` never
 * falls back, and pinning `generated` never silently uses a Dockerfile.
 */
export async function planAppBuild(
  context: AppDetectionContext,
  settings: AppBuildSettings = {}
): Promise<AppBuildPlanResult> {
  const files = normalizeAppFiles(context.files)

  const dockerfile = parseDockerfilePath(settings.dockerfilePath)
  if (!dockerfile.ok) return failure('DOCKERFILE_PATH_INVALID', dockerfile.message)

  let preference: AppBuildStrategyPreference
  try {
    preference = strategyOf(settings)
  } catch (error) {
    return failure(
      'OVERRIDES_INVALID',
      error instanceof Error ? error.message : 'Unsupported build strategy'
    )
  }

  const hasDockerfile = files.includes(dockerfile.value)
  const dockerfileEvidence = [`Dockerfile found at ./${dockerfile.value}`]

  if (preference === 'dockerfile' || (preference === 'auto' && hasDockerfile)) {
    if (!hasDockerfile)
      return failure(
        'DOCKERFILE_MISSING',
        `The build strategy is pinned to dockerfile, but ./${dockerfile.value} does not exist. Add the file or switch the strategy to generated.`,
        [`Dockerfile at ./${dockerfile.value}`, 'app build strategy setting (pinned to dockerfile)']
      )
    return {
      ok: true,
      plan: {
        strategy: 'dockerfile',
        strategyVersion: DOCKERFILE_STRATEGY_VERSION,
        dockerfilePath: dockerfile.value,
        dockerfile: null,
        dockerignore: null,
        dockerignorePath: '.dockerignore',
        templateId: null,
        detection: null,
        evidence: dockerfileEvidence,
        port: null,
        baseImages: [],
      },
    }
  }

  const overrides = validateOverrides(settings.overrides ?? null)
  if (!overrides.ok) return failure('OVERRIDES_INVALID', overrides.message)
  const buildArgs = validateBuildArgs(settings.buildArgs)
  if (!buildArgs.ok) return failure('OVERRIDES_INVALID', buildArgs.message)

  // `NODE_VERSION` is the conventional build-time variable for choosing Node
  // (other platforms read it too). It is a public build argument, so it is
  // never confused with the app's runtime environment. An unusable value fails
  // the plan instead of silently falling back to the repository or default.
  const nodeVersionArg = buildArgs.value.NODE_VERSION
  let nodeVersion: string | null = null
  if (nodeVersionArg !== undefined) {
    nodeVersion = parseNodeVersionBuildArg(nodeVersionArg)
    if (!nodeVersion)
      return failure(
        'OVERRIDES_INVALID',
        `NODE_VERSION build argument ${JSON.stringify(nodeVersionArg)} does not name a supported Node major (${NODE_BASE_IMAGE_VERSIONS.join(', ')}).`,
        ['NODE_VERSION build argument']
      )
  }

  const detection = await detectAppWithFramework(context, overrides.value.framework, {
    nodeVersion,
  })
  if (!detection.framework)
    return failure(
      'NO_FRAMEWORK_DETECTED',
      `No Dockerfile exists at ./${dockerfile.value} and no supported framework was detected. Add a Dockerfile, choose a framework in the app build settings, or add one of the checked manifests.`
    )

  let rendered
  try {
    rendered = renderAppDockerfile(detection, overrides.value, buildArgs.value)
  } catch (error) {
    return failure(
      'OVERRIDES_INVALID',
      error instanceof Error ? error.message : 'Could not render the generated Dockerfile'
    )
  }

  return {
    ok: true,
    plan: {
      strategy: 'generated',
      strategyVersion: APP_BUILD_STRATEGY_VERSION,
      dockerfilePath: dockerfile.value,
      dockerfile: rendered.dockerfile,
      dockerignore: resolveAppDockerignore(files),
      dockerignorePath: '.dockerignore',
      templateId: rendered.templateId,
      detection,
      evidence: detection.evidence,
      port: rendered.port,
      baseImages: rendered.baseImages,
    },
  }
}

/** Alias for callers that name the step after the issue's strategy resolution. */
export const resolveBuildStrategy = planAppBuild
