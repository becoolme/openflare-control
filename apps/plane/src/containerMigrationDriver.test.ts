import { describe, expect, it } from 'vitest'
import {
  confirmContainerMigrationCutover,
  containerMigrationInputHash,
  driveContainerMigrationOnce,
  requestContainerMigrationRollback,
  type ContainerMigrationEventInput,
  type ContainerMigrationRecord,
  type ContainerMigrationStepExecutors,
  type ContainerMigrationStepRecord,
  type ContainerMigrationStore,
  type ContainerMigrationTransaction,
} from './containerMigrationDriver.js'
import {
  assertContainerMigrationTransition,
  canTransitionContainerMigration,
  ContainerMigrationTransitionError,
  nextContainerMigrationState,
  type ContainerMigrationState,
} from './containerMigrationState.js'

function clone<T>(value: T): T {
  return structuredClone(value)
}

class MemoryTransaction implements ContainerMigrationTransaction {
  constructor(private readonly store: MemoryStore) {}

  async getMigrationForUpdate(): Promise<ContainerMigrationRecord | null> {
    return clone(this.store.migration)
  }

  async latestStep(stepKey: string): Promise<ContainerMigrationStepRecord | null> {
    const steps = this.store.steps
      .filter((step) => step.stepKey === stepKey)
      .sort((a, b) => b.attempt - a.attempt)
    return steps[0] ? clone(steps[0]) : null
  }

  async insertStepAttempt(step: ContainerMigrationStepRecord): Promise<void> {
    this.store.steps.push(clone(step))
  }

  async updateStepAttempt(
    stepKey: string,
    attempt: number,
    patch: {
      status: ContainerMigrationStepRecord['status']
      output?: ContainerMigrationStepRecord['output']
      error?: ContainerMigrationStepRecord['error']
      cellOpId?: string | null
      publicationCellId?: string | null
      publicationRevision?: number | null
      finished: boolean
    }
  ): Promise<void> {
    const step = this.store.steps.find(
      (entry) => entry.stepKey === stepKey && entry.attempt === attempt
    )
    if (!step) throw new Error('step missing')
    step.status = patch.status
    step.output = patch.output ?? null
    step.error = patch.error ?? null
    step.cellOpId = patch.cellOpId ?? null
    step.publicationCellId = patch.publicationCellId ?? null
    step.publicationRevision = patch.publicationRevision ?? null
    step.finishedAt = patch.finished ? new Date() : null
  }

  async updateMigration(migration: ContainerMigrationRecord): Promise<void> {
    if (this.store.failNextMigrationUpdate) {
      this.store.failNextMigrationUpdate = false
      throw new Error('simulated crash before transition commit')
    }
    this.store.migration = clone(migration)
  }

  async appendMigrationEvent(
    migration: ContainerMigrationRecord,
    event: ContainerMigrationEventInput
  ): Promise<void> {
    this.store.events.push({ migrationId: migration.migrationId, event: clone(event) })
  }
}

class MemoryStore implements ContainerMigrationStore {
  readonly steps: ContainerMigrationStepRecord[] = []
  readonly events: { migrationId: string; event: ContainerMigrationEventInput }[] = []
  failNextMigrationUpdate = false

  constructor(public migration: ContainerMigrationRecord) {}

  async withMigrationLock<T>(
    migrationId: string,
    fn: (runner: {
      transaction<TX>(fn: (tx: ContainerMigrationTransaction) => Promise<TX>): Promise<TX>
    }) => Promise<T>
  ): Promise<T> {
    if (migrationId !== this.migration.migrationId) throw new Error('migration missing')
    return fn({
      transaction: async (callback) => {
        const snapshot = {
          migration: clone(this.migration),
          steps: clone(this.steps),
          events: clone(this.events),
        }
        try {
          return await callback(new MemoryTransaction(this))
        } catch (error) {
          this.migration = snapshot.migration
          this.steps.splice(0, this.steps.length, ...snapshot.steps)
          this.events.splice(0, this.events.length, ...snapshot.events)
          throw error
        }
      },
    })
  }
}

function migrationFixture(state: ContainerMigrationState = 'planned'): ContainerMigrationRecord {
  const now = new Date('2026-01-01T00:00:00.000Z')
  return {
    migrationId: 'mig_test',
    containerId: 'ctr_test',
    teamId: 'team_test',
    environmentId: 'env_test',
    sourceCellId: 'cell_source',
    targetCellId: 'cell_target',
    state,
    deploymentId: 'dep_test',
    imageDigest: 'a'.repeat(64),
    specSha256: 'b'.repeat(64),
    envSnapshotId: 'snap_test',
    recipientPublicKey: null,
    sourceCommit: null,
    callerKey: 'caller-test',
    publicTcpPlan: {},
    confirmationDigest: null,
    cutoverMode: 'manual',
    sourceRetentionHours: 24,
    sourceRetainUntil: null,
    sourceCleanupState: 'pending',
    errorCode: null,
    errorMessage: null,
    conflict: null,
    retryCount: 0,
    rollbackOriginState: null,
    originKind: 'migration',
    actorKind: 'member',
    actorId: 'operator',
    createdAt: now,
    updatedAt: now,
    terminalAt: null,
  }
}

const executableStates = [
  'planned',
  'quiescing',
  'moving-data',
  'deploying',
  'verifying',
  'awaiting-cutover',
  'cutover',
  'rolling-back',
] as const satisfies readonly ContainerMigrationState[]

const forwardStates = executableStates.filter((state) => state !== 'rolling-back')

interface ExecutorLedger {
  invocations: { state: ContainerMigrationState; idempotencyKey: string }[]
  sideEffects: Map<string, { output: Record<string, unknown> }>
}

function recordingExecutors(ledger: ExecutorLedger): ContainerMigrationStepExecutors {
  const executors: ContainerMigrationStepExecutors = {}
  for (const state of executableStates) {
    executors[state] = (context) => {
      ledger.invocations.push({ state, idempotencyKey: context.idempotencyKey })
      if (!ledger.sideEffects.has(context.idempotencyKey)) {
        ledger.sideEffects.set(context.idempotencyKey, {
          output: { state, stepKey: context.stepKey },
        })
      }
      return {
        status: 'DONE',
        output: ledger.sideEffects.get(context.idempotencyKey)?.output,
      }
    }
  }
  return executors
}

function newLedger(): ExecutorLedger {
  return { invocations: [], sideEffects: new Map() }
}

describe('container migration state machine', () => {
  it('accepts exactly the unconditional forward path and pre-cutover rollback edges', () => {
    const path = [
      'planned',
      'quiescing',
      'moving-data',
      'deploying',
      'verifying',
      'awaiting-cutover',
      'cutover',
      'done',
    ] as const satisfies readonly ContainerMigrationState[]
    for (let index = 0; index < path.length - 1; index += 1) {
      expect(canTransitionContainerMigration(path[index]!, path[index + 1]!)).toBe(true)
    }
    for (const origin of path.slice(0, -2)) {
      expect(canTransitionContainerMigration(origin, 'rolling-back')).toBe(true)
    }
    expect(canTransitionContainerMigration('rolling-back', 'rolled-back')).toBe(true)
  })

  it.each([
    ['planned', 'moving-data'],
    ['quiescing', 'planned'],
    ['deploying', 'done'],
    ['awaiting-cutover', 'done'],
    ['cutover', 'rolling-back'],
    ['done', 'rolling-back'],
    ['rolling-back', 'planned'],
    ['rolled-back', 'rolling-back'],
    ['planned', 'planned'],
  ] as const)('rejects invalid transition %s → %s', (from, to) => {
    expect(canTransitionContainerMigration(from, to)).toBe(false)
    expect(() => assertContainerMigrationTransition(from, to)).toThrow(
      ContainerMigrationTransitionError
    )
  })
})

describe('container migration driver', () => {
  for (const [stateIndex, crashState] of forwardStates.entries()) {
    it(`resumes ${crashState} after a crash before the transition commit`, async () => {
      const store = new MemoryStore(migrationFixture())
      const ledger = newLedger()
      let executors = recordingExecutors(ledger)

      for (let index = 0; index < stateIndex; index += 1) {
        const outcome = await driveContainerMigrationOnce(store, 'mig_test', executors)
        expect(outcome.kind).toBe('advanced')
      }

      store.failNextMigrationUpdate = true
      await expect(driveContainerMigrationOnce(store, 'mig_test', executors)).rejects.toThrow(
        'simulated crash before transition commit'
      )
      expect(store.migration.state).toBe(crashState)
      expect(store.steps.find((step) => step.stepKey === crashState)?.status).toBe('RUNNING')

      executors = recordingExecutors(ledger)
      const resumed = await driveContainerMigrationOnce(store, 'mig_test', executors)
      expect(resumed).toMatchObject({
        kind: 'advanced',
        from: crashState,
        to: nextContainerMigrationState(crashState),
      })

      const invocations = ledger.invocations.filter((entry) => entry.state === crashState)
      expect(invocations).toHaveLength(2)
      expect(new Set(invocations.map((entry) => entry.idempotencyKey)).size).toBe(1)
      const idempotencyKey = invocations[0]?.idempotencyKey
      expect(idempotencyKey).toBe(`mig_test:${crashState}:1`)
      expect(ledger.sideEffects.has(idempotencyKey!)).toBe(true)
      expect(store.steps.filter((step) => step.stepKey === crashState)).toHaveLength(1)
      expect(store.steps[0]?.status).toBe('DONE')
    })
  }

  it('keeps one idempotency key while a step is pending', async () => {
    const store = new MemoryStore(migrationFixture())
    const keys: string[] = []
    let calls = 0
    const executors: ContainerMigrationStepExecutors = {
      planned: (context) => {
        keys.push(context.idempotencyKey)
        calls += 1
        return calls === 1
          ? { status: 'PENDING', output: { waiting: true } }
          : { status: 'DONE', output: { waiting: false } }
      },
    }

    const pending = await driveContainerMigrationOnce(store, 'mig_test', executors)
    expect(pending).toMatchObject({ kind: 'pending', stepKey: 'planned', attempt: 1 })
    const done = await driveContainerMigrationOnce(store, 'mig_test', executors)
    expect(done).toMatchObject({ kind: 'advanced', from: 'planned', to: 'quiescing' })
    expect(keys).toEqual(['mig_test:planned:1', 'mig_test:planned:1'])
    expect(store.steps).toHaveLength(1)
    expect(store.steps[0]?.status).toBe('DONE')
  })

  it('bounds PENDING progress events when readiness flaps on every sweep', async () => {
    const store = new MemoryStore(migrationFixture('verifying'))
    let polls = 0
    const executors: ContainerMigrationStepExecutors = {
      verifying: () => {
        polls += 1
        // A tenant-controlled workload alternates ready and not-ready, so
        // every reconciler sweep observes a different output.
        return {
          status: 'PENDING',
          output: { waiting: 'target-health', readyReplicas: polls % 2, desiredReplicas: 2 },
        }
      },
    }

    for (let sweep = 0; sweep < 25; sweep += 1) {
      const outcome = await driveContainerMigrationOnce(store, 'mig_test', executors)
      expect(outcome).toMatchObject({ kind: 'pending', stepKey: 'verifying', attempt: 1 })
    }

    // The step row keeps the latest progress, but the shared append-only event
    // table only records the transition into PENDING, not one row per sweep.
    expect(store.steps).toHaveLength(1)
    expect(store.steps[0]).toMatchObject({
      status: 'PENDING',
      output: { waiting: 'target-health', readyReplicas: 1, desiredReplicas: 2 },
    })
    expect(
      store.events.filter(
        (entry) => entry.event.kind === 'step' && entry.event.status === 'PENDING'
      )
    ).toHaveLength(1)
    expect(store.events).toHaveLength(2)
  })

  it('records a retryable failure and retries as a new attempt after backoff', async () => {
    const store = new MemoryStore(migrationFixture())
    let calls = 0
    const executors: ContainerMigrationStepExecutors = {
      planned: (context) => {
        calls += 1
        if (calls === 1) {
          return {
            status: 'FAILED',
            error: { code: 'SOURCE_BUSY', message: 'source busy', retryable: true },
          }
        }
        return { status: 'DONE', output: { attempt: context.attempt } }
      },
    }

    const failed = await driveContainerMigrationOnce(store, 'mig_test', executors, {
      retryBackoffMs: 60_000,
    })
    expect(failed).toMatchObject({ kind: 'failed', retryable: true, attempt: 1 })
    expect(store.migration.retryCount).toBe(1)
    expect(store.steps[0]?.status).toBe('FAILED')

    const waiting = await driveContainerMigrationOnce(store, 'mig_test', executors, {
      retryBackoffMs: 60_000,
    })
    expect(waiting.kind).toBe('waiting')

    const first = store.steps[0]
    if (first) first.finishedAt = new Date(Date.now() - 120_000)
    const retried = await driveContainerMigrationOnce(store, 'mig_test', executors, {
      retryBackoffMs: 60_000,
    })
    expect(retried).toMatchObject({ kind: 'advanced', attempt: 2 })
    expect(store.steps).toHaveLength(2)
    expect(store.steps.map((step) => step.idempotencyKey)).toEqual([
      'mig_test:planned:1',
      'mig_test:planned:2',
    ])
    expect(store.migration.errorCode).toBeNull()
  })

  it('stops a non-retryable failure instead of looping forever', async () => {
    const store = new MemoryStore(migrationFixture())
    const executors: ContainerMigrationStepExecutors = {
      planned: () => ({
        status: 'FAILED',
        error: { code: 'BAD_INPUT', message: 'bad input', retryable: false },
      }),
    }
    const failed = await driveContainerMigrationOnce(store, 'mig_test', executors)
    expect(failed).toMatchObject({ kind: 'failed', retryable: false })
    const blocked = await driveContainerMigrationOnce(store, 'mig_test', executors)
    expect(blocked).toMatchObject({ kind: 'blocked', reason: 'BAD_INPUT' })
    expect(store.steps).toHaveLength(1)
  })

  it('writes step and state audit events for one committed transition', async () => {
    const store = new MemoryStore(migrationFixture())
    const outcome = await driveContainerMigrationOnce(
      store,
      'mig_test',
      recordingExecutors(newLedger())
    )
    expect(outcome.kind).toBe('advanced')

    const stepEvents = store.events.filter((entry) => entry.event.kind === 'step')
    expect(stepEvents.map((entry) => entry.event.status)).toEqual(['RUNNING', 'DONE'])
    const stateEvents = store.events.filter((entry) => entry.event.kind === 'state')
    expect(stateEvents).toHaveLength(1)
    expect(stateEvents[0]?.event).toMatchObject({
      state: 'quiescing',
      auditPlatform: true,
      auditOutcome: 'success',
      actorKind: 'system',
      actorId: 'container-migration-driver',
    })
    expect(stateEvents[0]?.event.details).toMatchObject({
      from: 'planned',
      to: 'quiescing',
      stepKey: 'planned',
      attempt: 1,
    })
  })

  it('preserves pending output and publication evidence across a plane restart', async () => {
    const store = new MemoryStore(migrationFixture())
    const seen: (unknown | null)[] = []
    let calls = 0
    const executors: ContainerMigrationStepExecutors = {
      planned: (context) => {
        calls += 1
        seen.push(context.resumption)
        if (calls === 1) {
          return {
            status: 'PENDING',
            output: { phase: 'published' },
            publicationCellId: 'cell_target',
            publicationRevision: 42,
          }
        }
        return { status: 'PENDING' }
      },
    }

    const first = await driveContainerMigrationOnce(store, 'mig_test', executors)
    expect(first.kind).toBe('pending')
    const second = await driveContainerMigrationOnce(store, 'mig_test', executors)
    expect(second.kind).toBe('pending')
    expect(seen[1]).toMatchObject({
      output: { phase: 'published' },
      publicationCellId: 'cell_target',
      publicationRevision: 42,
    })
    expect(store.steps[0]).toMatchObject({
      output: { phase: 'published' },
      publicationCellId: 'cell_target',
      publicationRevision: 42,
    })
    // An unchanged repeat poll is progress-free: it must not append another
    // event when the periodic reconciler is driving the migration.
    expect(
      store.events.filter(
        (entry) => entry.event.kind === 'step' && entry.event.status === 'PENDING'
      )
    ).toHaveLength(1)
  })

  it('moves a rollback-marked verification failure into rolling-back atomically', async () => {
    const store = new MemoryStore(migrationFixture('verifying'))
    const executors: ContainerMigrationStepExecutors = {
      verifying: () => ({
        status: 'FAILED',
        error: {
          code: 'TARGET_HEALTH_CHECK_FAILED',
          message: 'target never became healthy',
          retryable: false,
          details: { readyReplicas: 0 },
        },
        rollbackOnFailure: true,
      }),
    }

    const outcome = await driveContainerMigrationOnce(store, 'mig_test', executors)
    expect(outcome).toMatchObject({
      kind: 'failed',
      state: 'rolling-back',
      retryable: false,
      rollback: true,
    })
    expect(store.migration).toMatchObject({
      state: 'rolling-back',
      rollbackOriginState: 'verifying',
      errorCode: 'TARGET_HEALTH_CHECK_FAILED',
      retryCount: 1,
    })
    expect(store.steps[0]?.status).toBe('FAILED')
    const stateEvent = store.events.find((entry) => entry.event.kind === 'state')
    expect(stateEvent?.event).toMatchObject({
      state: 'rolling-back',
      actorKind: 'system',
      auditPlatform: true,
    })
    expect(stateEvent?.event.details).toMatchObject({
      from: 'verifying',
      to: 'rolling-back',
      reason: 'verification-failed',
      stepKey: 'verifying',
      attempt: 1,
    })
  })

  it('rolls back from a pre-cutover state and drives rolling-back to rolled-back', async () => {
    const store = new MemoryStore(migrationFixture('verifying'))
    const rolledBack = await requestContainerMigrationRollback(store, 'mig_test', {
      reason: 'operator requested rollback',
      actorKind: 'system',
      actorId: 'container-migration-driver',
    })
    expect(rolledBack.state).toBe('rolling-back')
    expect(rolledBack.rollbackOriginState).toBe('verifying')
    expect(store.events.find((entry) => entry.event.kind === 'state')?.event).toMatchObject({
      kind: 'state',
      state: 'rolling-back',
      auditPlatform: true,
    })

    const outcome = await driveContainerMigrationOnce(
      store,
      'mig_test',
      recordingExecutors(newLedger())
    )
    expect(outcome).toMatchObject({ kind: 'advanced', from: 'rolling-back', to: 'rolled-back' })
    expect(store.migration.state).toBe('rolled-back')
    expect(store.migration.terminalAt).not.toBeNull()
  })

  it('terminates the active origin step as ROLLED_BACK when rollback is requested', async () => {
    const store = new MemoryStore(migrationFixture('quiescing'))
    const outcome = await driveContainerMigrationOnce(store, 'mig_test', {
      quiescing: () => ({ status: 'PENDING', output: { waiting: 'volume-backup' } }),
    })
    expect(outcome.kind).toBe('pending')
    expect(store.steps[0]).toMatchObject({ stepKey: 'quiescing', status: 'PENDING' })

    await requestContainerMigrationRollback(store, 'mig_test', {
      reason: 'operator requested rollback',
      actorKind: 'member',
      actorId: 'operator',
    })

    expect(store.steps[0]).toMatchObject({
      stepKey: 'quiescing',
      status: 'ROLLED_BACK',
      output: { waiting: 'volume-backup' },
    })
    expect(store.steps[0]?.finishedAt).not.toBeNull()
    expect(store.events.at(-1)?.event).toMatchObject({
      kind: 'step',
      stepKey: 'quiescing',
      attempt: 1,
      status: 'ROLLED_BACK',
      actorKind: 'member',
      actorId: 'operator',
    })
    expect(store.events.at(-1)?.event.details).toMatchObject({ reason: 'rollback-requested' })
  })

  it('terminates an orphaned cutover attempt when rollback follows endpoint-plan invalidation', async () => {
    const store = new MemoryStore(migrationFixture('awaiting-cutover'))
    const digest = containerMigrationInputHash({
      targetCellId: store.migration.targetCellId,
      publicTcpPlan: store.migration.publicTcpPlan,
    })
    await confirmContainerMigrationCutover(store, 'mig_test', { confirmationDigest: digest })
    const outcome = await driveContainerMigrationOnce(store, 'mig_test', {
      cutover: () => ({ status: 'PENDING', output: { waiting: 'target-publication' } }),
    })
    expect(outcome.kind).toBe('pending')
    expect(store.steps[0]).toMatchObject({ stepKey: 'cutover', status: 'PENDING' })

    // The placement executor performs this narrow regression after proving
    // that no ownership row changed. The unit test reproduces the resulting
    // record without rerunning the SQL executor.
    store.migration = {
      ...store.migration,
      state: 'awaiting-cutover',
      confirmationDigest: null,
      errorCode: 'MIGRATION_ENDPOINT_PLAN_CHANGED',
    }

    await requestContainerMigrationRollback(store, 'mig_test', {
      reason: 'abandon instead of reconfirming',
    })

    expect(store.steps[0]).toMatchObject({
      stepKey: 'cutover',
      status: 'ROLLED_BACK',
      output: { waiting: 'target-publication' },
    })
    expect(store.steps[0]?.finishedAt).not.toBeNull()
  })

  it('confirms cutover from awaiting-cutover and records the endpoint-diff digest', async () => {
    const store = new MemoryStore(migrationFixture('awaiting-cutover'))
    const digest = containerMigrationInputHash({
      targetCellId: store.migration.targetCellId,
      publicTcpPlan: store.migration.publicTcpPlan,
    })
    const confirmed = await confirmContainerMigrationCutover(store, 'mig_test', {
      confirmationDigest: digest,
      actorKind: 'member',
      actorId: 'operator',
    })
    expect(confirmed.state).toBe('cutover')
    expect(confirmed.confirmationDigest).toBe(digest)
    expect(store.migration.state).toBe('cutover')
    expect(store.migration.confirmationDigest).toBe(digest)
    expect(store.events.at(-1)?.event).toMatchObject({
      kind: 'state',
      state: 'cutover',
      auditPlatform: true,
      actorKind: 'member',
      actorId: 'operator',
    })
    expect(store.events.at(-1)?.event.details).toMatchObject({
      from: 'awaiting-cutover',
      to: 'cutover',
      confirmationDigest: digest,
    })
  })

  it('rejects a stale endpoint-diff digest without mutating the migration', async () => {
    const store = new MemoryStore(migrationFixture('awaiting-cutover'))
    await expect(
      confirmContainerMigrationCutover(store, 'mig_test', {
        confirmationDigest: 'c'.repeat(64),
      })
    ).rejects.toMatchObject({ code: 'OF_CONTAINER_MIGRATION_CONFIRMATION_MISMATCH' })
    expect(store.migration.state).toBe('awaiting-cutover')
    expect(store.migration.confirmationDigest).toBeNull()
    expect(store.events.filter(({ event }) => event.state === 'cutover')).toHaveLength(0)
  })

  it.each(['planned', 'verifying', 'cutover', 'done', 'rolling-back', 'rolled-back'] as const)(
    'rejects cutover confirmation from %s',
    async (state) => {
      const store = new MemoryStore(migrationFixture(state))
      await expect(
        confirmContainerMigrationCutover(store, 'mig_test', {
          confirmationDigest: 'c'.repeat(64),
        })
      ).rejects.toThrow(ContainerMigrationTransitionError)
      expect(store.migration.state).toBe(state)
      expect(store.migration.confirmationDigest).toBeNull()
    }
  )

  it.each(['cutover', 'done', 'rolling-back', 'rolled-back'] as const)(
    'rejects rollback once rollback is closed from %s',
    async (state) => {
      const store = new MemoryStore(migrationFixture(state))
      await expect(requestContainerMigrationRollback(store, 'mig_test')).rejects.toThrow(
        ContainerMigrationTransitionError
      )
      expect(store.migration.state).toBe(state)
    }
  )
})
