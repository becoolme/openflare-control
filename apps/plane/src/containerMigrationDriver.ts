import { createHash } from 'node:crypto'
import { sanitizeDetails, type AuditActorKind, type AuditOutcome } from './audit.js'
import {
  assertContainerMigrationTransition,
  canTransitionContainerMigration,
  isTerminalContainerMigrationState,
  nextContainerMigrationState,
  type ContainerMigrationCutoverMode,
  type ContainerMigrationState,
  type ContainerMigrationStepStatus,
} from './containerMigrationState.js'

export type ContainerMigrationJsonObject = Record<string, unknown>

export interface ContainerMigrationRecord {
  migrationId: string
  containerId: string
  teamId: string
  environmentId: string
  sourceCellId: string
  targetCellId: string
  state: ContainerMigrationState
  deploymentId: string
  imageDigest: string
  specSha256: string
  envSnapshotId: string | null
  recipientPublicKey: string | null
  sourceCommit: string | null
  callerKey: string
  publicTcpPlan: ContainerMigrationJsonObject
  confirmationDigest: string | null
  cutoverMode: ContainerMigrationCutoverMode
  sourceRetentionHours: number
  sourceRetainUntil: Date | null
  sourceCleanupState: 'pending' | 'retained' | 'cleaned' | 'skipped'
  errorCode: string | null
  errorMessage: string | null
  conflict: ContainerMigrationJsonObject | null
  retryCount: number
  rollbackOriginState: ContainerMigrationState | null
  originKind: 'migration' | 'lost-cell-restore'
  actorKind: AuditActorKind
  actorId: string
  createdAt: Date
  updatedAt: Date
  terminalAt: Date | null
}

export interface ContainerMigrationStepError {
  code: string
  message: string
  retryable: boolean
  details: ContainerMigrationJsonObject
}

export interface ContainerMigrationStepRecord {
  migrationId: string
  stepKey: string
  attempt: number
  inputHash: string
  input: ContainerMigrationJsonObject
  status: ContainerMigrationStepStatus
  idempotencyKey: string
  cellOpId: string | null
  publicationCellId: string | null
  publicationRevision: number | null
  output: ContainerMigrationJsonObject | null
  error: ContainerMigrationStepError | null
  createdAt: Date
  startedAt: Date | null
  finishedAt: Date | null
}

export interface ContainerMigrationEventInput {
  kind: 'state' | 'step'
  state?: ContainerMigrationState
  stepKey?: string
  attempt?: number
  status?: ContainerMigrationStepStatus
  details?: ContainerMigrationJsonObject
  actorKind?: AuditActorKind
  actorId?: string
  auditPlatform?: boolean
  auditOutcome?: AuditOutcome
}

export interface ContainerMigrationTransaction {
  getMigrationForUpdate(): Promise<ContainerMigrationRecord | null>
  latestStep(stepKey: string): Promise<ContainerMigrationStepRecord | null>
  insertStepAttempt(step: ContainerMigrationStepRecord): Promise<void>
  updateStepAttempt(
    stepKey: string,
    attempt: number,
    patch: {
      status: ContainerMigrationStepStatus
      output?: ContainerMigrationJsonObject | null
      error?: ContainerMigrationStepError | null
      cellOpId?: string | null
      publicationCellId?: string | null
      publicationRevision?: number | null
      finished: boolean
    }
  ): Promise<void>
  updateMigration(migration: ContainerMigrationRecord): Promise<void>
  appendMigrationEvent(
    migration: ContainerMigrationRecord,
    event: ContainerMigrationEventInput
  ): Promise<void>
}

export interface ContainerMigrationTransactionRunner {
  transaction<T>(fn: (tx: ContainerMigrationTransaction) => Promise<T>): Promise<T>
}

export interface ContainerMigrationStore {
  withMigrationLock<T>(
    migrationId: string,
    fn: (runner: ContainerMigrationTransactionRunner) => Promise<T>
  ): Promise<T>
}

export interface ContainerMigrationStepResumption {
  status: ContainerMigrationStepStatus
  output: ContainerMigrationJsonObject | null
  cellOpId: string | null
  publicationCellId: string | null
  publicationRevision: number | null
}

export interface ContainerMigrationStepContext {
  migration: ContainerMigrationRecord
  stepKey: string
  attempt: number
  idempotencyKey: string
  input: ContainerMigrationJsonObject
  /** Persisted progress of this same attempt after a plane crash/restart. */
  resumption: ContainerMigrationStepResumption | null
}

export type ContainerMigrationStepResult =
  | {
      status: 'DONE'
      output?: ContainerMigrationJsonObject
      /** Target-cell age recipient discovered by the prepare step; persisted
       * with the DONE transition so backups/restores use it. */
      recipientPublicKey?: string
      cellOpId?: string
      publicationCellId?: string
      publicationRevision?: number
    }
  | {
      status: 'PENDING'
      output?: ContainerMigrationJsonObject
      cellOpId?: string
      publicationCellId?: string
      publicationRevision?: number
    }
  | {
      status: 'FAILED'
      error: {
        code: string
        message?: string
        retryable?: boolean
        details?: ContainerMigrationJsonObject
      }
      /** Move pre-cutover verification failures into rollback in the same
       * transaction that records the failed step evidence. */
      rollbackOnFailure?: boolean
      cellOpId?: string
      publicationCellId?: string
      publicationRevision?: number
    }
  | {
      status: 'CONFLICT'
      error: {
        code: string
        message?: string
        details?: ContainerMigrationJsonObject
      }
      cellOpId?: string
      publicationCellId?: string
      publicationRevision?: number
    }

export type ContainerMigrationStepExecutor = (
  context: ContainerMigrationStepContext
) => Promise<ContainerMigrationStepResult> | ContainerMigrationStepResult

export type ContainerMigrationStepExecutors = Partial<
  Record<ContainerMigrationState, ContainerMigrationStepExecutor>
>

/** Attempts per step before the driver stops retrying it. */
export const DEFAULT_CONTAINER_MIGRATION_MAX_STEP_ATTEMPTS = 3

export interface ContainerMigrationDriveOptions {
  now?: () => Date
  maxStepAttempts?: number
  retryBackoffMs?: number
}

export class ContainerMigrationConfirmationMismatchError extends Error {
  readonly code = 'OF_CONTAINER_MIGRATION_CONFIRMATION_MISMATCH'

  constructor() {
    super(
      'The endpoint diff changed since this migration was read; fetch the migration again before confirming cutover'
    )
    this.name = 'ContainerMigrationConfirmationMismatchError'
  }
}

export type ContainerMigrationDriveOutcome =
  | { kind: 'terminal'; state: ContainerMigrationState }
  | {
      kind: 'advanced'
      state: ContainerMigrationState
      stepKey: string
      attempt: number
      from: ContainerMigrationState
      to: ContainerMigrationState
    }
  | { kind: 'pending'; state: ContainerMigrationState; stepKey: string; attempt: number }
  | {
      kind: 'failed'
      state: ContainerMigrationState
      stepKey: string
      attempt: number
      retryable: boolean
      rollback?: boolean
    }
  | {
      kind: 'conflict'
      state: ContainerMigrationState
      stepKey: string
      attempt: number
      code: string
    }
  | { kind: 'waiting'; state: ContainerMigrationState; stepKey: string; retryAt: Date }
  | { kind: 'blocked'; state: ContainerMigrationState; stepKey: string; reason: string }
  | { kind: 'superseded'; state: ContainerMigrationState; stepKey: string; attempt: number }

interface PreparedExecution {
  kind: 'execute'
  migration: ContainerMigrationRecord
  stepKey: string
  attempt: number
  idempotencyKey: string
  input: ContainerMigrationJsonObject
  resumption: ContainerMigrationStepResumption | null
}

function resumptionOf(
  step: ContainerMigrationStepRecord | null
): ContainerMigrationStepResumption | null {
  if (!step) return null
  return {
    status: step.status,
    output: step.output,
    cellOpId: step.cellOpId,
    publicationCellId: step.publicationCellId,
    publicationRevision: step.publicationRevision,
  }
}

interface PrepareOptions {
  now: Date
  maxStepAttempts: number
  retryBackoffMs: number
}

type Preparation =
  | PreparedExecution
  | { kind: 'terminal'; state: ContainerMigrationState }
  | { kind: 'waiting'; state: ContainerMigrationState; stepKey: string; retryAt: Date }
  | { kind: 'blocked'; state: ContainerMigrationState; stepKey: string; reason: string }

export function canonicalContainerMigrationJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalContainerMigrationJson(entry ?? null)).join(',')}]`
  }
  const object = value as Record<string, unknown>
  return `{${Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalContainerMigrationJson(object[key])}`)
    .join(',')}}`
}

export function containerMigrationInputHash(input: ContainerMigrationJsonObject): string {
  return createHash('sha256').update(canonicalContainerMigrationJson(input)).digest('hex')
}

function buildStepInput(
  migration: ContainerMigrationRecord,
  stepKey: string
): ContainerMigrationJsonObject {
  return {
    version: 1,
    migrationId: migration.migrationId,
    containerId: migration.containerId,
    teamId: migration.teamId,
    environmentId: migration.environmentId,
    sourceCellId: migration.sourceCellId,
    targetCellId: migration.targetCellId,
    state: migration.state,
    stepKey,
    deploymentId: migration.deploymentId,
    imageDigest: migration.imageDigest,
    specSha256: migration.specSha256,
    envSnapshotId: migration.envSnapshotId,
    sourceCommit: migration.sourceCommit,
    rollbackOriginState: migration.rollbackOriginState,
    // Cutover idempotency is bound to the exact endpoint plan the operator
    // confirmed. Refreshing that plan (or clearing the digest after a stale
    // plan is detected) must therefore supersede the in-flight cutover step
    // rather than reusing evidence gathered for a different endpoint.
    ...(stepKey === 'cutover'
      ? {
          publicTcpPlan: migration.publicTcpPlan,
          confirmationDigest: migration.confirmationDigest,
        }
      : {}),
  }
}

function cleanObject(
  value: ContainerMigrationJsonObject | undefined
): ContainerMigrationJsonObject {
  return sanitizeDetails(value ?? {})
}

function normalizeStepError(
  error:
    | {
        code: string
        message?: string
        retryable?: boolean
        details?: ContainerMigrationJsonObject
      }
    | undefined,
  fallbackCode: string,
  fallbackRetryable: boolean
): ContainerMigrationStepError {
  const requested = error?.code.slice(0, 128) || fallbackCode
  return {
    code: /^[A-Z][A-Z0-9_]{0,127}$/.test(requested) ? requested : fallbackCode,
    message: (error?.message ?? '').slice(0, 1024),
    retryable: error?.retryable ?? fallbackRetryable,
    details: cleanObject(error?.details),
  }
}

function errorFromThrown(error: unknown): ContainerMigrationStepError {
  const message = error instanceof Error ? error.message : String(error)
  return {
    code: 'EXECUTOR_ERROR',
    message: message.slice(0, 1024),
    retryable: true,
    details: {},
  }
}

function retryDelayMs(attempt: number, baseMs: number): number {
  return Math.min(baseMs * 2 ** Math.max(0, attempt - 1), 15 * 60_000)
}

async function supersedeMismatchedActiveStep(
  tx: ContainerMigrationTransaction,
  migration: ContainerMigrationRecord,
  step: ContainerMigrationStepRecord
): Promise<void> {
  await tx.updateStepAttempt(step.stepKey, step.attempt, {
    status: 'SKIPPED',
    output: step.output,
    error: step.error,
    finished: true,
  })
  await tx.appendMigrationEvent(migration, {
    kind: 'step',
    stepKey: step.stepKey,
    attempt: step.attempt,
    status: 'SKIPPED',
    details: { reason: 'input-changed' },
  })
}

async function prepareStep(
  tx: ContainerMigrationTransaction,
  migrationId: string,
  options: PrepareOptions
): Promise<Preparation> {
  const migration = await tx.getMigrationForUpdate()
  if (!migration) throw new Error(`container migration not found: ${migrationId}`)
  if (isTerminalContainerMigrationState(migration.state)) {
    return { kind: 'terminal', state: migration.state }
  }

  const stepKey = migration.state
  const input = buildStepInput(migration, stepKey)
  const inputHash = containerMigrationInputHash(input)
  const latest = await tx.latestStep(stepKey)

  if (latest?.status === 'CONFLICT') {
    return {
      kind: 'blocked',
      state: migration.state,
      stepKey,
      reason: latest.error?.code ?? 'CONFLICT',
    }
  }

  if (latest?.status === 'FAILED') {
    const retryable = latest.error?.retryable !== false
    if (!retryable || latest.attempt >= options.maxStepAttempts) {
      return {
        kind: 'blocked',
        state: migration.state,
        stepKey,
        reason: retryable ? 'max-attempts' : (latest.error?.code ?? 'FAILED'),
      }
    }
    const finishedAt = latest.finishedAt ?? options.now
    const delayMs = retryDelayMs(latest.attempt, options.retryBackoffMs)
    const retryAt = new Date(finishedAt.getTime() + delayMs)
    // Zero backoff means "retry now". Postgres timestamps have microsecond
    // precision while the caller's clock is millisecond precision, so an
    // exact equality check would sometimes report a wait of a fraction of a
    // millisecond that no later clock tick could observe.
    if (delayMs > 0 && retryAt.getTime() > options.now.getTime()) {
      return { kind: 'waiting', state: migration.state, stepKey, retryAt }
    }
  }

  if (
    latest &&
    (latest.status === 'RUNNING' || latest.status === 'PENDING') &&
    latest.inputHash !== inputHash
  ) {
    await supersedeMismatchedActiveStep(tx, migration, latest)
  }

  const reusable =
    latest &&
    latest.inputHash === inputHash &&
    (latest.status === 'RUNNING' || latest.status === 'PENDING')
      ? latest
      : null

  if (reusable) {
    return {
      kind: 'execute',
      migration,
      stepKey,
      attempt: reusable.attempt,
      idempotencyKey: reusable.idempotencyKey,
      input: reusable.input,
      resumption: resumptionOf(reusable),
    }
  }

  if (latest?.status === 'DONE' && latest.inputHash === inputHash) {
    return {
      kind: 'execute',
      migration,
      stepKey,
      attempt: latest.attempt,
      idempotencyKey: latest.idempotencyKey,
      input: latest.input,
      resumption: resumptionOf(latest),
    }
  }

  const attempt = (latest?.attempt ?? 0) + 1
  const idempotencyKey = `${migration.migrationId}:${stepKey}:${attempt}`
  const now = options.now
  const step: ContainerMigrationStepRecord = {
    migrationId: migration.migrationId,
    stepKey,
    attempt,
    inputHash,
    input,
    status: 'RUNNING',
    idempotencyKey,
    cellOpId: null,
    publicationCellId: null,
    publicationRevision: null,
    output: null,
    error: null,
    createdAt: now,
    startedAt: now,
    finishedAt: null,
  }
  await tx.insertStepAttempt(step)
  await tx.appendMigrationEvent(migration, {
    kind: 'step',
    stepKey,
    attempt,
    status: 'RUNNING',
    details: { inputHash },
  })
  return { kind: 'execute', migration, stepKey, attempt, idempotencyKey, input, resumption: null }
}

function cleanResult(result: ContainerMigrationStepResult): ContainerMigrationStepResult {
  if (result.status === 'DONE') {
    return {
      ...result,
      output: cleanObject(result.output),
      ...(result.recipientPublicKey === undefined
        ? {}
        : { recipientPublicKey: result.recipientPublicKey }),
    }
  }
  if (result.status === 'PENDING') {
    return {
      status: 'PENDING',
      ...(result.output === undefined ? {} : { output: cleanObject(result.output) }),
      ...(result.cellOpId === undefined ? {} : { cellOpId: result.cellOpId }),
      ...(result.publicationCellId === undefined
        ? {}
        : { publicationCellId: result.publicationCellId }),
      ...(result.publicationRevision === undefined
        ? {}
        : { publicationRevision: result.publicationRevision }),
    }
  }
  if (result.status === 'FAILED') {
    return {
      status: 'FAILED',
      error: {
        code: result.error.code,
        message: result.error.message,
        retryable: result.error.retryable,
        details: cleanObject(result.error.details),
      },
      ...(result.rollbackOnFailure === true ? { rollbackOnFailure: true } : {}),
      ...(result.cellOpId === undefined ? {} : { cellOpId: result.cellOpId }),
      ...(result.publicationCellId === undefined
        ? {}
        : { publicationCellId: result.publicationCellId }),
      ...(result.publicationRevision === undefined
        ? {}
        : { publicationRevision: result.publicationRevision }),
    }
  }
  return {
    status: 'CONFLICT',
    error: {
      code: result.error.code,
      message: result.error.message,
      details: cleanObject(result.error.details),
    },
    ...(result.cellOpId === undefined ? {} : { cellOpId: result.cellOpId }),
    ...(result.publicationCellId === undefined
      ? {}
      : { publicationCellId: result.publicationCellId }),
    ...(result.publicationRevision === undefined
      ? {}
      : { publicationRevision: result.publicationRevision }),
  }
}

async function settleExecution(
  tx: ContainerMigrationTransaction,
  prepared: PreparedExecution,
  result: ContainerMigrationStepResult,
  now: Date
): Promise<ContainerMigrationDriveOutcome> {
  const migration = await tx.getMigrationForUpdate()
  if (!migration)
    throw new Error(`container migration not found: ${prepared.migration.migrationId}`)
  const stateMatches = migration.state === prepared.migration.state
  const base = {
    state: migration.state,
    stepKey: prepared.stepKey,
    attempt: prepared.attempt,
  }

  if (result.status === 'PENDING') {
    const output =
      result.output === undefined
        ? (prepared.resumption?.output ?? null)
        : cleanObject(result.output)
    const cellOpId = result.cellOpId ?? prepared.resumption?.cellOpId ?? null
    const publicationCellId =
      result.publicationCellId ?? prepared.resumption?.publicationCellId ?? null
    const publicationRevision =
      result.publicationRevision ?? prepared.resumption?.publicationRevision ?? null
    // A periodic reconciler may observe the same unfinished external evidence
    // many times, and a tenant-controlled workload can make that evidence
    // change on every sweep by flapping readiness. Persist the latest progress
    // on the step row, but append the PENDING event only on the transition into
    // PENDING. Otherwise polling would grow the shared append-only event table
    // without bound even though the step never reached a new status.
    const previousPending = prepared.resumption?.status === 'PENDING' ? prepared.resumption : null
    const unchanged =
      previousPending !== null &&
      canonicalContainerMigrationJson(previousPending.output) ===
        canonicalContainerMigrationJson(output) &&
      previousPending.cellOpId === cellOpId &&
      previousPending.publicationCellId === publicationCellId &&
      previousPending.publicationRevision === publicationRevision
    if (!unchanged) {
      await tx.updateStepAttempt(prepared.stepKey, prepared.attempt, {
        status: 'PENDING',
        output,
        error: null,
        cellOpId,
        publicationCellId,
        publicationRevision,
        finished: false,
      })
      if (previousPending === null) {
        await tx.appendMigrationEvent(migration, {
          kind: 'step',
          stepKey: prepared.stepKey,
          attempt: prepared.attempt,
          status: 'PENDING',
          details: { output },
        })
      }
    }
    return { kind: 'pending', ...base }
  }

  if (result.status === 'FAILED') {
    const error = normalizeStepError(result.error, 'STEP_FAILED', true)
    await tx.updateStepAttempt(prepared.stepKey, prepared.attempt, {
      status: 'FAILED',
      output: null,
      error,
      cellOpId: result.cellOpId ?? prepared.resumption?.cellOpId ?? null,
      publicationCellId: result.publicationCellId ?? prepared.resumption?.publicationCellId ?? null,
      publicationRevision:
        result.publicationRevision ?? prepared.resumption?.publicationRevision ?? null,
      finished: true,
    })
    const rollback =
      result.rollbackOnFailure === true &&
      canTransitionContainerMigration(migration.state, 'rolling-back')
    const updated = {
      ...migration,
      ...(rollback
        ? {
            state: 'rolling-back' as const,
            rollbackOriginState: migration.state,
          }
        : {}),
      errorCode: error.code,
      errorMessage: error.message,
      retryCount: migration.retryCount + 1,
      updatedAt: now,
    }
    await tx.updateMigration(updated)
    await tx.appendMigrationEvent(migration, {
      kind: 'step',
      stepKey: prepared.stepKey,
      attempt: prepared.attempt,
      status: 'FAILED',
      details: { error },
    })
    if (rollback) {
      await tx.appendMigrationEvent(updated, {
        kind: 'state',
        state: 'rolling-back',
        details: {
          from: migration.state,
          to: 'rolling-back',
          reason: 'verification-failed',
          stepKey: prepared.stepKey,
          attempt: prepared.attempt,
        },
        actorKind: 'system',
        actorId: 'container-migration-driver',
        auditPlatform: true,
        auditOutcome: 'success',
      })
    }
    return {
      kind: 'failed',
      ...base,
      state: updated.state,
      retryable: rollback ? false : error.retryable,
      ...(rollback ? { rollback: true } : {}),
    }
  }

  if (result.status === 'CONFLICT') {
    const error = normalizeStepError(result.error, 'STEP_CONFLICT', false)
    await tx.updateStepAttempt(prepared.stepKey, prepared.attempt, {
      status: 'CONFLICT',
      output: null,
      error,
      cellOpId: result.cellOpId ?? prepared.resumption?.cellOpId ?? null,
      publicationCellId: result.publicationCellId ?? prepared.resumption?.publicationCellId ?? null,
      publicationRevision:
        result.publicationRevision ?? prepared.resumption?.publicationRevision ?? null,
      finished: true,
    })
    await tx.updateMigration({
      ...migration,
      errorCode: error.code,
      errorMessage: error.message,
      conflict: error.details,
      updatedAt: now,
    })
    await tx.appendMigrationEvent(migration, {
      kind: 'step',
      stepKey: prepared.stepKey,
      attempt: prepared.attempt,
      status: 'CONFLICT',
      details: { error },
    })
    return { kind: 'conflict', ...base, code: error.code }
  }

  const output = cleanObject(result.output)
  await tx.updateStepAttempt(prepared.stepKey, prepared.attempt, {
    status: 'DONE',
    output,
    error: null,
    cellOpId: result.cellOpId ?? null,
    publicationCellId: result.publicationCellId ?? null,
    publicationRevision: result.publicationRevision ?? null,
    finished: true,
  })
  await tx.appendMigrationEvent(migration, {
    kind: 'step',
    stepKey: prepared.stepKey,
    attempt: prepared.attempt,
    status: 'DONE',
    details: { output },
  })

  if (!stateMatches) {
    return { kind: 'superseded', ...base }
  }

  const target = nextContainerMigrationState(migration.state)
  if (!target) throw new Error(`container migration state has no successor: ${migration.state}`)
  assertContainerMigrationTransition(migration.state, target)
  const terminal = isTerminalContainerMigrationState(target)
  const transitioned = {
    ...migration,
    state: target,
    recipientPublicKey: result.recipientPublicKey ?? migration.recipientPublicKey,
    errorCode: null,
    errorMessage: null,
    conflict: null,
    terminalAt: terminal ? now : migration.terminalAt,
    updatedAt: now,
  }
  await tx.updateMigration(transitioned)
  await tx.appendMigrationEvent(transitioned, {
    kind: 'state',
    state: target,
    details: {
      from: migration.state,
      to: target,
      stepKey: prepared.stepKey,
      attempt: prepared.attempt,
    },
    actorKind: 'system',
    actorId: 'container-migration-driver',
    auditPlatform: true,
    auditOutcome: 'success',
  })
  return {
    kind: 'advanced',
    ...base,
    from: migration.state,
    to: target,
  }
}

export async function driveContainerMigrationOnce(
  store: ContainerMigrationStore,
  migrationId: string,
  executors: ContainerMigrationStepExecutors,
  options: ContainerMigrationDriveOptions = {}
): Promise<ContainerMigrationDriveOutcome> {
  const now = options.now?.() ?? new Date()
  const prepareOptions = {
    now,
    maxStepAttempts: options.maxStepAttempts ?? DEFAULT_CONTAINER_MIGRATION_MAX_STEP_ATTEMPTS,
    retryBackoffMs: options.retryBackoffMs ?? 1_000,
  }
  return store.withMigrationLock(migrationId, async (runner) => {
    const prepared = await runner.transaction((tx) => prepareStep(tx, migrationId, prepareOptions))
    if (prepared.kind !== 'execute') return prepared

    const executor = executors[prepared.migration.state]
    let result: ContainerMigrationStepResult
    if (!executor) {
      result = {
        status: 'FAILED',
        error: {
          code: 'EXECUTOR_MISSING',
          message: `no executor registered for ${prepared.migration.state}`,
          retryable: false,
        },
      }
    } else {
      try {
        result = cleanResult(
          await executor({
            migration: prepared.migration,
            stepKey: prepared.stepKey,
            attempt: prepared.attempt,
            idempotencyKey: prepared.idempotencyKey,
            input: prepared.input,
            resumption: prepared.resumption,
          })
        )
      } catch (error) {
        // ignore: the thrown error becomes a retryable FAILED step result that settleExecution persists and audits
        result = { status: 'FAILED', error: errorFromThrown(error) }
      }
    }

    return runner.transaction((tx) => settleExecution(tx, prepared, result, now))
  })
}

export async function driveContainerMigration(
  store: ContainerMigrationStore,
  migrationId: string,
  executors: ContainerMigrationStepExecutors,
  options: ContainerMigrationDriveOptions & { maxSteps?: number } = {}
): Promise<ContainerMigrationDriveOutcome> {
  const maxSteps = options.maxSteps ?? 16
  let outcome: ContainerMigrationDriveOutcome | null = null
  for (let count = 0; count < maxSteps; count += 1) {
    outcome = await driveContainerMigrationOnce(store, migrationId, executors, options)
    if (outcome.kind !== 'advanced') return outcome
  }
  return outcome ?? { kind: 'blocked', state: 'planned', stepKey: '', reason: 'not-started' }
}

/**
 * Record the operator's cutover confirmation and enter `cutover`. The
 * confirmation digest binds the exact endpoint diff the operator reviewed;
 * the caller (the management API) verifies it against the planned diff
 * before invoking this. The placement transaction is still the point of no
 * return; if it invalidates a stale endpoint plan before changing ownership,
 * the migration first returns to `awaiting-cutover` for a new confirmation.
 */
export async function confirmContainerMigrationCutover(
  store: ContainerMigrationStore,
  migrationId: string,
  input: {
    confirmationDigest: string
    actorKind?: AuditActorKind
    actorId?: string
  }
): Promise<ContainerMigrationRecord> {
  return store.withMigrationLock(migrationId, async (runner) =>
    runner.transaction(async (tx) => {
      const migration = await tx.getMigrationForUpdate()
      if (!migration) throw new Error(`container migration not found: ${migrationId}`)
      assertContainerMigrationTransition(migration.state, 'cutover')
      // Verify the digest under the same migration lock that serializes the
      // cutover executor. The route performs this comparison as well, but a
      // confirmation read before a concurrent endpoint-plan refresh must not
      // be able to slip in afterwards with the stale digest.
      const expectedDigest = containerMigrationInputHash({
        targetCellId: migration.targetCellId,
        publicTcpPlan: migration.publicTcpPlan,
      })
      if (input.confirmationDigest !== expectedDigest)
        throw new ContainerMigrationConfirmationMismatchError()
      const now = new Date()
      const updated = {
        ...migration,
        state: 'cutover' as const,
        confirmationDigest: input.confirmationDigest,
        errorCode: null,
        errorMessage: null,
        conflict: null,
        updatedAt: now,
      }
      await tx.updateMigration(updated)
      await tx.appendMigrationEvent(updated, {
        kind: 'state',
        state: 'cutover',
        details: {
          from: migration.state,
          to: 'cutover',
          confirmationDigest: input.confirmationDigest,
        },
        actorKind: input.actorKind ?? migration.actorKind,
        actorId: input.actorId ?? migration.actorId,
        auditPlatform: true,
        auditOutcome: 'success',
      })
      return updated
    })
  )
}

export async function requestContainerMigrationRollback(
  store: ContainerMigrationStore,
  migrationId: string,
  input: {
    reason?: string
    actorKind?: AuditActorKind
    actorId?: string
  } = {}
): Promise<ContainerMigrationRecord> {
  return store.withMigrationLock(migrationId, async (runner) =>
    runner.transaction(async (tx) => {
      const migration = await tx.getMigrationForUpdate()
      if (!migration) throw new Error(`container migration not found: ${migrationId}`)
      assertContainerMigrationTransition(migration.state, 'rolling-back')
      const now = new Date()
      const updated = {
        ...migration,
        state: 'rolling-back' as const,
        rollbackOriginState: migration.state,
        errorCode: null,
        errorMessage: null,
        conflict: null,
        updatedAt: now,
      }
      await tx.updateMigration(updated)
      await tx.appendMigrationEvent(updated, {
        kind: 'state',
        state: 'rolling-back',
        details: {
          from: migration.state,
          to: 'rolling-back',
          reason: (input.reason ?? '').slice(0, 1024),
        },
        actorKind: input.actorKind ?? migration.actorKind,
        actorId: input.actorId ?? migration.actorId,
        auditPlatform: true,
        auditOutcome: 'success',
      })
      // Endpoint-plan invalidation can hand a cutover attempt back to
      // `awaiting-cutover` while that attempt is still pending. Abandoning the
      // migration must finish both the origin step and that otherwise orphaned
      // future-state attempt; normally there is only the origin step.
      const activeStepKeys = new Set([migration.state])
      if (migration.state === 'awaiting-cutover') activeStepKeys.add('cutover')
      for (const stepKey of activeStepKeys) {
        const activeStep = await tx.latestStep(stepKey)
        if (
          activeStep &&
          activeStep.stepKey === stepKey &&
          (activeStep.status === 'PENDING' || activeStep.status === 'RUNNING')
        ) {
          await tx.updateStepAttempt(activeStep.stepKey, activeStep.attempt, {
            status: 'ROLLED_BACK',
            output: activeStep.output,
            error: activeStep.error,
            cellOpId: activeStep.cellOpId,
            publicationCellId: activeStep.publicationCellId,
            publicationRevision: activeStep.publicationRevision,
            finished: true,
          })
          await tx.appendMigrationEvent(migration, {
            kind: 'step',
            stepKey: activeStep.stepKey,
            attempt: activeStep.attempt,
            status: 'ROLLED_BACK',
            details: { reason: 'rollback-requested' },
            actorKind: input.actorKind ?? migration.actorKind,
            actorId: input.actorId ?? migration.actorId,
          })
        }
      }
      return updated
    })
  )
}
