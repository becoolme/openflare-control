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

export const DO_PRE_DEPLOY_CAPABILITY = 'doPreDeployRestore'
export const DO_PRE_DEPLOY_LIST_OP_KIND = 'DO_PRE_DEPLOY_SNAPSHOT_LIST'
export const DO_PRE_DEPLOY_RESTORE_OP_KIND = 'DO_PRE_DEPLOY_RESTORE'

/** SQL predicate for a confirmed restore. Delivered rows stay redeliverable
 * after their dispatch deadline so the controller can replay a journaled
 * terminal outcome (or answer EXPIRED without re-driving the restore). */
export const DO_PRE_DEPLOY_CONFIRMED_RESTORE_SQL = `kind='${DO_PRE_DEPLOY_RESTORE_OP_KIND}'
  and payload @> '{"confirm":true}'::jsonb`

/** JSON representation of the runtime's u64 fields. The management API keeps
 * these in the exactly representable integer range. */
const unsigned64 = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const unsigned32 = z.number().int().min(0).max(4_294_967_295)
const objectKey = z.string().min(1).max(1024)
// The relay accepts only the runtime identifier charset (at most
// MAX_IDENTIFIER_LEN=128); version fields are never empty or free-form text.
const versionId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/)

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
  .refine((value) => value.writesLostMsAtMs - value.snapshotAtMs === value.writesLostMs)
  .refine((value) => value.pinnedAtMs >= value.snapshotAtMs)
  .refine((value) => value.expiresAtMs > value.pinnedAtMs)
export type DoPreDeploySnapshot = z.infer<typeof doPreDeploySnapshot>

export const doPreDeployListDoneResult = z
  .object({
    snapshots: z.array(doPreDeploySnapshot).max(32),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>()
    value.snapshots.forEach((snapshot, index) => {
      const identity = `${snapshot.epoch}/${snapshot.seq}`
      if (!seen.has(identity)) {
        seen.add(identity)
        return
      }
      ctx.addIssue({
        code: 'custom',
        path: ['snapshots', index],
        message: 'duplicate snapshot epoch/seq',
      })
    })
  })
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
    // serde omits this field when the host could not resume the replacement
    // generation; it is never emitted as null by the runtime relay.
    resumedEpoch: unsigned64.optional(),
    backupKept: z.boolean(),
  })
  .strict()
export type DoPreDeployRestoredResult = z.infer<typeof doPreDeployRestoredResult>

const manifestFor = (uniqueKey: string, epoch: number, seq: number): string =>
  `do/${uniqueKey}/${epoch}/snap-${seq}.json`

export function parseDoPreDeployListDoneResult(
  value: unknown,
  uniqueKey: unknown
): DoPreDeployListDoneResult | null {
  const parsed = doPreDeployListDoneResult.safeParse(value)
  if (!parsed.success || typeof uniqueKey !== 'string') return null
  return parsed.data.snapshots.every(
    (snapshot) => snapshot.manifest === manifestFor(uniqueKey, snapshot.epoch, snapshot.seq)
  )
    ? parsed.data
    : null
}

/** Validate a DONE restore answer against the op's own confirmation bit. An
 * unconfirmed probe may only report the required confirmation; a confirmed
 * restore may only report the completed restore. */
export function parseDoPreDeployRestoreDoneResult(
  value: unknown,
  confirm: boolean,
  expected: { epoch: unknown; seq: unknown; uniqueKey: unknown }
): DoPreDeployRestoreConfirmationResult | DoPreDeployRestoredResult | null {
  const parsed = confirm
    ? doPreDeployRestoredResult.safeParse(value)
    : doPreDeployRestoreConfirmationResult.safeParse(value)
  if (!parsed.success) return null
  if (!confirm) return parsed.data
  const restored = parsed.data as DoPreDeployRestoredResult
  if (
    restored.epoch !== expected.epoch ||
    restored.seq !== expected.seq ||
    typeof expected.uniqueKey !== 'string' ||
    restored.manifest !== manifestFor(expected.uniqueKey, restored.epoch, restored.seq)
  )
    return null
  return restored
}
