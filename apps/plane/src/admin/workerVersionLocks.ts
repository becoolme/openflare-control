import { OfControlError } from 'openflare-control'
import type { PoolClient } from 'pg'
import { DEFAULT_ADVISORY_LOCK_TIMEOUT_MS } from '../dbPool.js'
import { lockWorkerEnvBeforeCell } from '../publish.js'
import { doClassLockKey, doWorkerLockKey, flagshipLockKey } from './context.js'

type BindingLockShape = {
  readonly type?: string
  readonly resourceId?: string
  readonly storeId?: string
  readonly secretName?: string
}

type VersionAdmissionLockShape = {
  readonly bindings: readonly BindingLockShape[]
  readonly queueConsumers?:
    readonly { readonly queueId: string; readonly deadLetterQueueId?: string | null }[] | null
  readonly durableObjectClasses?: readonly { readonly className: string }[]
}

/** The exact advisory keys shared with the resource lifecycle routes. The
 * keys are sorted once for every transaction so multi-resource admissions
 * acquire them in one canonical order. */
export function versionAdmissionLockKeys(
  workerId: string,
  body: VersionAdmissionLockShape
): string[] {
  const keys = new Set<string>()
  // Bundle retention deletes registry rows and bytes under this key. Admission
  // must hold it across the bundle existence probe and version insert so a
  // sweep cannot remove an object between the two.
  keys.add('plane-bundles')
  const teamIdPrefix = workerId.slice(0, workerId.indexOf(':'))
  for (const binding of body.bindings) {
    if (typeof binding.resourceId === 'string') {
      if (binding.type === 'K2') keys.add(`k2-stream:${binding.resourceId}`)
      if (binding.type === 'HYPERDRIVE') keys.add(`hyperdrive:${binding.resourceId}`)
      if (binding.type === 'R2') keys.add(`r2:${binding.resourceId}`)
      if (binding.type === 'KV') keys.add(`kv:${binding.resourceId}`)
      if (binding.type === 'D1') keys.add(`d1:${binding.resourceId}`)
      if (binding.type === 'QUEUE') keys.add(`queue:${binding.resourceId}`)
      if (binding.type === 'VECTORIZE') keys.add(`vectorize:${binding.resourceId}`)
      if (binding.type === 'PG') keys.add(`pg:${binding.resourceId}`)
      if (binding.type === 'DO') {
        const sep = binding.resourceId.lastIndexOf(':')
        keys.add(doClassLockKey(binding.resourceId))
        if (sep > 0) keys.add(doWorkerLockKey(binding.resourceId.slice(0, sep)))
      }
    }
    if (
      binding.type === 'SECRETS_STORE' &&
      typeof binding.storeId === 'string' &&
      typeof binding.secretName === 'string'
    ) {
      keys.add(`secrets-store:${teamIdPrefix}:${binding.storeId}:${binding.secretName}`)
    }
    // mTLS certificate rotate/delete holds the team-wide certificate lock
    // across its reference scan and write; admission holds the same key
    // across target validation and publication so a deletion cannot remove
    // a certificate a version is about to publish, and a rotation cannot
    // commit between the target check and the signed snapshot.
    if (binding.type === 'MTLS_CERTIFICATE') keys.add(`mtls-certificates:${teamIdPrefix}`)
    if (binding.type === 'ASSETS') keys.add(`plane-assets:${teamIdPrefix}`)
    // Flagship app delete/upsert holds this key across its reference/cap
    // check and write; admission and activation hold it across the app
    // existence recheck and publication so a delete cannot remove an app a
    // version is about to publish.
    if (binding.type === 'FLAGSHIP') keys.add(flagshipLockKey(teamIdPrefix))
  }
  for (const consumer of body.queueConsumers ?? []) {
    keys.add(`queue:${consumer.queueId}`)
    if (typeof consumer.deadLetterQueueId === 'string') {
      keys.add(`queue:${consumer.deadLetterQueueId}`)
    }
  }
  for (const declaration of body.durableObjectClasses ?? []) {
    keys.add(doClassLockKey(`${workerId}:${declaration.className}`))
    keys.add(doWorkerLockKey(workerId))
  }
  return [...keys].sort()
}

/** Activation does not take storage-catalog advisory keys. KV/R2 deletion
 * serializes with activation on the cell lock; D1/queue/hyperdrive deletion is
 * referenced-version aware. The activation validator still rechecks and
 * row-locks those catalog rows because an inactive KV/R2 version does not pin
 * its storage incarnation forever. DO classes and assets are different:
 * inactive versions deliberately do not pin them forever, so activation
 * rechecks them under their lifecycle locks. */
export function versionActivationLockKeys(
  teamIdValue: string,
  version: { readonly bindings?: readonly BindingLockShape[] }
): string[] {
  const keys = new Set<string>()
  for (const binding of version.bindings ?? []) {
    if (binding.type === 'ASSETS') keys.add(`plane-assets:${teamIdValue}`)
    if (binding.type === 'FLAGSHIP') keys.add(flagshipLockKey(teamIdValue))
    // Activation republishes the certificate reference under the same
    // team-wide lock the lifecycle routes hold — same serialization as
    // admission, because an inactive version does not pin a certificate
    // forever.
    if (binding.type === 'MTLS_CERTIFICATE') keys.add(`mtls-certificates:${teamIdValue}`)
    if (binding.type !== 'DO' || typeof binding.resourceId !== 'string') continue
    const sep = binding.resourceId.lastIndexOf(':')
    keys.add(doClassLockKey(binding.resourceId))
    if (sep > 0) keys.add(doWorkerLockKey(binding.resourceId.slice(0, sep)))
  }
  return [...keys].sort()
}

/** Cap the remaining lock waits in this transaction. Transaction-local: it
 * never leaks back into the pool, and it also bounds any later lock wait in
 * the admission transaction. */
async function boundLockWait(client: PoolClient, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return
  await client.query("select set_config('lock_timeout', $1, true)", [`${Math.ceil(timeoutMs)}ms`])
}

/** 55P03 lock_not_available: the wait hit lock_timeout; nothing was taken. */
function mapLockWaitError(error: unknown): unknown {
  if ((error as { code?: unknown } | null)?.code === '55P03')
    return new OfControlError(
      503,
      'Another request is changing this resource; retry shortly',
      'OF_RESOURCE_BUSY'
    )
  return error
}

/** Acquire the same locks inside the cell transaction. Most resources use
 * hashtextextended to interoperate with `withAdvisoryLocks`; plane-assets is
 * the older hashtext lock shared with the asset upload/claim path.
 *
 * A waiter holds a pooled connection for the whole wait, and a holder can be
 * stalled on an external store probe, so the wait is capped by
 * `timeoutMs` (the same bound `withAdvisoryLocks` uses; 0 waits forever). A
 * reached bound surfaces as the retryable 503 instead of tying up the pool. */
export async function acquireAdvisoryXactLocks(
  client: PoolClient,
  keys: readonly string[],
  timeoutMs: number = DEFAULT_ADVISORY_LOCK_TIMEOUT_MS
): Promise<void> {
  const unique = [...new Set(keys)].sort()
  if (unique.length === 0) return
  await boundLockWait(client, timeoutMs)
  for (const key of unique) {
    try {
      if (key.startsWith('plane-assets:')) {
        await client.query('select pg_advisory_xact_lock(hashtext($1))', [key])
      } else {
        await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [key])
      }
    } catch (error) {
      throw mapLockWaitError(error)
    }
  }
}

export function lockWorkerEnvAndKeysBeforeCell(
  workerId: string,
  keys: readonly string[],
  timeoutMs: number = DEFAULT_ADVISORY_LOCK_TIMEOUT_MS
): (client: PoolClient) => Promise<void> {
  return async (client) => {
    // The git artifact path takes the env lock before admission/resource
    // locks and then the cell lock. Keep the same global order here. The env
    // lock is bounded by the same admission timeout: a holder stalled on a
    // store probe must not block this waiter (and its pooled connection)
    // forever.
    await boundLockWait(client, timeoutMs)
    try {
      await lockWorkerEnvBeforeCell(workerId)(client)
    } catch (error) {
      throw mapLockWaitError(error)
    }
    await acquireAdvisoryXactLocks(client, keys, timeoutMs)
  }
}
