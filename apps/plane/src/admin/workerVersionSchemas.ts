import { z } from 'zod'
import {
  OF_MAX_JSON_BINDING_DEPTH,
  checkOfJsonBindingValue,
  type OfJsonBindingIssue,
  OF_MAX_WORKER_ENV_VALUE_BYTES,
  validAssetsBasePath,
  workerDoClassNameSchema,
} from 'openflare-control'
import { bindingsSchema } from './bindingSchema.js'
import { digest, key, quotas } from './context.js'
import { MAX_SOURCE_MAP_BYTES } from '../sourceMaps.js'

export const sourceMapInput = z
  .object({
    text: z.string().min(1).max(MAX_SOURCE_MAP_BYTES),
  })
  .strict()

export const versionBody = z
  .object({
    versionId: z.string().min(1).max(128),
    bundleSha256: digest,
    bundleBytes: z.number().int().min(0).optional(),
    mainModule: z.string().min(1).max(255).default('index.js'),
    modules: z.array(z.unknown()).default([]),
    compatibilityDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .default('2025-01-01'),
    compatibilityFlags: z.array(z.string().max(64)).default([]),
    crons: z.array(z.object({ scheduleId: z.string(), expression: z.string() })).default([]),
    quotas: quotas.optional(),
    // CF `vars` may carry strings or JSON values. Strings stay in the
    // worker-level var table; non-strings become version-scoped `jsonVars`
    // (rendered as `{"type":"json"}` bindings by computeDesired).
    vars: z
      .record(
        key,
        z.union([
          z
            .string()
            // String vars land in the Postgres `plane_vars` text column,
            // which cannot store NUL — reject it here, not as a 500 at insert.
            .refine((value) => !value.includes('\u0000'), 'NUL characters are not allowed')
            .refine(
              (value) => Buffer.byteLength(value, 'utf8') <= OF_MAX_WORKER_ENV_VALUE_BYTES,
              `value exceeds ${OF_MAX_WORKER_ENV_VALUE_BYTES} UTF-8 bytes`
            ),
          z.number().finite(),
          z.boolean(),
          z.null(),
          z.array(z.unknown()),
          z.record(z.string(), z.unknown()),
        ])
      )
      .default({}),
    keepVars: z.boolean().optional(),
    expectedVarsRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    bindings: bindingsSchema,
    observability: z
      .object({
        enabled: z.boolean(),
        logsEnabled: z.boolean(),
        invocationLogs: z.boolean(),
        headSamplingRatePpm: z.number().int().min(0).max(1_000_000),
        // Opt-in masked request body capture (`logs.requestBody`): off by
        // default. The field names match the runtime wire fields
        // (`ObservabilityDesired.requestBodyCapture` etc.); absent means
        // the runtime defaults (off, 8 KiB bound, contact masking on).
        requestBodyCapture: z.boolean().optional(),
        requestBodyMaxBytes: z.number().int().min(1).max(16_384).nullable().optional(),
        requestBodyMaskContact: z.boolean().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    // Workers Cache (`[cache]`): entrypoint response cache. `enabled` is the
    // master switch; key shaping mirrors computeDesired's bounds (names
    // 1..256 chars, sorted+deduped at the snapshot boundary).
    cache: z
      .object({
        enabled: z.boolean(),
        crossVersionCache: z.boolean().default(false),
        key: z
          .object({
            includeQuery: z.array(z.string().min(1).max(256)).max(64).nullable().optional(),
            excludeQuery: z.array(z.string().min(1).max(256)).max(64).nullable().optional(),
          })
          .strict()
          .nullable()
          .optional(),
      })
      .strict()
      .nullable()
      .optional(),
    // CF deploy `--tag`: user label exposed through versionMetadata.
    // Bounded because it becomes part of the immutable version record.
    tag: z.string().max(128).optional(),
    changeNote: z.string().trim().max(512).optional(),
    // CF `[version_metadata]`: env binding name for `{id, tag, timestamp}`.
    versionMetadata: key.nullable().optional(),
    // Tail consumers are resolved worker ids (`team:name`), same team/cell.
    // The worker segment follows the canonical worker-name rule (no `--`, no
    // leading/trailing hyphen, at most 63 chars; see context.ts).
    tailConsumers: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}:(?=.{1,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/))
      .max(16)
      .optional(),
    streamingTailConsumers: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}:(?=.{1,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/))
      .max(16)
      .optional(),
    queueConsumers: z
      .array(
        z
          .object({
            queueId: z.string().regex(/^[a-z0-9]{26}$/),
            queueName: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
            maxBatchSize: z.number().int().min(1).max(100).nullable().optional(),
            maxBatchTimeoutMs: z
              .number()
              .int()
              .min(0)
              .max(60_000)
              .refine((v) => v % 1000 === 0, 'maxBatchTimeoutMs must be whole seconds')
              .nullable()
              .optional(),
            maxRetries: z.number().int().min(0).max(100).nullable().optional(),
            retryDelaySeconds: z.number().int().min(0).max(86_400).nullable().optional(),
            deadLetterQueueId: z
              .string()
              .regex(/^[a-z0-9]{26}$/)
              .nullable()
              .optional(),
            maxConcurrency: z.number().int().min(1).max(1000).nullable().optional(),
          })
          .strict()
      )
      .max(100)
      .optional(),
    assetsRouting: z.enum(['ASSETS_FIRST', 'WORKER_FIRST']).nullable().optional(),
    assetsRunWorkerFirst: z.array(z.string()).optional(),
    assetsBasePath: z.string().max(1024).refine(validAssetsBasePath).nullable().optional(),
    // One INSERT per entry inside the deploy transaction, so the array is
    // capped like the equivalent durableObjectClasses declarations.
    exportedClassNames: z.array(workerDoClassNameSchema).max(64).optional(),
    // Additive Durable Object declarations for this worker. Deploy may
    // create missing classes, but never rewrites an existing storage key or
    // flips the storage surface of a class already declared plane-side.
    durableObjectClasses: z
      .array(
        z
          .object({
            className: workerDoClassNameSchema,
            enableSql: z.boolean(),
          })
          .strict()
      )
      .max(64)
      .optional(),
    // M2.2: container-enabled DO classes. Shape is checked here; the full
    // invariants (digest-pinned images, declared SQLite class, ceilings) run
    // through the same normalizer publication uses, after DO classes exist.
    containers: z
      .array(
        z
          .object({
            className: workerDoClassNameSchema,
            schedulingPolicy: z.enum(['default', 'durable_object']),
            instance: z
              .object({
                vcpuMicros: z.number().int(),
                memoryMib: z.number().int(),
                diskMb: z.number().int(),
              })
              .strict()
              .optional(),
            maxInstances: z.number().int().optional(),
            imageName: z.string().max(512).optional(),
            imageCredentialRef: z.string().max(128).optional(),
            namedImages: z
              .array(
                z
                  .object({
                    name: z.string().max(128),
                    image: z.string().max(512),
                    credentialRef: z.string().max(128).optional(),
                  })
                  .strict()
              )
              .max(100)
              .optional(),
          })
          .strict()
      )
      .max(32)
      .optional(),
    // Optional source map artifact for the uploaded bundle. It is stored
    // privately with the bundle and used only to remap exception stack traces
    // at log ingest; it is never served through worker ingress.
    sourceMap: sourceMapInput.nullable().optional(),
  })
  .strict()

const moduleName = z.string().min(1).max(255)
const moduleSource = z.union([
  z
    .object({
      name: moduleName,
      type: z.enum(['esModule', 'commonJs']).default('esModule'),
      text: z.string().min(1),
    })
    .strict(),
  z.object({ name: moduleName, type: z.enum(['json', 'text']), text: z.string() }).strict(),
  z.object({ name: moduleName, type: z.enum(['data', 'wasm']), dataBase64: z.string() }).strict(),
])
export const editorLimit = 10 * 1024 * 1024
export const baseVersionSchema = z.string().min(1).max(128).nullable()
export const configFields = [
  'compatibilityDate',
  'compatibilityFlags',
  'bindings',
  'crons',
  'quotas',
  'queueConsumers',
  'tailConsumers',
  'streamingTailConsumers',
  'tag',
  'versionMetadata',
  'observability',
  'cache',
  'assetsRouting',
  'assetsRunWorkerFirst',
  'assetsBasePath',
  'exportedClassNames',
  'containers',
] as const

const jsonIssueMessage: Record<OfJsonBindingIssue, string> = {
  'not-json': 'Use a valid binding name and a non-string JSON value',
  'non-finite': 'JSON numbers must be finite',
  'too-deep': `JSON value nests deeper than ${OF_MAX_JSON_BINDING_DEPTH} levels`,
  'lone-surrogate': 'JSON strings and keys must be well-formed UTF-16 (no lone surrogates)',
  'too-large': 'JSON value exceeds 16 KiB',
}

// Validate without rebuilding the object: JSON binding names and nested property
// names (including "__proto__") are data, and must survive a configuration edit.
export const jsonVariableMap = z
  .custom<Record<string, VersionBody['vars'][string]>>(
    (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
    'JSON variables must be an object'
  )
  .superRefine((values, ctx) => {
    for (const [name, value] of Object.entries(values)) {
      if (!key.safeParse(name).success) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: 'Use a valid binding name and a non-string JSON value',
        })
        continue
      }
      if (typeof value === 'string') {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message:
            'String values are text variables, not JSON variables: ' +
            'use PUT .../vars/{key} for string values',
        })
        continue
      }
      const checked = checkOfJsonBindingValue(value)
      if (!checked.ok)
        ctx.addIssue({ code: 'custom', path: [name], message: jsonIssueMessage[checked.issue] })
    }
  })

export const deploySourceBody = versionBody
  .omit({ bundleSha256: true, bundleBytes: true, modules: true, versionId: true, mainModule: true })
  .extend({
    versionId: z.string().min(1).max(128).optional(),
    // No static default: the entrypoint is inferred from the modules
    // themselves (main.js → index.js → sole/first module), so a browser
    // client that only pastes source can never produce a bundle whose
    // mainModule points at a module that does not exist.
    mainModule: z.string().min(1).max(255).optional(),
    modules: z.array(moduleSource).min(1).max(64),
    activate: z.boolean().default(true),
    publish: z.boolean().default(true),
  })
  .strict()

/**
 * Wire shape of `POST .../workers/:name/deploy-source`. The handler strips
 * `baseVersionId`/`jsonVars`, inherits omitted configuration fields from the
 * base version (or the `deploySourceBody` defaults), then validates the
 * merged body with `deploySourceBody`; this schema is that merged-body schema
 * plus the two selector fields, in the exact shapes the handler parses them
 * (`baseVersionSchema` and `jsonVariableMap`). `jsonVars` additionally
 * requires `baseVersionId` and cannot be combined with `vars` — handler-level
 * checks that a per-field schema cannot express.
 */
export const deploySourceInput = deploySourceBody
  .extend({
    baseVersionId: baseVersionSchema.optional(),
    jsonVars: jsonVariableMap.optional(),
  })
  .strict()

export const deployBody = versionBody.extend({
  activate: z.boolean().default(true),
  publish: z.boolean().default(false),
})

export type VersionBody = z.output<typeof versionBody>
