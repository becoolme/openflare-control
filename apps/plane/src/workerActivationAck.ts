/**
 * Bounded wait for the cell controller's verdict on an activation
 * publication. Activation writes the selected version and signs a publication
 * in one transaction; only the cell's ACK proves the bundle loaded and the
 * cell actually switched. A rejected bundle must not be reported as an
 * unqualified success.
 */
import {
  OfControlError,
  ofAckReasonForApi,
  type OfControlStore,
  type OfStorePublicationDetail,
} from 'openflare-control'
import { ackFailuresTargetingWorker, type WorkerAckFailure } from './deploymentState.js'

export const DEFAULT_ACTIVATION_ACK_TIMEOUT_MS = 10_000
export const MAX_ACTIVATION_ACK_TIMEOUT_MS = 60_000
const INITIAL_POLL_MS = 25
const MAX_POLL_MS = 500

/** Effective bounded wait. An undefined value falls back to
 * `PLANE_ACTIVATION_ACK_TIMEOUT_MS`; non-finite values use the default;
 * finite values clamp to [0, MAX], and 0 performs one status read without
 * waiting. */
export function activationAckTimeoutMs(value?: number): number {
  let candidate = value
  if (candidate === undefined) {
    const raw = process.env.PLANE_ACTIVATION_ACK_TIMEOUT_MS
    if (raw !== undefined && raw !== '') candidate = Number(raw)
  }
  if (typeof candidate !== 'number' || !Number.isFinite(candidate)) {
    return DEFAULT_ACTIVATION_ACK_TIMEOUT_MS
  }
  return Math.min(MAX_ACTIVATION_ACK_TIMEOUT_MS, Math.max(0, Math.floor(candidate)))
}

export type ActivationAckState = 'applied' | 'pending' | 'rejected'

export interface ActivationAckClassification {
  state: ActivationAckState
  ackStatus: OfStorePublicationDetail['ackStatus']
  /** Whitelisted cell reason code, if the cell supplied one. */
  reasonCode: string | null
  /** Tenant failures targeting this Worker. */
  failures: WorkerAckFailure[]
}

/** The cell caps an ACK at 128 tenant failures and 64 worker ids per failure.
 * A report at either cap may have dropped the entry for this Worker, so its
 * silence proves nothing. */
const MAX_REPORTED_FAILURES = 128
const MAX_REPORTED_WORKER_IDS = 64

function failureReportMayBeTruncated(failures: readonly unknown[], teamId: string): boolean {
  if (failures.length >= MAX_REPORTED_FAILURES) return true
  return failures.some((failure) => {
    const entry = failure as { tenant?: unknown; workerIds?: unknown } | null
    return (
      entry?.tenant === teamId &&
      Array.isArray(entry.workerIds) &&
      entry.workerIds.length >= MAX_REPORTED_WORKER_IDS
    )
  })
}

/** Classify one stored publication for a specific Team/Worker activation.
 *
 * `PARTIAL` is not terminal: the cell sends it while pods are still rolling
 * out and follows up with `APPLIED`. Only its `tenant-failed` form proves that
 * every pod loaded the revision. There, a failure targeting the Worker is a
 * rejection, and failures that all belong to other Workers leave this
 * activation confirmed: one broken tenant must not fail every activation on
 * the cell. Any other `PARTIAL` stays pending for the caller's bounded wait,
 * and its failure set is ignored because it can describe an older generation.
 * A `PARTIAL` without a reason comes from a cell that predates typed reasons;
 * its targeting failures count, matching `recordDesiredAck`. */
export function classifyActivationPublication(
  publication: Pick<OfStorePublicationDetail, 'ackStatus' | 'ackReason' | 'ackTenantFailures'>,
  teamId: string,
  workerId: string
): ActivationAckClassification {
  const failures = ackFailuresTargetingWorker(publication.ackTenantFailures, teamId, workerId)
  const reasonCode = ofAckReasonForApi(publication.ackReason)?.code ?? null
  if (publication.ackStatus === 'PARTIAL') {
    const reported = publication.ackTenantFailures ?? []
    const allPodsLoaded = reasonCode === 'tenant-failed'
    const attributable = allPodsLoaded || publication.ackReason === null
    let state: ActivationAckState = 'pending'
    if (attributable && failures.length > 0) state = 'rejected'
    else if (allPodsLoaded && reported.length > 0 && !failureReportMayBeTruncated(reported, teamId))
      state = 'applied'
    return { state, ackStatus: publication.ackStatus, reasonCode, failures }
  }
  if (failures.length > 0) {
    return { state: 'rejected', ackStatus: publication.ackStatus, reasonCode, failures }
  }
  if (publication.ackStatus === 'APPLIED') {
    return { state: 'applied', ackStatus: publication.ackStatus, reasonCode, failures }
  }
  if (publication.ackStatus === 'PENDING' || publication.ackStatus === 'ACKED') {
    return { state: 'pending', ackStatus: publication.ackStatus, reasonCode, failures }
  }
  return { state: 'rejected', ackStatus: publication.ackStatus, reasonCode, failures }
}

function boundedText(value: string, max: number): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, max)
}

export function describeActivationFailure(
  versionId: string,
  revision: number,
  classification: ActivationAckClassification
): string {
  const parts = classification.failures.slice(0, 8).map((failure) => {
    const detail = failure.detail === null ? '' : ': ' + boundedText(failure.detail, 512)
    return `${failure.code}${detail}`
  })
  if (parts.length === 0 && classification.reasonCode) parts.push(classification.reasonCode)
  if (parts.length === 0) parts.push(String(classification.ackStatus))
  const detail = boundedText(parts.join('; '), 1024)
  return (
    `Cell did not apply activation of version ${versionId} at revision ${revision} ` +
    `(${classification.ackStatus}): ${detail}`
  )
}

function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms))
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

export interface ActivationAckOutcome {
  publication: OfStorePublicationDetail
  classification: ActivationAckClassification
}

/** Poll the publication until the cell resolves it, the bounded wait expires,
 * or the caller disconnects. The wait never extends past `timeoutMs`. */
export async function waitForActivationAck(
  store: Pick<OfControlStore, 'findPublication'>,
  cellId: string,
  revision: number,
  teamId: string,
  workerId: string,
  opts: {
    timeoutMs?: number
    signal?: AbortSignal
    initialDelayMs?: number
    maxDelayMs?: number
  } = {}
): Promise<ActivationAckOutcome> {
  const timeoutMs = activationAckTimeoutMs(opts.timeoutMs)
  const deadline = Date.now() + timeoutMs
  let delayMs = Math.max(1, Math.floor(opts.initialDelayMs ?? INITIAL_POLL_MS))
  const maxDelayMs = Math.max(delayMs, Math.floor(opts.maxDelayMs ?? MAX_POLL_MS))
  for (;;) {
    const publication = await store.findPublication(cellId, revision)
    if (!publication) {
      throw new OfControlError(500, `Activation publication for revision ${revision} is missing`)
    }
    const classification = classifyActivationPublication(publication, teamId, workerId)
    if (classification.state !== 'pending' || Date.now() >= deadline || opts.signal?.aborted) {
      return { publication, classification }
    }
    await sleepUnlessAborted(Math.min(delayMs, Math.max(1, deadline - Date.now())), opts.signal)
    delayMs = Math.min(delayMs * 2, maxDelayMs)
  }
}

/** Public publication summary attached to activation responses and revision
 * status pointers. Tenant failures are already bounded by the cell wire
 * schema; details are still capped for the response. */
export function activationPublicationView(
  publication: Pick<
    OfStorePublicationDetail,
    'revision' | 'ackStatus' | 'ackReason' | 'ackTenantFailures'
  >,
  teamId?: string,
  workerId?: string
): {
  revision: number
  ackStatus: string
  ackReason: string | null
  ackTenantFailures: { tenant: string; code: string; detail: string | null }[]
} {
  const failures = (publication.ackTenantFailures ?? []).flatMap((failure) => {
    if (!failure || typeof failure !== 'object') return []
    if (teamId !== undefined && failure.tenant !== teamId) return []
    if (
      workerId !== undefined &&
      Array.isArray(failure.workerIds) &&
      !failure.workerIds.includes(workerId)
    )
      return []
    return [
      {
        tenant: failure.tenant,
        code: failure.code,
        detail: typeof failure.detail === 'string' ? boundedText(failure.detail, 2048) : null,
      },
    ]
  })
  return {
    revision: publication.revision,
    ackStatus: publication.ackStatus,
    ackReason: ofAckReasonForApi(publication.ackReason)?.code ?? null,
    ackTenantFailures: failures,
  }
}
