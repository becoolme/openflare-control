/**
 * Detection and generated-Dockerfile contract for OpenFlare apps.
 *
 * The detector is a pure function: it receives a relative file list plus a
 * bounded read callback and never touches the filesystem, Git provider API or
 * process environment itself. Plane, console and build runners can therefore
 * run the same code and compare their results.
 */

export const APP_BUILD_TEMPLATE_VERSION = 1
export const APP_BUILD_STRATEGY_VERSION = `generated-v${APP_BUILD_TEMPLATE_VERSION}`

export const SUPPORTED_FRAMEWORKS = [
  'nuxt',
  'next',
  'sveltekit',
  'astro',
  'vite-spa',
  'cra',
  'angular',
  'node',
  'python',
  'go',
  'static',
] as const

export type AppFramework = (typeof SUPPORTED_FRAMEWORKS)[number]

export const SUPPORTED_PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn'] as const

export type AppPackageManager = (typeof SUPPORTED_PACKAGE_MANAGERS)[number]

export type AppConfidence = 'high' | 'low'

/** One build resolves to exactly one of these. */
export type AppBuildStrategy = 'dockerfile' | 'generated'

/** The app can pin the strategy so adding a Dockerfile later is an explicit act. */
export type AppBuildStrategyPreference = 'auto' | AppBuildStrategy

/** How the generated image runs the built app. */
export type AppOutputMode = 'standalone' | 'server' | 'node' | 'static'

export interface AppDetectionContext {
  /**
   * Files relative to the configured app root directory, using `/` separators.
   * Entries may be files or directories; callers do not have to normalize
   * them first.
   */
  readonly files: readonly string[]
  /** Read one allowlisted file. Returns `null` when it does not exist. */
  readonly read: (path: string) => Promise<string | null>
}

export interface AppBuildDetection {
  readonly framework: AppFramework | null
  readonly confidence: AppConfidence
  readonly evidence: readonly string[]
  readonly packageManager: AppPackageManager | null
  readonly packageManagerVersion: string | null
  /** Node, Python or Go runtime version selected for the generated image. */
  readonly runtimeVersion: string | null
  readonly install: string | null
  readonly build: string | null
  readonly start: string | null
  readonly outputDir: string | null
  readonly port: number | null
  readonly templateId: string | null
  readonly outputMode: AppOutputMode | null
  readonly lockfile: string | null
  /** Package manifests that must be copied before installing dependencies. */
  readonly manifestFiles: readonly string[]
  readonly hasPublicDir: boolean
}

/** Explicit app source settings. An empty value means "use detection". */
export interface AppBuildOverrides {
  readonly framework?: AppFramework | null
  readonly install?: string | null
  readonly build?: string | null
  readonly start?: string | null
  readonly outputDir?: string | null
  readonly port?: number | null
  readonly runtimeVersion?: string | null
}

export interface AppBuildSettings {
  readonly strategy?: AppBuildStrategyPreference | null
  /** Relative to the app root. Defaults to `Dockerfile`. */
  readonly dockerfilePath?: string | null
  readonly overrides?: AppBuildOverrides | null
  /** Public build arguments. They are declared in builder stages only. */
  readonly buildArgs?: Readonly<Record<string, string>> | null
}

/** One base image pinned to an immutable registry digest. */
export interface AppBaseImagePin {
  /** Normalized `repository:tag` reference without a digest. */
  readonly image: string
  /** Registry manifest-list digest (`sha256:<64 hex>`). */
  readonly digest: string
}

export interface AppBuildPlan {
  readonly strategy: AppBuildStrategy
  readonly strategyVersion: string
  readonly dockerfilePath: string
  /**
   * Rendered Dockerfile for the `generated` strategy. `null` for the
   * `dockerfile` strategy, where the builder reads `dockerfilePath`.
   */
  readonly dockerfile: string | null
  /** Default ignore file to write, or `null` when the repository has one. */
  readonly dockerignore: string | null
  readonly dockerignorePath: string
  readonly templateId: string | null
  readonly detection: AppBuildDetection | null
  readonly evidence: readonly string[]
  readonly port: number | null
  /**
   * Base images pinned into a generated Dockerfile. Empty for the `dockerfile`
   * strategy, whose image references are owned by the repository.
   */
  readonly baseImages: readonly AppBaseImagePin[]
}

export const APP_BUILD_ERROR_CODES = [
  'DOCKERFILE_MISSING',
  'DOCKERFILE_PATH_INVALID',
  'NO_FRAMEWORK_DETECTED',
  'OVERRIDES_INVALID',
] as const

export type AppBuildErrorCode = (typeof APP_BUILD_ERROR_CODES)[number]

export interface AppBuildError {
  readonly code: AppBuildErrorCode
  readonly message: string
  /** Inputs that were considered, so the console can show what was checked. */
  readonly checked: readonly string[]
}

export type AppBuildPlanResult =
  | { readonly ok: true; readonly plan: AppBuildPlan }
  | { readonly ok: false; readonly error: AppBuildError }

/** Alias matching the detector contract name. */
export type Detection = AppBuildDetection

export interface RenderedAppDockerfile {
  readonly templateId: string
  readonly dockerfile: string
  readonly framework: AppFramework
  readonly port: number
  readonly outputMode: AppOutputMode
  /** Base images pinned into the rendered Dockerfile, in first-use order. */
  readonly baseImages: readonly AppBaseImagePin[]
}
