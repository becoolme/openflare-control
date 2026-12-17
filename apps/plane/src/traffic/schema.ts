/**
 * Wire contract for per-hostname traffic analytics (issue #355).
 *
 * The cell runtime owns counting: it normalizes paths, folds cardinality
 * overflow into `other`, hashes visitors with a salt that rotates daily and
 * is never persisted, and exports read-and-delete minute snapshots. This
 * module only validates and bounds what the cell may send. Unknown fields
 * fail closed so a runtime change cannot silently write an unbounded new
 * dimension.
 */
import { z } from 'zod'

/** Required cardinality caps from the analytics contract. */
export const MAX_PATHS_PER_WINDOW = 2000
export const MAX_VISITORS_PER_WINDOW = 4096
export const MAX_COUNTRIES_PER_WINDOW = 250
export const MAX_WINDOWS_PER_REPORT = 20_000
export const MAX_PATH_LENGTH = 512

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)

/** A canonical lowercase DNS name. The cell only reports routed hostnames. */
export const trafficHostname = z
  .string()
  .min(3)
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/, 'hostname must be a lowercase DNS name')
  .refine((value) => !value.includes('..'), 'hostname must not contain an empty label')
  .refine((value) => value.includes('.'), 'hostname must contain at least two labels')

/** Query-side hostname: shape only. Ownership is checked against
 * `plane_hostnames` for the requested team, which is the real authorization
 * boundary; the derived parser contract exercises the bare string bounds. */
const trafficHostnameQuery = z
  .string()
  .min(3)
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/, 'hostname must be a lowercase DNS name')
  .refine((value) => !value.includes('..'), 'hostname must not contain an empty label')

const statusCounts = z
  .object({
    '1xx': count,
    '2xx': count,
    '3xx': count,
    '4xx': count,
    '5xx': count,
  })
  .strict()

const methodCounts = z
  .object({
    GET: count,
    HEAD: count,
    POST: count,
    PUT: count,
    PATCH: count,
    DELETE: count,
    OPTIONS: count,
    OTHER: count,
  })
  .strict()

/** Path as exported by the runtime: already normalized, no query string. */
export const trafficPath = z
  .string()
  .min(1)
  .max(MAX_PATH_LENGTH)
  .refine((value) => value.startsWith('/'), 'path must start with /')
  .refine((value) => !value.includes('?') && !value.includes('#'), 'path must not carry a query')
  .refine(
    (value) =>
      [...value].every((char) => {
        const code = char.codePointAt(0) ?? 0
        return code >= 0x20 && code !== 0x7f
      }),
    'path must not contain control characters'
  )

export const trafficCountry = z.union([z.literal('unknown'), z.string().regex(/^[A-Z]{2}$/)])

const pathRow = z.object({ path: trafficPath, requests: count, bytesOut: count }).strict()
const countryRow = z.object({ country: trafficCountry, requests: count }).strict()

export const trafficWindowSchema = z
  .object({
    hostname: trafficHostname,
    /** Start of the UTC minute bucket, as epoch milliseconds. */
    bucketStartMs: count.refine(
      (value) => value % 60_000 === 0,
      'bucketStartMs must fall on a whole minute'
    ),
    requests: count,
    bytesIn: count,
    bytesOut: count,
    status: statusCounts,
    methods: methodCounts,
    /** Salted visitor hashes: hex digests only, never an address. */
    visitors: z.array(z.string().regex(/^[0-9a-f]{1,32}$/)).max(MAX_VISITORS_PER_WINDOW),
    approximate: z.boolean().default(false),
    paths: z.array(pathRow).max(MAX_PATHS_PER_WINDOW),
    countries: z.array(countryRow).max(MAX_COUNTRIES_PER_WINDOW),
  })
  .strict()

import { edgeEvent } from '../admin/edgeSecurity.js'
export const trafficReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    cellId: z.string().min(1).max(128),
    generatedAtMs: count,
    securityEvents: z.array(edgeEvent).max(512).optional(),
    securityCounts: z
      .array(
        edgeEvent.extend({
          time: z.number().int().nonnegative().max(8640000000000000),
          count: z.number().int().positive().max(2147483647),
          asn: z.number().int().nonnegative().max(4294967295).nullable(),
        })
      )
      .max(2048)
      .optional(),
    windows: z.array(trafficWindowSchema).max(MAX_WINDOWS_PER_REPORT),
  })
  .strict()
  // The controller retries replacement windows. Security deltas are additive.
  .refine(
    (r) => !r.windows.length || !r.securityCounts?.length,
    'Send security counts separately from retryable traffic windows'
  )

export type TrafficWindow = z.output<typeof trafficWindowSchema>
export type TrafficReport = z.output<typeof trafficReportSchema>

/** Epoch-millisecond query value. The route converts the raw query string;
 * `null` is rejected because only omission is optional. */
const epochQuery = z.number().int().nonnegative().safe()

export const analyticsQuery = z.object({
  hostname: trafficHostnameQuery.optional(),
  from: epochQuery.optional(),
  to: epochQuery.optional(),
  granularity: z.enum(['minute', 'hour', 'day']).optional(),
  top: z.number().int().min(1).max(50).default(10),
})

export const analyticsSettingsInput = z
  .object({
    projectId: z.string().min(1).max(64),
    topPathsEnabled: z.boolean(),
  })
  .strict()
