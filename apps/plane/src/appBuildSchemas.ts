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

const framework = z.enum([...SUPPORTED_FRAMEWORKS] as [string, ...string[]])
const packageManager = z.enum([...SUPPORTED_PACKAGE_MANAGERS] as [string, ...string[]])
const strategy = z.enum(['dockerfile', 'generated'])
const outputMode = z.enum(['standalone', 'server', 'node', 'static'])
const errorCode = z.enum([...APP_BUILD_ERROR_CODES] as [string, ...string[]])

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
