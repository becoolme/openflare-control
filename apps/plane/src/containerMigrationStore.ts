import { randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { insertAuditEvent, sanitizeDetails, type AuditActorKind } from './audit.js'
import type {
  ContainerMigrationEventInput,
  ContainerMigrationJsonObject,
  ContainerMigrationRecord,
  ContainerMigrationStepError,
  ContainerMigrationStepRecord,
  ContainerMigrationStore,
  ContainerMigrationTransaction,
} from './containerMigrationDriver.js'
import {
  CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_DEFAULT,
  type ContainerMigrationState,
  type ContainerMigrationStepStatus,
} from './containerMigrationState.js'

const ADVISORY_LOCK_NAMESPACE = 'openflare-container-migration'

export function newContainerMigrationId(): string {
  return `mig_${randomBytes(12).toString('hex')}`
}

function objectValue(value: unknown): ContainerMigrationJsonObject {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as ContainerMigrationJsonObject)
    : {}
}

function nullableObjectValue(value: unknown): ContainerMigrationJsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as ContainerMigrationJsonObject)
    : null
}

function dateValue(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value))
}

function nullableDateValue(value: unknown): Date | null {
  return value == null ? null : dateValue(value)
}

function textOrNull(value: unknown): string | null {
  return value == null ? null : String(value)
}

function mapMigration(row: Record<string, unknown>): ContainerMigrationRecord {
  return {
    migrationId: String(row.migration_id),
    containerId: String(row.container_id),
    teamId: String(row.team_id),
    environmentId: String(row.environment_id),
    sourceCellId: String(row.source_cell_id),
    targetCellId: String(row.target_cell_id),
    state: String(row.state) as ContainerMigrationState,
    deploymentId: String(row.deployment_id),
    imageDigest: String(row.image_digest),
    specSha256: String(row.spec_sha256),
    envSnapshotId: textOrNull(row.env_snapshot_id),
    recipientPublicKey: textOrNull(row.recipient_public_key),
    sourceCommit: textOrNull(row.source_commit),
    callerKey: String(row.caller_key),
    publicTcpPlan: objectValue(row.public_tcp_plan),
    confirmationDigest: textOrNull(row.confirmation_digest),
    cutoverMode: String(row.cutover_mode ?? 'manual') as ContainerMigrationRecord['cutoverMode'],
    sourceRetentionHours: Number(
      row.source_retention_hours ?? CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_DEFAULT
    ),
    sourceRetainUntil: nullableDateValue(row.source_retain_until),
    sourceCleanupState: String(
      row.source_cleanup_state
    ) as ContainerMigrationRecord['sourceCleanupState'],
    errorCode: textOrNull(row.error_code),
    errorMessage: textOrNull(row.error_message),
    conflict: nullableObjectValue(row.conflict),
    retryCount: Number(row.retry_count),
    rollbackOriginState: textOrNull(row.rollback_origin_state) as ContainerMigrationState | null,
    originKind:
      String(row.origin_kind ?? 'migration') === 'lost-cell-restore'
        ? 'lost-cell-restore'
        : 'migration',
    actorKind: String(row.actor_kind) as AuditActorKind,
    actorId: String(row.actor_id),
    createdAt: dateValue(row.created_at),
    updatedAt: dateValue(row.updated_at),
    terminalAt: nullableDateValue(row.terminal_at),
  }
}

function mapStepError(value: unknown): ContainerMigrationStepError | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  return {
    code: String(row.code ?? ''),
    message: String(row.message ?? ''),
    retryable: row.retryable !== false,
    details: objectValue(row.details),
  }
}

function mapStep(row: Record<string, unknown>): ContainerMigrationStepRecord {
  return {
    migrationId: String(row.migration_id),
    stepKey: String(row.step_key),
    attempt: Number(row.attempt),
    inputHash: String(row.input_hash),
    input: objectValue(row.input),
    status: String(row.status) as ContainerMigrationStepStatus,
    idempotencyKey: String(row.idempotency_key),
    cellOpId: textOrNull(row.cell_op_id),
    publicationCellId: textOrNull(row.publication_cell_id),
    publicationRevision: row.publication_revision == null ? null : Number(row.publication_revision),
    output: nullableObjectValue(row.output),
    error: mapStepError(row.error),
    createdAt: dateValue(row.created_at),
    startedAt: nullableDateValue(row.started_at),
    finishedAt: nullableDateValue(row.finished_at),
  }
}

async function transactionWithClient<T>(
  client: PoolClient,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  try {
    await client.query('begin')
    const result = await fn(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  }
}

class PostgresContainerMigrationTransaction implements ContainerMigrationTransaction {
  constructor(
    private readonly client: PoolClient,
    private readonly migrationId: string
  ) {}

  async getMigrationForUpdate(): Promise<ContainerMigrationRecord | null> {
    const result = await this.client.query(
      'select * from plane_container_migrations where migration_id=$1 for update',
      [this.migrationId]
    )
    return result.rows[0] ? mapMigration(result.rows[0]) : null
  }

  async latestStep(stepKey: string): Promise<ContainerMigrationStepRecord | null> {
    const result = await this.client.query(
      `select *
         from plane_container_migration_steps
        where migration_id=$1 and step_key=$2
        order by attempt desc
        limit 1`,
      [this.migrationId, stepKey]
    )
    return result.rows[0] ? mapStep(result.rows[0]) : null
  }

  async insertStepAttempt(step: ContainerMigrationStepRecord): Promise<void> {
    await this.client.query(
      `insert into plane_container_migration_steps
         (migration_id, step_key, attempt, input_hash, input, status, idempotency_key,
          cell_op_id, publication_cell_id, publication_revision, output, error,
          created_at, started_at, finished_at)
       values ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14,$15)`,
      [
        step.migrationId,
        step.stepKey,
        step.attempt,
        step.inputHash,
        JSON.stringify(step.input),
        step.status,
        step.idempotencyKey,
        step.cellOpId,
        step.publicationCellId,
        step.publicationRevision,
        step.output == null ? null : JSON.stringify(step.output),
        step.error == null ? null : JSON.stringify(step.error),
        step.createdAt,
        step.startedAt,
        step.finishedAt,
      ]
    )
  }

  async updateStepAttempt(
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
  ): Promise<void> {
    const result = await this.client.query(
      `update plane_container_migration_steps
          set status=$4,
              output=$5::jsonb,
              error=$6::jsonb,
              cell_op_id=$7,
              publication_cell_id=$8,
              publication_revision=$9,
              finished_at=case when $10 then now() else null end
        where migration_id=$1 and step_key=$2 and attempt=$3`,
      [
        this.migrationId,
        stepKey,
        attempt,
        patch.status,
        patch.output == null ? null : JSON.stringify(patch.output),
        patch.error == null ? null : JSON.stringify(patch.error),
        patch.cellOpId ?? null,
        patch.publicationCellId ?? null,
        patch.publicationRevision ?? null,
        patch.finished,
      ]
    )
    if ((result.rowCount ?? 0) !== 1) {
      throw new Error(`container migration step missing: ${this.migrationId}/${stepKey}/${attempt}`)
    }
  }

  async updateMigration(migration: ContainerMigrationRecord): Promise<void> {
    const result = await this.client.query(
      `update plane_container_migrations
          set state=$2,
              error_code=$3,
              error_message=$4,
              conflict=$5::jsonb,
              retry_count=$6,
              rollback_origin_state=$7,
              source_cleanup_state=$8,
              terminal_at=$9,
              confirmation_digest=$10,
              recipient_public_key=$11,
              updated_at=now()
        where migration_id=$1`,
      [
        migration.migrationId,
        migration.state,
        migration.errorCode,
        migration.errorMessage,
        migration.conflict == null ? null : JSON.stringify(migration.conflict),
        migration.retryCount,
        migration.rollbackOriginState,
        migration.sourceCleanupState,
        migration.terminalAt,
        migration.confirmationDigest,
        migration.recipientPublicKey,
      ]
    )
    if ((result.rowCount ?? 0) !== 1) {
      throw new Error(`container migration missing: ${migration.migrationId}`)
    }
  }

  async appendMigrationEvent(
    migration: ContainerMigrationRecord,
    event: ContainerMigrationEventInput
  ): Promise<void> {
    const details = sanitizeDetails(event.details ?? {})
    await this.client.query(
      `insert into plane_container_migration_events
         (migration_id, kind, state, step_key, attempt, status, actor_kind, actor_id, details)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
      [
        migration.migrationId,
        event.kind,
        event.state ?? null,
        event.stepKey ?? null,
        event.attempt ?? null,
        event.status ?? null,
        event.actorKind ?? migration.actorKind,
        event.actorId ?? migration.actorId,
        JSON.stringify(details),
      ]
    )
    if (event.auditPlatform) {
      await insertAuditEvent(this.client, {
        actorKind: event.actorKind ?? migration.actorKind,
        actorId: event.actorId ?? migration.actorId,
        teamId: migration.teamId,
        action: event.kind === 'state' ? 'container.migration.state' : 'container.migration.step',
        resourceKind: 'container_migration',
        resourceId: migration.migrationId,
        outcome: event.auditOutcome ?? 'success',
        details: {
          ...details,
          containerId: migration.containerId,
          sourceCellId: migration.sourceCellId,
          targetCellId: migration.targetCellId,
          state: event.state ?? migration.state,
          stepKey: event.stepKey,
          attempt: event.attempt,
          status: event.status,
        },
      })
    }
  }
}

export function createPostgresContainerMigrationStore(pool: Pool): ContainerMigrationStore {
  return {
    async withMigrationLock<T>(
      migrationId: string,
      fn: (runner: {
        transaction<TX>(fn: (tx: ContainerMigrationTransaction) => Promise<TX>): Promise<TX>
      }) => Promise<T>
    ): Promise<T> {
      const client = await pool.connect()
      let locked = false
      try {
        await client.query('select pg_advisory_lock(hashtext($1), hashtext($2))', [
          ADVISORY_LOCK_NAMESPACE,
          migrationId,
        ])
        locked = true
        return await fn({
          transaction: (transactionFn) =>
            transactionWithClient(client, () =>
              transactionFn(new PostgresContainerMigrationTransaction(client, migrationId))
            ),
        })
      } finally {
        let unlockFailed = false
        if (locked) {
          unlockFailed = await client
            .query('select pg_advisory_unlock(hashtext($1), hashtext($2))', [
              ADVISORY_LOCK_NAMESPACE,
              migrationId,
            ])
            .then(
              () => false,
              () => true
            )
        }
        // A session advisory lock lives as long as the connection. If the
        // unlock failed, destroy the connection instead of returning it to the
        // pool: ending the session drops the lock, while a pooled connection
        // would keep holding it and block every later drive of this migration.
        client.release(unlockFailed)
      }
    },
  }
}

export interface CreateContainerMigrationInput {
  migrationId?: string
  containerId: string
  teamId: string
  environmentId: string
  sourceCellId: string
  targetCellId: string
  deploymentId: string
  imageDigest: string
  specSha256: string
  envSnapshotId?: string | null
  envSecretMeta?: ContainerMigrationJsonObject | null
  sourceCommit?: string | null
  callerKey: string
  publicTcpPlan?: ContainerMigrationJsonObject
  confirmationDigest?: string | null
  cutoverMode?: ContainerMigrationRecord['cutoverMode']
  sourceRetentionHours?: number
  originKind?: 'migration' | 'lost-cell-restore'
  actorKind?: AuditActorKind
  actorId?: string
}

export async function createContainerMigration(
  pool: Pool,
  input: CreateContainerMigrationInput
): Promise<ContainerMigrationRecord> {
  const migrationId = input.migrationId ?? newContainerMigrationId()
  const client = await pool.connect()
  try {
    return await transactionWithClient(client, async () => {
      const inserted = await client.query(
        `insert into plane_container_migrations
           (migration_id, container_id, team_id, environment_id, source_cell_id, target_cell_id,
            state, deployment_id, image_digest, spec_sha256, env_snapshot_id, env_secret_meta, source_commit,
            caller_key, public_tcp_plan, confirmation_digest, cutover_mode, source_retention_hours,
            origin_kind, actor_kind, actor_id)
         values ($1,$2,$3,$4,$5,$6,'planned',$7,$8,$9,$10,$11::jsonb,$12,$13,$14::jsonb,$15,$16,$17,$18,$19,$20)
         returning *`,
        [
          migrationId,
          input.containerId,
          input.teamId,
          input.environmentId,
          input.sourceCellId,
          input.targetCellId,
          input.deploymentId,
          input.imageDigest,
          input.specSha256,
          input.envSnapshotId ?? null,
          input.envSecretMeta == null ? null : JSON.stringify(input.envSecretMeta),
          input.sourceCommit ?? null,
          input.callerKey,
          JSON.stringify(input.publicTcpPlan ?? {}),
          input.confirmationDigest ?? null,
          input.cutoverMode ?? 'manual',
          input.sourceRetentionHours ?? CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_DEFAULT,
          input.originKind ?? 'migration',
          input.actorKind ?? 'system',
          input.actorId ?? '',
        ]
      )
      const migration = mapMigration(inserted.rows[0] as Record<string, unknown>)
      await new PostgresContainerMigrationTransaction(client, migrationId).appendMigrationEvent(
        migration,
        {
          kind: 'state',
          state: 'planned',
          details: {
            created: true,
            cutoverMode: migration.cutoverMode,
            sourceRetentionHours: migration.sourceRetentionHours,
            ...(migration.confirmationDigest
              ? { confirmationDigest: migration.confirmationDigest }
              : {}),
          },
          actorKind: migration.actorKind,
          actorId: migration.actorId,
          auditPlatform: true,
          auditOutcome: 'success',
        }
      )
      return migration
    })
  } finally {
    client.release()
  }
}
