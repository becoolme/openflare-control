/**
 * Deterministic cell-operation identities for migration steps. Keeping the
 * hash helpers in one small module lets forward executors mint them and the
 * rollback compensator rediscover the same rows after a plane crash without
 * importing either executor (which would create a module cycle).
 */
import { createHash } from 'node:crypto'

function hashHex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function uuidFromHash(hex: string): string {
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(
    17,
    20
  )}-${hex.slice(20, 32)}`
}

/** Stable UUID-shaped cell-op id for the target preparation step attempt. A
 * rediscovered attempt attaches to the same prepare op instead of minting a
 * second keypair/pre-pull request. */
export function migrationPrepareOpId(idempotencyKey: string): string {
  return uuidFromHash(hashHex(`${idempotencyKey}:prepare-target`))
}

/** Stable per-attempt backup identity: a rediscovered attempt attaches to the
 * same backup row/op instead of uploading a second archive. */
export function migrationBackupId(idempotencyKey: string, volumeId: string): string {
  return `vbk_${hashHex(`${idempotencyKey}:backup:${volumeId}`).slice(0, 20)}`
}

/** UUID-shaped stable op id for the same reason. */
export function migrationBackupOpId(idempotencyKey: string, volumeId: string): string {
  return uuidFromHash(hashHex(`${idempotencyKey}:backup-op:${volumeId}`))
}

/** Stable restore identity for one step attempt and volume. A rediscovered
 * attempt attaches to the same restore row instead of staging twice. */
export function migrationRestoreId(idempotencyKey: string, volumeId: string): string {
  return `vres_${hashHex(`${idempotencyKey}:restore:${volumeId}`).slice(0, 20)}`
}

/** UUID-shaped stable op id for the prepare phase. */
export function migrationRestorePrepareOpId(idempotencyKey: string, volumeId: string): string {
  return uuidFromHash(hashHex(`${idempotencyKey}:restore-prepare:${volumeId}`))
}

/** UUID-shaped stable op id for the apply phase. */
export function migrationRestoreApplyOpId(idempotencyKey: string, volumeId: string): string {
  return uuidFromHash(hashHex(`${idempotencyKey}:restore-apply:${volumeId}`))
}
