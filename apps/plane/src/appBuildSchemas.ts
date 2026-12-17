/**
 * Wire schemas for the detection preview. They mirror the public
 * `openflare-app-build` result so the OpenAPI document and console types
 * describe exactly what the endpoint returns.
 */
import { z } from 'zod'
import {
  APP_BUILD_ERROR_CODES,
  SUPPORTED_FRAMEWORKS,
  SUPPORTED_PACKAGE_MANAGERS,
} from 'openflare-app-build'

export const appBuildFrameworkSchema = z.enum([...SUPPORTED_FRAMEWORKS] as [string, ...string[]])
const framework = appBuildFrameworkSchema
const packageManager = z.enum([...SUPPORTED_PACKAGE_MANAGERS] as [string, ...string[]])
const strategy = z.enum(['dockerfile', 'generated'])
const outputMode = z.enum(['standalone', 'server', 'node', 'static'])
const errorCode = z.enum([...APP_BUILD_ERROR_CODES] as [string, ...string[]])

/** The strategy an app source may request. `auto` leaves the resolution to the
 * build runner, which reports the resolved `dockerfile` or `generated` strategy
 * back through the image-build state endpoint. */
export const appBuildStrategyPreferenceSchema = z.enum(['auto', 'dockerfile', 'generated'])

/**
 * Explicit app-build overrides accepted on a deployment source. Field shapes
 * stay permissive here on purpose: the authoritative bounds are the
 * `openflare-app-build` validators (`validateOverrides`), which the enqueue
 * path runs and surfaces as `400 OF_BUILD_OVERRIDES_INVALID` with the
 * package's own message. `null` (or omission) means "use detection".
 */
export const appBuildOverridesSchema = z
  .object({
    framework: z
      .string()
      .nullable()
      .optional()
      .describe(
        `One of: ${SUPPORTED_FRAMEWORKS.join(', ')}. Unsupported values are rejected by the app-build validator.`
      ),
    install: z.string().nullable().optional(),
    build: z.string().nullable().optional(),
    start: z.string().nullable().optional(),
    outputDir: z.string().nullable().optional(),
    port: z.number().nullable().optional(),
    runtimeVersion: z.string().nullable().optional(),
  })
  .strict()
  .describe(
    'Framework and command overrides for a generated build. Empty means detected. Validated with the openflare-app-build validateOverrides rules.'
  )

export const appBuildBaseImageSchema = z
  .object({
    image: z.string().min(1).max(512),
    digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict()

export const appBuildDetectionSchema = z.looseObject({
  framework: framework.nullable(),
  confidence: z.enum(['high', 'low']),
  evidence: z.array(z.string()),
  packageManager: packageManager.nullable(),
  packageManagerVersion: z.string().nullable(),
  runtimeVersion: z.string().nullable(),
  install: z.string().nullable(),
  build: z.string().nullable(),
  start: z.string().nullable(),
  outputDir: z.string().nullable(),
  port: z.number().int().nullable(),
  templateId: z.string().nullable(),
  outputMode: outputMode.nullable(),
  lockfile: z.string().nullable(),
  manifestFiles: z.array(z.string()),
  hasPublicDir: z.boolean(),
})

export const appBuildPlanSchema = z.looseObject({
  strategy,
  strategyVersion: z.string(),
  dockerfilePath: z.string(),
  dockerfile: z.string().nullable(),
  dockerignore: z.string().nullable(),
  dockerignorePath: z.string(),
  templateId: z.string().nullable(),
  detection: appBuildDetectionSchema.nullable(),
  evidence: z.array(z.string()),
  port: z.number().int().nullable(),
  baseImages: z.array(appBuildBaseImageSchema),
})

export const appBuildPlanResultSchema = z.looseObject({
  ok: z.boolean(),
  plan: appBuildPlanSchema.optional(),
  error: z
    .looseObject({
      code: errorCode,
      message: z.string(),
      checked: z.array(z.string()),
    })
    .optional(),
})

export const gitDetectionPreviewResponse = z.looseObject({
  plan: appBuildPlanResultSchema,
  dockerfilePresent: z.boolean(),
  portHint: z.number().int().nullable(),
  portHintSource: z.enum(['detection', 'dockerfile']).nullable(),
  commitSha: z.string(),
})

export const uploadDetectionPreviewResponse = gitDetectionPreviewResponse.omit({
  commitSha: true,
})

/**
 * A Dockerfile path inside a build context (repository tree or upload): a
 * relative POSIX path, never absolute and never escaping the context root.
 */
export const containerDockerfilePath = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      !value.includes('\u0000') &&
      !value.startsWith('/') &&
      !/^[A-Za-z]:/.test(value) &&
      !value.split('/').includes('..'),
    'dockerfile must be a relative path inside the build context'
  )

const buildArgName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
const buildArgValue = z
  .string()
  .refine((value) => Buffer.byteLength(value) <= 4096, 'build argument value too large')
  .refine((value) => !value.includes('\u0000'), 'NUL in build argument value')

/** Public Dockerfile build arguments: bounded, and never secret values. */
export const containerBuildArgs = z
  .record(buildArgName, buildArgValue)
  .refine((value) => Object.keys(value).length <= 32, 'too many build arguments')
  .refine(
    (value) => Buffer.byteLength(JSON.stringify(value)) <= 65_536,
    'build arguments too large'
  )
