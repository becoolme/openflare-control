import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { blockedEgressHost } from '../outboundUrl.js'
import {
  assertWebhookUrl,
  maskWebhookUrl,
  type WebhookNetworkPolicy,
} from '../notifications/webhook.js'

/** Per-team cap. Exports are operator configuration, not a high-cardinality
 * fan-out service; the bound also keeps one sweep's claim set predictable. */
export const MAX_LOG_EXPORTS_PER_TEAM = 20
export const LOG_EXPORT_MIN_INTERVAL_MS = 5_000
export const LOG_EXPORT_MAX_INTERVAL_MS = 3_600_000
export const LOG_EXPORT_DEFAULT_INTERVAL_MS = 60_000
export const LOG_EXPORT_MAX_BATCH_RECORDS = 500
/** Hard safety cap for one NDJSON object/request body. Batching stops before
 * this size even when the configured record count is larger. */
export const LOG_EXPORT_MAX_BATCH_BYTES = 4 * 1024 * 1024

const exportName = z.string().trim().min(1).max(80)
const workerName = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const batchIntervalMsValue = z
  .number()
  .int()
  .min(LOG_EXPORT_MIN_INTERVAL_MS)
  .max(LOG_EXPORT_MAX_INTERVAL_MS)
const batchIntervalMs = batchIntervalMsValue.default(LOG_EXPORT_DEFAULT_INTERVAL_MS)
const batchSizeValue = z.number().int().min(1).max(LOG_EXPORT_MAX_BATCH_RECORDS)
const batchSize = batchSizeValue.default(100)
const s3Prefix = z
  .string()
  .trim()
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9/_=.~-]*$/, 'prefix uses an unsafe object-key character')
  .optional()

export const webhookLogExportDestinationInput = z.strictObject({
  type: z.literal('webhook'),
  url: z.string().max(2048),
  /** Write-only HMAC key. Omit it to have the plane generate one and return
   * it once in the create response. */
  secret: z.string().min(32).max(256).optional(),
})

export const s3LogExportDestinationInput = z.strictObject({
  type: z.literal('s3'),
  endpoint: z.string().url().max(300),
  bucket: z.string().min(1).max(120),
  accessKeyId: z.string().min(1).max(200),
  secretAccessKey: z.string().min(1).max(256),
  region: z.string().min(1).max(60).default('auto'),
  prefix: s3Prefix,
})

export const logExportDestinationInput = z.discriminatedUnion('type', [
  webhookLogExportDestinationInput,
  s3LogExportDestinationInput,
])

export const createLogExportInput = z.strictObject({
  name: exportName,
  /** Omitted: export every Worker owned by the team in the URL. Present:
   * export only that Worker. The scope is immutable because widening it
   * after delivery has a subtle cursor meaning; create a second export
   * instead. */
  workerName: workerName.optional(),
  destination: logExportDestinationInput,
  /** v1 has one wire format. The explicit field keeps format part of the
   * export configuration contract without pretending a transformation or
   * compression pipeline exists yet. */
  format: z.literal('ndjson').default('ndjson'),
  batchIntervalMs,
  batchSize,
  enabled: z.boolean().default(true),
  /** Millisecond timestamp of the first log row eligible for export. The
   * default is creation time; backfill is limited naturally by logstore
   * retention. */
  startAtMs: z.number().int().nonnegative().safe().optional(),
})

export const patchLogExportInput = z
  .strictObject({
    name: exportName.optional(),
    destination: logExportDestinationInput.optional(),
    batchIntervalMs: batchIntervalMsValue.optional(),
    batchSize: batchSizeValue.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'at least one field',
  })

export type LogExportDestinationInput = z.infer<typeof logExportDestinationInput>

/** Stored destination after provisioning: webhook signing material is always
 * present, whether caller-supplied or generated at create time. */
export const storedLogExportDestination = z.discriminatedUnion('type', [
  webhookLogExportDestinationInput.extend({ secret: z.string().min(32).max(256) }),
  s3LogExportDestinationInput,
])
export type StoredLogExportDestination = z.infer<typeof storedLogExportDestination>

/** Injectable egress surface shared by route validation and the exporter.
 * Tests can pin DNS or replace delivery entirely; production leaves the
 * functions undefined and uses the pinned transports. */
export interface LogExportTransportConfig {
  network?: WebhookNetworkPolicy
  s3Transport?: import('../s3Client.js').S3TransportOptions
  sendWebhook?: typeof import('../notifications/webhook.js').sendWebhook
  putObject?: typeof import('../s3Client.js').putObject
}

/** Same endpoint rules as backup S3 destinations: a bare http(s) URL without
 * credentials/query/fragment, under the private-network egress policy. The
 * delivery transport revalidates DNS at connect time. */
export function assertLogExportS3Endpoint(endpoint: string): void {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    throw new OfControlError(400, 'destination.endpoint must be an http or https URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new OfControlError(400, 'destination.endpoint must be an http or https URL')
  }
  const authority = endpoint.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0]!
  if (url.username || url.password || authority.includes('@')) {
    throw new OfControlError(
      400,
      'destination.endpoint must not embed credentials — put them in accessKeyId/secretAccessKey'
    )
  }
  if (url.search || url.hash || /[?#]/.test(endpoint)) {
    throw new OfControlError(400, 'destination.endpoint must not carry a query string or fragment')
  }
  if (blockedEgressHost(url.hostname, 'private-network')) {
    throw new OfControlError(
      400,
      'destination.endpoint host is not allowed — loopback, link-local and cloud metadata endpoints are rejected'
    )
  }
}

export async function validateLogExportDestination(
  destination: LogExportDestinationInput,
  network: WebhookNetworkPolicy = {}
): Promise<void> {
  if (destination.type === 'webhook') {
    await assertWebhookUrl(destination.url, network)
    return
  }
  assertLogExportS3Endpoint(destination.endpoint)
}

/** Public destination view: enough for an operator to recognize the target,
 * never webhook signing or object-store secret material. */
export function publicLogExportDestination(
  destination: StoredLogExportDestination
): Record<string, unknown> {
  if (destination.type === 'webhook') {
    return {
      type: 'webhook',
      url: maskWebhookUrl(destination.url),
      secretConfigured: true,
    }
  }
  return {
    type: 's3',
    endpoint: destination.endpoint,
    bucket: destination.bucket,
    accessKeyId: destination.accessKeyId,
    region: destination.region,
    prefix: destination.prefix ?? '',
    secretAccessKeyConfigured: true,
  }
}

export function parseStoredLogExportDestination(raw: string): StoredLogExportDestination {
  try {
    return storedLogExportDestination.parse(JSON.parse(raw))
  } catch {
    throw new Error('stored log export destination is unreadable')
  }
}
