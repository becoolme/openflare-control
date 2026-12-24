/** Accounting for multi-batch R2 deletes from the object browser.
 *
 *  A folder (or multi-object) delete is submitted in batches of 1,000 keys.
 *  Each batch ends in exactly one of five ways, and the caller must never
 *  conflate them:
 *
 *  - `confirmed` — the op completed (`DONE`): those keys were deleted.
 *  - `pending` — the op was accepted but is still running: submitted, not
 *    yet confirmed either way.
 *  - `failed` — the op reached a terminal non-DONE state: submitted, and
 *    known not to have completed.
 *  - `rejected` — the submit request itself was refused before acceptance
 *    (a definitive 4xx answer): known not to have been submitted.
 *  - `unknown` — the submit/poll threw in a way that cannot prove whether
 *    the plane accepted the batch (lost response, network failure, 408/429/
 *    5xx, or a poll that never confirmed an accepted op). Those keys may
 *    already be deleted; claiming they "were not deleted" would be false,
 *    and resending the stale key list could delete objects recreated under
 *    the same keys in the meantime.
 *
 *  Batches after the first non-confirmed one are never submitted, so they
 *  stay `notSubmitted`. The caller invalidates its confirmation after any
 *  run (see the objects page) and reconciles against a fresh listing before
 *  another delete is allowed when the outcome is `pending`/`unknown`. */
import { ConsoleApiError, OpOutcomeUnknownError } from '../composables/useConsoleApi'
import { translate } from '../composables/useI18n'

/** Keys per `R2_DELETE` op — the plane cell-op (and S3-style bulk delete) cap
 *  the object browser has always used. */
export const r2DeleteBatchSize = 1000

/** The slice of a cell op the batch accounting needs. */
export interface R2DeleteOp {
  status: string
  id?: string
  error?: string | null
}

export interface R2DeleteThrow {
  outcome: 'rejected' | 'unknown'
  /** Set when the submitted op id is known even though its outcome is not. */
  opId?: string
  message: string
}

/** Classify a thrown submit/poll error. A definitive client refusal
 *  (4xx other than 408/429 — including auth and step-up cancellations,
 *  which the plane answers before accepting anything) proves the batch was
 *  not accepted. Everything else — no response at all, a transient status,
 *  or an accepted op whose polls kept failing — leaves acceptance open, so
 *  it is `unknown`, never `rejected`. */
export function classifyR2DeleteThrow(error: unknown): R2DeleteThrow {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof OpOutcomeUnknownError)
    return { outcome: 'unknown', opId: error.opId, message }
  if (error instanceof ConsoleApiError) {
    const rejected =
      error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429
    return { outcome: rejected ? 'rejected' : 'unknown', message }
  }
  return { outcome: 'unknown', message }
}

export interface R2DeleteAccounting<T extends R2DeleteOp = R2DeleteOp> {
  total: number
  confirmed: string[]
  unknown: string[]
  pending: string[]
  failed: string[]
  rejected: string[]
  notSubmitted: string[]
  /** True once at least one batch submission was attempted. From that point
   *  the confirmation that produced the key list is stale and must be
   *  invalidated, whatever the per-batch outcomes were. */
  attempted: boolean
  pendingOp?: T
  failedOp?: T
  unknownOpId?: string
  /** Message of the thrown submit/poll error, for the rejected/unknown batch. */
  errorMessage?: string
}

/** Submit `keys` in batches, stopping at the first batch that is not
 *  confirmed DONE. Never throws for a batch failure: the returned accounting
 *  says exactly which keys are confirmed, unknown, and not submitted. */
export async function runR2DeleteBatches<T extends R2DeleteOp>(
  keys: readonly string[],
  submit: (batch: string[]) => Promise<T>,
  batchSize = r2DeleteBatchSize
): Promise<R2DeleteAccounting<T>> {
  const accounting: R2DeleteAccounting<T> = {
    total: keys.length,
    confirmed: [],
    unknown: [],
    pending: [],
    failed: [],
    rejected: [],
    notSubmitted: [],
    attempted: false,
  }
  const size = Math.max(1, Math.floor(batchSize) || 1)
  for (let i = 0; i < keys.length; i += size) {
    const batch = keys.slice(i, i + size)
    accounting.attempted = true
    let op: T
    try {
      op = await submit(batch)
    } catch (error) {
      const thrown = classifyR2DeleteThrow(error)
      accounting.errorMessage = thrown.message
      if (thrown.outcome === 'rejected') accounting.rejected.push(...batch)
      else {
        accounting.unknown.push(...batch)
        if (thrown.opId) accounting.unknownOpId = thrown.opId
      }
      accounting.notSubmitted.push(...keys.slice(i + size))
      return accounting
    }
    if (op.status === 'DONE') {
      accounting.confirmed.push(...batch)
      continue
    }
    if (op.status === 'PENDING') {
      accounting.pending.push(...batch)
      accounting.pendingOp = op
    } else {
      accounting.failed.push(...batch)
      accounting.failedOp = op
    }
    accounting.notSubmitted.push(...keys.slice(i + size))
    return accounting
  }
  return accounting
}

/** True when some batch was submitted (or may have been) without a confirmed
 *  outcome. A caller must reconcile — check the op and/or re-list — before
 *  allowing another delete. Resolved outcomes (`failed`/`rejected`) and
 *  unsubmitted remainders need no recovery gate: the next delete is a fresh
 *  confirmation built from a fresh listing. */
export function r2DeleteNeedsRecovery(accounting: R2DeleteAccounting): boolean {
  return accounting.unknown.length > 0 || accounting.pending.length > 0
}

/** One-line accounting shared by the result toast and the persistent
 *  recovery banner, so both state the same truth: confirmed means DONE,
 *  unknown means "may have been accepted" (never "not deleted"). `t` is the
 *  page's translator; it defaults to English for callers without one. */
export function r2DeleteAccountingSummary(
  accounting: R2DeleteAccounting,
  t: (key: string, params?: Record<string, string | number>) => string = (key, params) =>
    translate('en', key, params),
  locale: string = 'en'
): string {
  const parts: string[] = [
    t('r2Objects.deleteSummary.confirmed', {
      confirmed: accounting.confirmed.length,
      total: accounting.total,
    }),
  ]
  if (accounting.unknown.length)
    parts.push(
      accounting.unknownOpId
        ? t('r2Objects.deleteSummary.unknownOp', {
            count: accounting.unknown.length,
            opId: accounting.unknownOpId,
          })
        : t('r2Objects.deleteSummary.unknown', { count: accounting.unknown.length })
    )
  if (accounting.pending.length) {
    const opId = accounting.pendingOp?.id
    parts.push(
      opId
        ? t('r2Objects.deleteSummary.pendingOp', { count: accounting.pending.length, opId })
        : t('r2Objects.deleteSummary.pending', { count: accounting.pending.length })
    )
  }
  if (accounting.failed.length) {
    const detail = accounting.failedOp?.error ?? accounting.failedOp?.status
    parts.push(
      detail
        ? t('r2Objects.deleteSummary.failedDetail', { count: accounting.failed.length, detail })
        : t('r2Objects.deleteSummary.failed', { count: accounting.failed.length })
    )
  }
  if (accounting.rejected.length)
    parts.push(t('r2Objects.deleteSummary.rejected', { count: accounting.rejected.length }))
  if (accounting.notSubmitted.length)
    parts.push(t('r2Objects.deleteSummary.notSubmitted', { count: accounting.notSubmitted.length }))
  return new Intl.ListFormat(locale, { style: 'narrow', type: 'conjunction' }).format(parts)
}

/** Typed confirmation for a folder delete: the operator must type the exact
 *  folder prefix shown in the dialog. Folder scope is invisible (every key
 *  under the prefix, counted asynchronously), so — unlike single-object
 *  deletion — one click is not enough, and a mistyped or stale count can
 *  never arm the button. */
export function r2FolderDeleteConfirmed(folder: string | undefined, typed: string): boolean {
  return !!folder && typed === folder
}
