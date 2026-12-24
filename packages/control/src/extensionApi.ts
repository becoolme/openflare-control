/**
 * Extension API v1 contract.
 *
 * An extension is an out-of-process controller that registers with the plane,
 * receives scoped credentials and optional configuration, watches plane events
 * and exposes optional features through the feature registry. The plane never
 * loads extension code: this module is the shared wire contract, published so
 * extensions can depend on `openflare-control` instead of importing plane
 * internals.
 */
import { z } from 'zod'
import { OfControlError } from './errors.js'

export const EXTENSION_API_VERSION = 'v1' as const
export const EXTENSION_API_SUPPORTED = ['v1'] as const
export const EXTENSION_HEARTBEAT_INTERVAL_MS = 30_000
export const EXTENSION_OFFLINE_AFTER_MS = 90_000

export const EXTENSION_STATUSES = ['healthy', 'degraded', 'unhealthy', 'offline'] as const
export type ExtensionStatus = (typeof EXTENSION_STATUSES)[number]
export const EXTENSION_REPORTED_STATUSES = ['healthy', 'degraded', 'unhealthy'] as const
export type ExtensionReportedStatus = (typeof EXTENSION_REPORTED_STATUSES)[number]

/** Lowercase slug shared by extension ids and extension-declared feature ids. */
export const EXTENSION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/
export const extensionIdSchema = z
  .string()
  .regex(EXTENSION_ID_PATTERN, 'must be a lowercase slug (a-z, 0-9, -)')

/** Major-version token such as `v1`; the plane checks support separately so an
 * unsupported version is a typed 409 rather than a generic validation error. */
export const extensionApiVersionSchema = z.string().regex(/^v[1-9][0-9]{0,3}$/)

export function extensionApiSupported(version: string): boolean {
  return (EXTENSION_API_SUPPORTED as readonly string[]).includes(version)
}

const extensionFeatureDeclaration = z.strictObject({
  id: extensionIdSchema,
  displayName: z.string().min(1).max(80),
  description: z.string().min(1).max(280).optional(),
  /** Extensions start in beta or labs; the installation default is always off. */
  stage: z.enum(['beta', 'labs']).default('labs'),
})

const relativeAbsolutePath = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^\/(?!\/)[A-Za-z0-9._~/-]*$/, 'must be an absolute path without a host')
    .refine(
      (value) => !value.split('/').some((segment) => segment === '.' || segment === '..'),
      'must not contain relative path segments'
    )

const extensionNavItem = z.strictObject({
  label: z.string().min(1).max(40),
  /** Path below the console's extension slot, for example `/ext/hello`. */
  path: relativeAbsolutePath(200),
})

const extensionUiBasePath = relativeAbsolutePath(120)

/** Strict v1 manifest. Unknown keys are rejected so a typo never silently
 * disappears; new fields require a manifest version change. */
export const extensionManifestV1 = z
  .strictObject({
    features: z.array(extensionFeatureDeclaration).max(16).default([]),
    navItems: z.array(extensionNavItem).max(16).default([]),
    uiBasePath: extensionUiBasePath.default('/'),
  })
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>()
    manifest.features.forEach((feature, index) => {
      if (seen.has(feature.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['features', index, 'id'],
          message: `duplicate feature id ${feature.id}`,
        })
      }
      seen.add(feature.id)
    })
  })

export type ExtensionManifestV1 = z.output<typeof extensionManifestV1>

/** Request body for `POST /api/internal/extensions/register`. `manifest` is
 * validated with {@link extensionManifestV1} after the API version check. */
export const extensionRegisterBody = z.strictObject({
  id: extensionIdSchema,
  displayName: z.string().min(1).max(80),
  version: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[0-9A-Za-z][0-9A-Za-z.+_-]*$/),
  extensionApi: extensionApiVersionSchema,
  manifest: z.unknown(),
})
export type ExtensionRegisterBody = z.output<typeof extensionRegisterBody>

/** Request body for `POST /api/internal/extensions/heartbeat`. */
export const extensionHeartbeatBody = z.strictObject({
  status: z.enum(EXTENSION_REPORTED_STATUSES).default('healthy'),
  statusReason: z.string().max(500).optional(),
})
export type ExtensionHeartbeatBody = z.output<typeof extensionHeartbeatBody>

/** Body for `PUT /api/v1/system/extensions/:id/config`. Configuration is an
 * opaque JSON object owned by the extension and never interpreted by the plane. */
export const extensionConfigInput = z.strictObject({
  config: z.record(z.string(), z.unknown()),
})
export type ExtensionConfigInput = z.output<typeof extensionConfigInput>

/** Query for `GET /api/internal/extensions/events`. */
export const extensionEventsQuery = z.strictObject({
  cursor: z
    .string()
    .regex(/^[0-9]{1,19}$/)
    .optional(),
  limit: z
    .string()
    .regex(/^[0-9]{1,3}$/)
    .optional(),
})
export type ExtensionEventsQuery = z.output<typeof extensionEventsQuery>

export const extensionViewSchema = z.strictObject({
  id: z.string(),
  displayName: z.string(),
  version: z.string(),
  extensionApi: z.string(),
  manifest: extensionManifestV1,
  status: z.enum(EXTENSION_STATUSES),
  statusReason: z.string().nullable(),
  registeredAt: z.string(),
  lastSeenAt: z.string(),
})
export type ExtensionView = z.output<typeof extensionViewSchema>

export const extensionListSchema = z.strictObject({
  extensions: z.array(extensionViewSchema),
})
export type ExtensionList = z.output<typeof extensionListSchema>
export const extensionRegistrationResultSchema = z.strictObject({
  extension: extensionViewSchema,
  heartbeatIntervalMs: z.number().int(),
  offlineAfterMs: z.number().int(),
})
export type ExtensionRegistrationResult = z.output<typeof extensionRegistrationResultSchema>
export const extensionConfigResultSchema = z.strictObject({
  config: z.record(z.string(), z.unknown()),
})
export type ExtensionConfigResult = z.output<typeof extensionConfigResultSchema>
export const extensionConfigUpdateResultSchema = z.strictObject({
  updatedAt: z.string(),
})
export type ExtensionConfigUpdateResult = z.output<typeof extensionConfigUpdateResultSchema>
export const extensionEventSchema = z.strictObject({
  cursor: z.string(),
  type: z.string(),
  occurredAt: z.string(),
  teamId: z.string().nullable(),
  actor: z.strictObject({ kind: z.string(), id: z.string() }),
  resource: z.strictObject({ kind: z.string(), id: z.string() }),
  outcome: z.string(),
  details: z.record(z.string(), z.unknown()),
})
export type ExtensionEvent = z.output<typeof extensionEventSchema>
export const extensionEventPageSchema = z.strictObject({
  events: z.array(extensionEventSchema),
  cursor: z.string(),
})
export type ExtensionEventPage = z.output<typeof extensionEventPageSchema>

/** 409 `OF_EXTENSION_API_UNSUPPORTED`; `responseFields.details.supported`
 * carries the accepted API version range so a controller can explain the
 * mismatch without parsing the message. */
export class ExtensionApiUnsupportedError extends OfControlError {
  readonly extensionApi: string

  constructor(extensionApi: string) {
    super(409, `Extension API ${extensionApi} is not supported`, 'OF_EXTENSION_API_UNSUPPORTED')
    this.name = 'ExtensionApiUnsupportedError'
    this.extensionApi = extensionApi
  }

  get responseFields(): { details: { supported: string[]; extensionApi: string } } {
    return {
      details: {
        supported: [...EXTENSION_API_SUPPORTED],
        extensionApi: this.extensionApi,
      },
    }
  }
}
