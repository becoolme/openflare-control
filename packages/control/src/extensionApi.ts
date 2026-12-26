/**
 * Extension API v1: the wire contract between the plane and out-of-process
 * extensions.
 *
 * The plane validates `/api/internal/extensions/*` requests with these exact
 * schemas, and extensions import the same module for their request and
 * response types, so the two sides cannot drift. Everything here is part of
 * `extensionApi: 1`; a change that rejects a payload v1 accepted, or removes
 * a response field, needs a new major.
 */
import { z } from 'zod'
import {
  OF_EXTENSION_FEATURE_STAGES,
  OF_EXTENSION_STATUSES,
  type OfExtensionStatus,
  type OfFeatureExtensionState,
  type OfFeatureStage,
  type OfFeatureUnavailableReason,
} from './features.js'

/** The extension protocol major described by this module. */
export const OF_EXTENSION_API_V1 = 1

/** A registered extension with no heartbeat for this long reads as offline. */
export const OF_EXTENSION_OFFLINE_AFTER_MS = 90_000

/** Extension ids are lowercase slugs; credentials are bound to one id. */
export const ofExtensionIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'extension id must be a lowercase slug')

/** A manifest feature id is either its local name or the fully namespaced
 * `ext.<extensionId>.<name>` form; the plane normalizes it to one registry id. */
export const ofExtensionFeatureIdSchema = z
  .string()
  .min(1)
  .max(150)
  .regex(
    /^(?:ext\.[a-z0-9][a-z0-9-]*\.)?[a-z0-9][a-z0-9-]*$/,
    'feature id must be a lowercase slug or ext.<extensionId>.<name>'
  )

export const ofExtensionPathSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^\/[A-Za-z0-9._~/-]*$/, 'path must be an absolute URL path')
  .refine((value) => !value.includes('//') && !value.split('/').includes('..'), {
    message: 'path must not contain empty or parent-directory segments',
  })

/** Console route templates may use vue-router parameters and a trailing
 * catch-all segment, while remaining absolute paths without `..` segments. */
export const ofExtensionConsoleRouteSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^\/[A-Za-z0-9._~:*-]+(?:\/[A-Za-z0-9._~:*-]+)*\/?$/,
    'route must be an absolute path template'
  )
  .refine((value) => !value.includes('//') && !value.split('/').includes('..'), {
    message: 'path must not contain empty or parent-directory segments',
  })

/** Internal origin (plus optional path prefix) the console proxies
 * `/ext/<extensionId>/*` to. The shape check here is shared; the plane also
 * rejects credentials, public IP literals and metadata hosts, and the console
 * re-checks every DNS answer at connect time. The plane never returns this
 * value to the extension's own credential or to members. */
export const ofExtensionUiBaseUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^https?:\/\/[^\s?#]+$/, 'baseUrl must be an http(s) URL without query or fragment')

export const ofLocaleTagSchema = z
  .string()
  .regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/, 'locale must be a language tag')

export function ofLocalizedTextSchema(maxLength: number) {
  return z
    .record(ofLocaleTagSchema, z.string().min(1).max(maxLength))
    .refine((value) => Object.keys(value).length > 0 && Object.keys(value).length <= 20, {
      message: 'localized text must have between 1 and 20 locales',
    })
}

/** v1 manifest. The object is strict at every level: adding a field is a
 * new extension manifest version, not something the plane silently drops. */
export const ofExtensionManifestInput = z
  .object({
    features: z
      .array(
        z
          .object({
            id: ofExtensionFeatureIdSchema,
            stage: z.enum(OF_EXTENSION_FEATURE_STAGES),
            name: ofLocalizedTextSchema(80),
            description: ofLocalizedTextSchema(500),
            navItems: z.array(ofExtensionIdSchema).max(100).default([]),
            consoleRoutes: z.array(ofExtensionConsoleRouteSchema).max(100).default([]),
          })
          .strict()
      )
      .max(100)
      .default([]),
    navItems: z
      .array(
        z
          .object({
            id: ofExtensionIdSchema,
            label: z.string().min(1).max(80),
            path: ofExtensionPathSchema,
            icon: z.string().min(1).max(80).optional(),
          })
          .strict()
      )
      .max(100)
      .default([]),
    ui: z
      .object({
        basePath: ofExtensionPathSchema,
        baseUrl: ofExtensionUiBaseUrlSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

/** `POST /api/internal/extensions/register` body. */
export const ofExtensionRegisterInput = z
  .object({
    id: ofExtensionIdSchema,
    displayName: z.string().min(1).max(120),
    version: z.string().min(1).max(80),
    extensionApi: z.number().int().min(0),
    manifest: ofExtensionManifestInput,
  })
  .strict()

/** `POST /api/internal/extensions/heartbeat` body. */
export const ofExtensionHeartbeatInput = z
  .object({
    status: z.enum(OF_EXTENSION_STATUSES),
    statusReason: z.string().max(500).nullable().optional(),
  })
  .strict()

/** Manifest as sent by an extension (defaults may be omitted). */
export type OfExtensionManifestV1 = z.input<typeof ofExtensionManifestInput>
/** Manifest as stored and returned by the plane (defaults filled in). */
export type OfExtensionManifestV1Stored = z.output<typeof ofExtensionManifestInput>
export type OfExtensionRegisterV1Request = z.input<typeof ofExtensionRegisterInput>
export type OfExtensionHeartbeatV1Request = z.input<typeof ofExtensionHeartbeatInput>

/** JSON Schema (draft 2020-12) of the v1 register body, manifest included,
 * for extensions written in languages that cannot import the zod schemas.
 * Locale-count limits on localized text are refinements and are enforced
 * only by the plane. */
export function ofExtensionRegisterV1JsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(ofExtensionRegisterInput, { io: 'input' }) as Record<string, unknown>
}

/** One registered extension as the plane reports it. `status` reads
 * `offline` once `lastSeenAt` is older than {@link OF_EXTENSION_OFFLINE_AFTER_MS}. */
export interface OfExtensionV1 {
  readonly id: string
  readonly displayName: string
  readonly version: string
  readonly extensionApi: number
  readonly manifest: OfExtensionManifestV1Stored
  readonly status: OfExtensionStatus
  readonly statusReason: string | null
  readonly registeredAt: string
  readonly lastSeenAt: string | null
  /** Newest heartbeat report; null until the extension reports health.
   *  Registration refreshes `lastSeenAt` but does not advance this. */
  readonly lastHeartbeatAt: string | null
}

/** `data` of a successful register call. */
export interface OfExtensionRegisterV1Result {
  readonly installationId: string
  readonly extensionApi: number
  readonly extension: OfExtensionV1
}

/** `data` of a successful heartbeat call. */
export interface OfExtensionHeartbeatV1Result {
  readonly extension: OfExtensionV1
}

/** One of the extension's own features, as resolved by the plane. */
export interface OfExtensionFeatureStatusV1 {
  /** Registry id, always `ext.<extensionId>.<name>`. */
  readonly id: string
  readonly status: 'on' | 'off' | 'unavailable'
  readonly reason?: OfFeatureUnavailableReason | { readonly code: 'instance_off' }
  readonly overridden: boolean
  readonly default: boolean
  readonly stage: OfFeatureStage
  readonly revision: number
  readonly extension?: OfFeatureExtensionState
}

/** `data` of `GET /api/internal/extensions/features`. */
export interface OfExtensionFeaturesV1Result {
  readonly features: readonly OfExtensionFeatureStatusV1[]
}

/** One configuration value, decrypted for the owning extension only. */
export interface OfExtensionConfigValueV1 {
  readonly key: string
  readonly valueBase64: string
  readonly contentType: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly revision: number
  readonly updatedAt: string
}

/** `data` of `GET /api/internal/extensions/config`. */
export interface OfExtensionConfigV1Result {
  readonly extensionId: string
  readonly configs: readonly OfExtensionConfigValueV1[]
}

/** Error envelope shared by every plane endpoint. */
export interface OfExtensionErrorEnvelope {
  readonly data: null
  readonly error: {
    readonly code: string
    readonly message: string
    readonly details?: { readonly supportedRange?: { minMajor: number; maxMajor: number } }
  }
  readonly errorId?: string
}

/** Stable error codes an extension may branch on. */
export const OF_EXTENSION_API_ERROR_CODES = [
  'OF_EXTENSION_API_UNSUPPORTED',
  'OF_EXTENSION_MANIFEST_INVALID',
  'OF_EXTENSION_NOT_FOUND',
  'OF_EXTENSION_CONFIG_FORBIDDEN',
  'OF_EXTENSION_CONFIG_UNAVAILABLE',
  'OF_FEATURES_UNAVAILABLE',
] as const
export type OfExtensionApiErrorCode = (typeof OF_EXTENSION_API_ERROR_CODES)[number]
