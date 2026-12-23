/**
 * Durable Object export wire contract (plane side).
 *
 * `POST .../durable-objects/:className/exports` mints one `DO_EXPORT` cell op
 * for exactly one object. The cell controller asks the host to rebuild that
 * object's SQLite database from cold storage, uploads the ZIP through the
 * shared transfer-artifact channel keyed by the op id, and acks DONE with a
 * compact artifact reference. The plane verifies that reference against the
 * stored artifact row before the result is visible, then mints short-lived
 * signed download URLs for it.
 *
 * The cell never sees a raw object name: the plane derives the storage stem
 * (the workerd actor id) itself, so names never leave the plane.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { D1_TRANSFER_ARTIFACT_KIND } from './d1TransferArtifacts.js'

export const DO_EXPORT_CAPABILITY = 'doExport'
export const DO_EXPORT_OP_KIND = 'DO_EXPORT'

/** Exports and their artifacts are short-lived: the op must be dispatched
 * within the hour and the artifact is downloadable for an hour after upload,
 * after which the retention sweep reclaims it. */
export const DO_EXPORT_TTL_MS = 60 * 60 * 1000

/** Per-team admission: at most this many exports in flight at once and at
 * most `DO_EXPORT_WINDOW_LIMIT` submitted per rolling `DO_EXPORT_WINDOW_MS`. */
export const DO_EXPORT_CONCURRENCY = 2
export const DO_EXPORT_WINDOW_LIMIT = 10
export const DO_EXPORT_WINDOW_MS = 60_000

/** Matches the cell controller's DO export artifact byte cap. */
export const DO_EXPORT_MAX_BYTES = 1024 * 1024 * 1024

const DURABLE_OBJECT_ID = /^[0-9a-f]{64}$/
const digestShape = /^[0-9a-f]{64}$/

/** Object names are free-form in workerd; bound them so the HMAC input and
 * request body stay small. */
const MAX_OBJECT_NAME_BYTES = 2048

export const doExportInput = z
  .object({
    name: z
      .string()
      .min(1)
      .refine((s) => Buffer.byteLength(s, 'utf8') <= MAX_OBJECT_NAME_BYTES, {
        message: `name must be at most ${MAX_OBJECT_NAME_BYTES} bytes`,
      })
      .optional(),
    id: z.string().optional(),
  })
  .strict()
// "Exactly one of name or id" is enforced by the handler: a cross-field
// refinement here would defeat the derived single-field contract cases.
export type DoExportInput = z.infer<typeof doExportInput>

function namespaceKey(uniqueKey: string): Buffer {
  // workerd keys a namespace by SHA256 of the uniqueKey TEXT (not hex-decoded).
  return createHash('sha256').update(uniqueKey, 'utf8').digest()
}

function mac16(key: Buffer, first: Buffer): Buffer {
  return createHmac('sha256', key).update(first).digest().subarray(0, 16)
}

/** The actor id workerd's `idFromName(name)` returns in the namespace keyed by
 * `uniqueKey`: the first 16 bytes of HMAC-SHA256(SHA256(uniqueKey), name)
 * followed by a 16-byte MAC over them with the same key. Port of
 * `snapshot_protocol::durable_object_id::durable_object_id_from_name`. */
export function durableObjectIdFromName(uniqueKey: string, name: string): string {
  const key = namespaceKey(uniqueKey)
  const first = createHmac('sha256', key).update(name, 'utf8').digest().subarray(0, 16)
  return Buffer.concat([first, mac16(key, first)]).toString('hex')
}

/** Whether `id` is a canonical (lowercase hex) actor id whose MAC half
 * verifies for the namespace keyed by `uniqueKey` — the runtime's own
 * `idFromString` rule. Port of `validate_durable_object_id`. */
export function isValidDurableObjectId(uniqueKey: string, id: string): boolean {
  if (!DURABLE_OBJECT_ID.test(id)) return false
  const bytes = Buffer.from(id, 'hex')
  const expected = mac16(namespaceKey(uniqueKey), bytes.subarray(0, 16))
  return timingSafeEqual(expected, bytes.subarray(16))
}

export interface DoExportResultRef {
  bytes: number
  sha256: string
  incomplete: boolean
}

/** Parse the DONE result the cell controller mints for a `DO_EXPORT` op.
 * The artifact reference must name this op exactly, and the digest/size must
 * be well formed; the ack handler then matches them against the stored
 * artifact row. Anything else is malformed and fails the ack. */
export function doExportResultRef(
  result: unknown,
  expectedOpId: string,
  maxBytes: number = DO_EXPORT_MAX_BYTES
): DoExportResultRef | 'invalid' {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return 'invalid'
  const r = result as Record<string, unknown>
  const ref = r.artifactRef as Record<string, unknown> | undefined
  if (
    !Number.isSafeInteger(r.bytes) ||
    Number(r.bytes) <= 0 ||
    Number(r.bytes) > maxBytes ||
    typeof r.sha256 !== 'string' ||
    !digestShape.test(r.sha256) ||
    typeof r.incomplete !== 'boolean' ||
    !ref ||
    typeof ref !== 'object' ||
    Array.isArray(ref) ||
    ref.kind !== D1_TRANSFER_ARTIFACT_KIND ||
    ref.opId !== expectedOpId ||
    Object.keys(ref).some((key) => key !== 'kind' && key !== 'opId')
  ) {
    return 'invalid'
  }
  return { bytes: Number(r.bytes), sha256: r.sha256, incomplete: r.incomplete }
}

/** Retire Durable Object export artifact rows past their TTL. The download
 * route already refuses them; deleting the row lets the transfer-artifact
 * orphan scan reclaim the bytes (and frees the team transfer quota) without
 * waiting for the ops-retention window that keeps the op row as history. */
export async function expireDoExportArtifacts(pool: {
  query: (text: string, values?: unknown[]) => Promise<{ rowCount?: number | null }>
}): Promise<number> {
  const result = await pool.query(
    `delete from plane_d1_transfer_artifacts a
       using plane_cell_ops o
      where o.id = a.op_id and o.cell_id = a.cell_id and o.kind = $1
        and a.created_at < now() - ($2::bigint * interval '1 millisecond')`,
    [DO_EXPORT_OP_KIND, DO_EXPORT_TTL_MS]
  )
  return result.rowCount ?? 0
}
