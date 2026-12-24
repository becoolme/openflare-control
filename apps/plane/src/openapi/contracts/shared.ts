import { named, revision } from '../schemaSupport.js'
import { z } from 'zod'

export const cloudflareTokenView = z.object({ id: z.string(), name: z.string() })
export const deleted = z.looseObject({ deleted: z.literal(true) })
export const deletedWithRevision = z.looseObject({ deleted: z.literal(true), revision })
export const statusUrl = z
  .string()
  .describe(
    'Relative URL to poll for the terminal result: `GET <statusUrl>?waitMs=<milliseconds>` (authenticated like the submitting request).'
  )
export const asyncOp = z.looseObject({
  opId: z.string(),
  channel: z.enum(['cell', 'd1']),
  statusUrl,
})
export const cellAsyncOp = z.looseObject({
  opId: z.string(),
  channel: z.literal('cell'),
  statusUrl,
})
export const purgePendingOp = z.looseObject({
  opId: z.string(),
  seq: z.number().int(),
  channel: z.literal('cell'),
  status: z.literal('PURGE_PENDING'),
  statusUrl,
})
export const teamQuery = z.object({
  teamId: z.string().optional().describe('Only return resources owned by this team.'),
})

/** Lenient millisecond window read as a string: non-numeric or out-of-range
 * values clamp into [1000, 30 days] instead of rejecting, default 24h. */
export const windowMsQuery = z
  .string()
  .max(32)
  .optional()
  .describe('Window length in milliseconds (clamped to 1s-30d, default 24h).')
export const workerIdQuery = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe('Restrict the read to one worker id.')
export const historyQuery = z
  .enum(['1h', '24h', '7d'])
  .optional()
  .describe('Presence switches the response to the resource history series of this period.')
export const opStatusQuery = z
  .string()
  .max(64)
  .optional()
  .describe('Filter to one operation status.')

export interface OperationContract {
  summary?: string
  description?: string
  /** Query parameters (all optional unless the schema says otherwise). */
  query?: z.ZodObject
  /** JSON request body, validated by the handler with exactly this schema. */
  body?: z.ZodType
  /** Non-JSON streaming request body. */
  rawBody?: { contentType: string; description?: string }
  /** The handler accepts an empty body (`readJsonOrEmpty`). */
  bodyOptional?: boolean
  /** The `data` member of the success envelope. Required unless `opaque` is set. */
  response?: z.ZodType
  /**
   * Opaque success payload instead of the JSON `{data}` envelope: a binary
   * download or attachment, a redirect with no response body, or a raw
   * unenveloped document. `contentType` is the emitted content type (binary
   * unless it is `application/json`); omit it for a bare redirect.
   */
  opaque?: { contentType?: string; description: string }
  /** Primary success status (default 200). */
  status?: number
  /** Further success statuses that return the same envelope. */
  alsoStatus?: number[]
  /** Unauthenticated: the request body itself is the credential. */
  public?: boolean
  /** Kept for older clients; new clients should use the replacement named in
   *  the description. Emitted as OpenAPI `deprecated`. */
  deprecated?: boolean
}

export const W = '/api/v1/cells/:cellId/teams/:teamId/workers/:name'
export const C = '/api/v1/cells/:cellId/teams/:teamId/containers'
export const T = '/api/v1/cells/:cellId/teams/:teamId'
export const GitSourceInstallation = named(
  'GitSourceInstallation',
  z.looseObject({
    installationId: z.string(),
    appId: z.string(),
    accountLogin: z.string(),
    accountType: z.string(),
    status: z.string(),
  })
)
export const GitSourceRepository = named(
  'GitSourceRepository',
  z.looseObject({
    id: z.number().int().positive(),
    name: z.string(),
    defaultBranch: z.string(),
    pushedAt: z.string().nullable().optional(),
  })
)
export const GitSourceBranch = named(
  'GitSourceBranch',
  z.looseObject({ name: z.string(), sha: z.string() })
)
export const P = '/api/v1/teams/:teamId/projects'
export const GN = '/api/v1/notifications/channels'
export const TN = '/api/v1/teams/:teamId/notifications/channels'

/** Keyed by `METHOD <hono route path>`. */
