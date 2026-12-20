/**
 * Durable Object pre-deploy snapshot wire contract (plane side).
 *
 * The plane mints scoped cell ops; the cell controller relays them to the
 * host's loopback pre-deploy snapshot endpoints. DONE results are validated
 * here before they are exposed through the management API, so a malformed or
 * contradictory cell answer cannot masquerade as a restore estimate/result.
 */
import { z } from 'zod'
import { opExpiresAt } from './admin/context.js'

export const DO_PRE_DEPLOY_CAPABILITY = 'doPreDeploySnapshots'
export const DO_PRE_DEPLOY_LIST_OP_KIND = 'DO_PRE_DEPLOY_SNAPSHOTS'
export const DO_PRE_DEPLOY_RESTORE_OP_KIND = 'DO_PRE_DEPLOY_RESTORE'

/** JSON representation of the runtime's u64 fields. The management API keeps
 * these in the exactly representable integer range. */
const unsigned64 = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const unsigned32 = z.number().int().min(0).max(4_294_967_295)
const objectKey = z.string().min(1).max(1024)
const versionId = z.string().max(256)

export const doPreDeployListInput = z
  .object({
    expiresAt: opExpiresAt,
  })
  .strict()
export type DoPreDeployListInput = z.infer<typeof doPreDeployListInput>

export const doPreDeployRestoreInput = z
  .object({
    epoch: unsigned64,
    seq: unsigned64,
    confirm: z.boolean().optional(),
    expiresAt: opExpiresAt,
  })
  .strict()
export type DoPreDeployRestoreInput = z.infer<typeof doPreDeployRestoreInput>

export const doPreDeploySnapshot = z
  .object({
    epoch: unsigned64,
    seq: unsigned64,
    manifest: objectKey,
    files: unsigned32,
    bytes: unsigned64,
    snapshotAtMs: unsigned64,
    pinnedAtMs: unsigned64,
    expiresAtMs: unsigned64,
    replacedVersion: versionId,
    version: versionId,
    writesLostMs: unsigned64,
    writesLostMsAtMs: unsigned64,
  })
  .strict()
export type DoPreDeploySnapshot = z.infer<typeof doPreDeploySnapshot>

export const doPreDeployListDoneResult = z
  .object({
    snapshots: z.array(doPreDeploySnapshot).max(1024),
  })
  .strict()
export type DoPreDeployListDoneResult = z.infer<typeof doPreDeployListDoneResult>

export const doPreDeployRestoreConfirmationResult = z
  .object({
    confirmationRequired: z.literal(true),
    writesLostMs: unsigned64,
    snapshotAtMs: unsigned64,
    replacedVersion: versionId,
    version: versionId,
  })
  .strict()
export type DoPreDeployRestoreConfirmationResult = z.infer<
  typeof doPreDeployRestoreConfirmationResult
>

export const doPreDeployRestoredResult = z
  .object({
    epoch: unsigned64,
    seq: unsigned64,
    manifest: objectKey,
    writesLostMs: unsigned64,
    replacedVersion: versionId,
    version: versionId,
    fencedEpoch: unsigned64,
    resumedEpoch: unsigned64.nullable(),
    backupKept: z.literal(true),
  })
  .strict()
export type DoPreDeployRestoredResult = z.infer<typeof doPreDeployRestoredResult>

export function parseDoPreDeployListDoneResult(value: unknown): DoPreDeployListDoneResult | null {
  const parsed = doPreDeployListDoneResult.safeParse(value)
  return parsed.success ? parsed.data : null
}

/** Validate a DONE restore answer against the op's own confirmation bit. An
 * unconfirmed probe may only report the required confirmation; a confirmed
 * restore may only report the completed restore. */
export function parseDoPreDeployRestoreDoneResult(
  value: unknown,
  confirm: boolean,
  expected: { epoch: unknown; seq: unknown }
): DoPreDeployRestoreConfirmationResult | DoPreDeployRestoredResult | null {
  const parsed = confirm
    ? doPreDeployRestoredResult.safeParse(value)
    : doPreDeployRestoreConfirmationResult.safeParse(value)
  if (!parsed.success) return null
  if (
    confirm &&
    ((parsed.data as DoPreDeployRestoredResult).epoch !== expected.epoch ||
      (parsed.data as DoPreDeployRestoredResult).seq !== expected.seq)
  )
    return null
  return parsed.data
}
