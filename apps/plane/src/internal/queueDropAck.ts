/**
 * Queue DROP acks need a stricter reading than other cell ops.
 *
 * of-sql answers `{success:true,dropped:false}` both when the queue never
 * existed and when an earlier attempt already tombstoned it. That is a
 * legitimate idempotent outcome, but it is indistinguishable from a DROP that
 * did not reach the queue's storage. The control plane records `reason` on
 * the accepted no-op, and rejects the no-op when its own records show the
 * queue was used before: a queue that received messages (or was opened by a
 * pull/config op) cannot truthfully disappear without `dropped:true`.
 */

export type CellOpAckStatus = 'DONE' | 'FAILED' | 'EXPIRED'

export interface NormalizedQueueDropAck {
  status: CellOpAckStatus
  result: unknown
  error: string | null
}

/** Explicit reason stored on an accepted `dropped:false` DROP ack. */
export const QUEUE_DROP_NOOP_REASON = 'not-found'

const MAX_ACK_ERROR = 2048

function boundedError(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, MAX_ACK_ERROR) : null
}

function failed(result: unknown, message: string): NormalizedQueueDropAck {
  return { status: 'FAILED', result: result ?? null, error: message.slice(0, MAX_ACK_ERROR) }
}

/**
 * Normalize a queue DROP ack. `stateObserved` is true when the plane has
 * evidence that the queue existed (pending or completed queue data-plane
 * activity, or a resource report from the cell), in which case
 * `dropped:false` is contradictory rather than an idempotent no-op.
 *
 * A cell that supplies its own non-empty `reason` for `dropped:false` has
 * already made the distinction explicit and is trusted, so a newer runtime
 * can adopt the same result shape without a control-plane change.
 */
export function normalizeQueueDropAck(
  status: CellOpAckStatus,
  result: unknown,
  error: unknown,
  stateObserved: boolean
): NormalizedQueueDropAck {
  const ackError = boundedError(error)
  if (status !== 'DONE') return { status, result, error: ackError }
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return failed(result, 'queue DROP ack reported DONE without a result object')
  }
  const r = result as Record<string, unknown>
  if (r.success !== true) {
    const detail = boundedError(r.error)
    return failed(result, `queue DROP ack reported failure${detail ? `: ${detail}` : ''}`)
  }
  if (r.dropped === true) return { status, result, error: ackError }
  if (r.dropped !== false) {
    return failed(result, 'queue DROP ack did not report dropped:true or dropped:false')
  }
  if (boundedError(r.reason)) return { status, result, error: ackError }
  if (stateObserved) {
    return failed(
      result,
      'queue DROP reported dropped:false after the control plane observed queue state; the queue may still exist on the cell'
    )
  }
  return {
    status,
    result: { ...r, reason: QUEUE_DROP_NOOP_REASON },
    error: ackError,
  }
}
