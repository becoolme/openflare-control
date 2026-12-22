import {
  OF_FEATURE_DEFINITIONS,
  OfControlError,
  resolveFeatureStates,
  type OfFeatureCellCapabilityInput,
  type OfFeatureState,
  type OfFeatureUnavailableReason,
} from 'openflare-control'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { insertAuditEvent, type AuditActorKind } from './audit.js'

export const FEATURE_OVERRIDE_SCOPE = 'instance'
export const FEATURE_OVERRIDE_SCOPE_ID = 'instance'
export const MCP_ENV_IMPORT_ID = 'mcp-env-v1'

export const featureUnavailableReason = z.strictObject({
  code: z.enum(['dependency_off', 'not_installed', 'capability_missing', 'capability_unknown']),
  featureIds: z.array(z.string()).optional(),
  check: z.string().optional(),
  missingKeys: z.array(z.string()).optional(),
  cells: z.array(z.string()).optional(),
})
export const featureStatus = z.strictObject({
  id: z.string(),
  status: z.enum(['on', 'off', 'unavailable']),
  reason: featureUnavailableReason.optional(),
  overridden: z.boolean(),
  default: z.boolean(),
  stage: z.enum(['stable', 'beta', 'labs', 'deprecated']),
  revision: z.number().int().nonnegative(),
})
export const featureList = z.strictObject({ features: z.array(featureStatus) })
export const featureUpdateInput = z.strictObject({
  enabled: z.boolean().nullable(),
  revision: z.number().int().nonnegative(),
})
export const featureImpactSummary = z.strictObject({
  message: z.string(),
  counts: z.strictObject({
    existingApps: z.number().int().nonnegative().optional(),
    activeBuilds: z.number().int().nonnegative().optional(),
    activeBindings: z.number().int().nonnegative().optional(),
    livePreviews: z.number().int().nonnegative().optional(),
    registeredClients: z.number().int().nonnegative().optional(),
  }),
})
export const featureUpdateResult = z.strictObject({
  feature: featureStatus,
  impact: featureImpactSummary.optional(),
})
export const featureImpactResult = z.strictObject({
  feature: featureStatus,
  impact: featureImpactSummary,
})
export const featureMemberList = z.strictObject({
  features: z.array(z.strictObject({ id: z.string(), on: z.boolean() })),
})

export type FeatureUpdateInput = z.infer<typeof featureUpdateInput>
export type FeatureStatus = z.infer<typeof featureStatus>
export type FeatureList = z.infer<typeof featureList>
export type FeatureMemberList = z.infer<typeof featureMemberList>
export type FeatureImpactSummary = z.infer<typeof featureImpactSummary>
export type FeatureUpdateResult = z.infer<typeof featureUpdateResult>
export type FeatureImpactResult = z.infer<typeof featureImpactResult>

interface StoredOverrideRow {
  feature_id: unknown
  enabled: unknown
  revision: unknown
}

interface FeatureWriteAudit {
  actorKind: AuditActorKind
  actorId: string
  requestId?: string | null
  sourceIp?: string | null
}

export interface FeatureFlagsOptions {
  provisioning?: Readonly<Record<string, boolean>> | (() => Readonly<Record<string, boolean>>)
  definitions?: typeof OF_FEATURE_DEFINITIONS
}

/** 409 `OF_FEATURE_UNAVAILABLE`; the resolver reason is merged into the
 * error envelope next to `code` and `message`. */
export class FeatureUnavailableError extends OfControlError {
  constructor(
    featureId: string,
    readonly reason: OfFeatureUnavailableReason | undefined
  ) {
    super(
      409,
      reason?.code
        ? `Feature ${featureId} cannot be enabled (${reason.code})`
        : `Feature ${featureId} cannot be enabled`,
      'OF_FEATURE_UNAVAILABLE'
    )
    this.name = 'FeatureUnavailableError'
  }

  get responseFields(): { reason: OfFeatureUnavailableReason | null } {
    return { reason: this.reason ?? null }
  }
}

function featureUnavailable(
  featureId: string,
  reason: OfFeatureUnavailableReason | undefined
): FeatureUnavailableError {
  return new FeatureUnavailableError(featureId, reason)
}

function featureConflict(featureId: string): OfControlError {
  return new OfControlError(
    409,
    `Feature ${featureId} changed since revision was read`,
    'OF_FEATURE_CONFLICT'
  )
}

type FeatureUnavailableReasonView = z.infer<typeof featureUnavailableReason>

/** JSON materialization of the resolver union: readonly registry/capability
 * arrays become ordinary response arrays and absent optional fields stay
 * absent rather than serializing as explicit undefined. */
function unavailableReasonView(
  reason: OfFeatureUnavailableReason | undefined
): FeatureUnavailableReasonView | undefined {
  if (!reason) return undefined
  if (reason.code === 'dependency_off') {
    return { code: reason.code, featureIds: [...reason.featureIds] }
  }
  if (reason.code === 'not_installed') return { code: reason.code, check: reason.check }
  if (reason.code === 'capability_missing') {
    return { code: reason.code, missingKeys: [...reason.missingKeys], cells: [...reason.cells] }
  }
  return { code: reason.code, cells: [...reason.cells] }
}

function featureStatusView(
  featureId: string,
  state: OfFeatureState,
  revision: number
): FeatureStatus {
  const reason = unavailableReasonView(state.reason)
  return {
    id: featureId,
    status: state.status,
    ...(reason ? { reason } : {}),
    overridden: state.overridden,
    default: state.default,
    stage: state.stage,
    revision,
  }
}

const booleanRows = (rows: StoredOverrideRow[]): Record<string, boolean> => {
  const overrides: Record<string, boolean> = {}
  for (const row of rows) {
    if (typeof row.feature_id === 'string' && typeof row.enabled === 'boolean') {
      overrides[row.feature_id] = row.enabled
    }
  }
  return overrides
}

const revisions = (rows: StoredOverrideRow[]): Record<string, number> => {
  const result: Record<string, number> = {}
  for (const row of rows) {
    if (typeof row.feature_id === 'string' && typeof row.revision === 'number') {
      result[row.feature_id] = row.revision
    }
  }
  return result
}

/**
 * Database-backed instance feature state. Boot and the five-second refresh
 * read the same tables every replica writes through the API, so all replicas
 * converge within one refresh cycle. Resolver inputs that are not database
 * rows (host capabilities, runner/catalog provisioning) remain deployment
 * facts supplied by main.ts.
 */
export class FeatureFlags {
  private overrideValues: Record<string, boolean> = {}
  private revisionValues: Record<string, number> = {}
  private cells: OfFeatureCellCapabilityInput[] = []
  private readonly definitions: typeof OF_FEATURE_DEFINITIONS

  constructor(
    private readonly pool: Pool,
    private readonly options: FeatureFlagsOptions = {}
  ) {
    this.definitions = options.definitions ?? OF_FEATURE_DEFINITIONS
  }

  private provisioning(): Readonly<Record<string, boolean>> {
    const value = this.options.provisioning
    return typeof value === 'function' ? value() : (value ?? {})
  }

  private resolve() {
    return resolveFeatureStates({
      definitions: this.definitions,
      overrides: this.overrideValues,
      provisioning: this.provisioning(),
      cells: this.cells,
    })
  }

  /** Reload instance overrides and cell capabilities. Rows from unknown or
   * removed registry entries are retained but ignored by the resolver. */
  async refresh(): Promise<FeatureList> {
    const [{ rows: overrides }, { rows: cells }] = await Promise.all([
      this.pool.query(
        `select feature_id, enabled, revision
           from plane_feature_overrides
          where scope=$1 and scope_id=$2`,
        [FEATURE_OVERRIDE_SCOPE, FEATURE_OVERRIDE_SCOPE_ID]
      ),
      this.pool.query('select cell_id as id, capabilities from plane_cells'),
    ])
    this.overrideValues = booleanRows(overrides as StoredOverrideRow[])
    this.revisionValues = revisions(overrides as StoredOverrideRow[])
    this.cells = (cells as { id?: unknown; capabilities?: unknown }[]).flatMap((row) =>
      typeof row.id === 'string'
        ? [
            {
              id: row.id,
              capabilities:
                row.capabilities && typeof row.capabilities === 'object'
                  ? (row.capabilities as NonNullable<OfFeatureCellCapabilityInput['capabilities']>)
                  : null,
            },
          ]
        : []
    )
    return this.view()
  }

  view(): FeatureList {
    const states = this.resolve()
    return {
      features: this.definitions.map((definition) =>
        featureStatusView(
          definition.id,
          states[definition.id]!,
          this.revisionValues[definition.id] ?? 0
        )
      ),
    }
  }

  memberView(): FeatureMemberList {
    return {
      features: this.view().features.map((feature) => ({
        id: feature.id,
        on: feature.status === 'on',
      })),
    }
  }

  /** Effective enablement for admission checks. `off` and `unavailable` both
   * answer false: either way the feature cannot start new work. */
  isOn(featureId: string): boolean {
    return this.resolve()[featureId]?.status === 'on'
  }

  /** Whether the feature is explicitly off. This is intentionally narrower
   * than `!isOn`: an unavailable feature may still own existing resources and
   * must not vanish merely because a capability answer is unknown. */
  isOff(featureId: string): boolean {
    return this.resolve()[featureId]?.status === 'off'
  }

  /** One-way upgrade import for legacy PLANE_MCP_ENABLED=0. The marker row is
   * written even when an operator row already exists, so a race between two
   * booting replicas cannot apply the environment after either import pass. */
  async importEnvironment(input: { mcpEnabled: boolean }): Promise<{ imported: boolean }> {
    if (input.mcpEnabled) return { imported: false }
    const client = await this.pool.connect()
    let inTransaction = false
    try {
      await client.query('begin')
      inTransaction = true
      const marker = await client.query(
        'insert into plane_feature_imports(id) values($1) on conflict do nothing',
        [MCP_ENV_IMPORT_ID]
      )
      let imported = false
      if ((marker.rowCount ?? 0) > 0) {
        const inserted = await client.query(
          `insert into plane_feature_overrides
             (scope, scope_id, feature_id, enabled, revision, updated_by)
           values ($1,$2,'mcp',false,1,'system')
           on conflict (scope, scope_id, feature_id) do nothing`,
          [FEATURE_OVERRIDE_SCOPE, FEATURE_OVERRIDE_SCOPE_ID]
        )
        imported = (inserted.rowCount ?? 0) > 0
        if (imported) {
          await insertAuditEvent(client, {
            actorKind: 'system',
            actorId: 'system',
            action: 'feature.import',
            resourceKind: 'feature',
            resourceId: 'mcp',
            details: {
              scope: FEATURE_OVERRIDE_SCOPE,
              from: null,
              to: false,
              stage: this.definitions.find((definition) => definition.id === 'mcp')?.stage,
            },
          })
        }
      }
      await client.query('commit')
      inTransaction = false
      if (imported) {
        this.overrideValues = { ...this.overrideValues, mcp: false }
        if ((this.revisionValues.mcp ?? 0) < 1) this.revisionValues.mcp = 1
      }
      return { imported }
    } catch (error) {
      if (inTransaction) await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  }

  private async count(client: PoolClient, sql: string): Promise<number> {
    const { rows } = await client.query(sql)
    return Number((rows[0] as { count?: unknown } | undefined)?.count ?? 0)
  }

  private async impactSummary(
    client: PoolClient,
    featureId: string
  ): Promise<FeatureImpactSummary> {
    const counts: FeatureImpactSummary['counts'] = {}
    if (featureId === 'apps') {
      counts.existingApps = await this.count(
        client,
        'select count(*)::int as count from plane_containers where deleted_at is null'
      )
    } else if (featureId === 'imageBuilds') {
      counts.activeBuilds = await this.count(
        client,
        `select count(*)::int as count from plane_image_builds
          where status in ('QUEUED','PREPARING','BUILDING','PUSHING')`
      )
    } else if (featureId === 'gitDeploy') {
      counts.activeBindings = await this.count(
        client,
        "select count(*)::int as count from plane_git_repositories where status='ACTIVE'"
      )
    } else if (featureId === 'previews') {
      counts.livePreviews =
        (await this.count(
          client,
          `select count(*)::int as count from plane_git_previews
            where status in ('AWAITING_APPROVAL','QUOTA_BLOCKED','BLOCKED','ACTIVE','IDLE_STOPPED','TEARDOWN_PENDING')`
        )) +
        (await this.count(
          client,
          `select count(*)::int as count from plane_version_previews
            where status in ('ACTIVE','TEARDOWN_PENDING')`
        ))
    } else if (featureId === 'mcp') {
      counts.registeredClients = await this.count(
        client,
        'select count(*)::int as count from plane_oauth_clients where expires_at is null or expires_at > now()'
      )
    }
    return {
      message: 'Existing resources are not stopped by this override.',
      counts,
    }
  }

  /** Read-only disable impact preview for the confirmation dialog. The
   *  revision travels with the answer so the write that follows remains the
   *  same compare-and-swap operation; a concurrent change either appears here
   *  or makes that write answer `OF_FEATURE_CONFLICT`. Counts are a point-in-
   *  time operator aid, not a locking guarantee. */
  async impactPreview(featureId: string): Promise<FeatureImpactResult> {
    const definition = this.definitions.find((entry) => entry.id === featureId)
    if (!definition) {
      throw new OfControlError(404, `Unknown feature: ${featureId}`, 'OF_NOT_FOUND')
    }
    await this.refresh()
    const client = await this.pool.connect()
    try {
      const impact = await this.impactSummary(client, featureId)
      const state = this.resolve()[featureId]!
      return {
        feature: featureStatusView(featureId, state, this.revisionValues[featureId] ?? 0),
        impact,
      }
    } finally {
      client.release()
    }
  }

  /** Compare-and-swap one instance override. The write, revision increment,
   * impact counts and audit row commit in one transaction; a transaction-
   * scoped advisory lock serializes concurrent writers before either reads
   * the revision. */
  async update(
    featureId: string,
    input: FeatureUpdateInput,
    audit: FeatureWriteAudit
  ): Promise<FeatureUpdateResult> {
    const definition = this.definitions.find((entry) => entry.id === featureId)
    if (!definition) {
      throw new OfControlError(404, `Unknown feature: ${featureId}`, 'OF_NOT_FOUND')
    }

    // Refresh outside the write transaction so a replica that has not yet
    // observed a recent cell/capability change evaluates the same admission
    // rules as the authoritative database state it is about to write.
    await this.refresh()

    const client = await this.pool.connect()
    let inTransaction = false
    try {
      await client.query('begin')
      inTransaction = true
      // Serialize all writes of the scope, not only writes of this feature:
      // the post-commit in-memory apply replaces the whole override map, so
      // two concurrent writes to different features would otherwise clobber
      // each other until the next refresh cycle.
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `plane-feature:${FEATURE_OVERRIDE_SCOPE}:${FEATURE_OVERRIDE_SCOPE_ID}`,
      ])
      const { rows } = await client.query(
        `select feature_id, enabled, revision
           from plane_feature_overrides
          where scope=$1 and scope_id=$2`,
        [FEATURE_OVERRIDE_SCOPE, FEATURE_OVERRIDE_SCOPE_ID]
      )
      const storedRows = rows as StoredOverrideRow[]
      const overrides = booleanRows(storedRows)
      const currentRow = storedRows.find((row) => row.feature_id === featureId)
      const currentRevision = typeof currentRow?.revision === 'number' ? currentRow.revision : 0
      if (currentRevision !== input.revision) throw featureConflict(featureId)

      const nextRevision = currentRevision + 1
      const nextOverrides = { ...overrides }
      if (input.enabled === null) delete nextOverrides[featureId]
      else nextOverrides[featureId] = input.enabled

      if (input.enabled === true) {
        const candidate = resolveFeatureStates({
          definitions: this.definitions,
          overrides: nextOverrides,
          provisioning: this.provisioning(),
          cells: this.cells,
        })[featureId]!
        if (candidate.status !== 'on') throw featureUnavailable(featureId, candidate.reason)
      }

      let wrote = false
      if (input.enabled === null) {
        if (currentRow) {
          const result = await client.query(
            `delete from plane_feature_overrides
              where scope=$1 and scope_id=$2 and feature_id=$3 and revision=$4`,
            [FEATURE_OVERRIDE_SCOPE, FEATURE_OVERRIDE_SCOPE_ID, featureId, currentRevision]
          )
          if ((result.rowCount ?? 0) !== 1) throw featureConflict(featureId)
          wrote = true
        }
      } else if (currentRow) {
        const result = await client.query(
          `update plane_feature_overrides
              set enabled=$4, revision=$5, updated_by=$6, updated_at=now()
            where scope=$1 and scope_id=$2 and feature_id=$3 and revision=$7`,
          [
            FEATURE_OVERRIDE_SCOPE,
            FEATURE_OVERRIDE_SCOPE_ID,
            featureId,
            input.enabled,
            nextRevision,
            audit.actorId,
            currentRevision,
          ]
        )
        if ((result.rowCount ?? 0) !== 1) throw featureConflict(featureId)
        wrote = true
      } else {
        const result = await client.query(
          `insert into plane_feature_overrides
             (scope, scope_id, feature_id, enabled, revision, updated_by)
           values ($1,$2,$3,$4,1,$5)
           on conflict (scope, scope_id, feature_id) do nothing`,
          [
            FEATURE_OVERRIDE_SCOPE,
            FEATURE_OVERRIDE_SCOPE_ID,
            featureId,
            input.enabled,
            audit.actorId,
          ]
        )
        if ((result.rowCount ?? 0) !== 1) throw featureConflict(featureId)
        wrote = true
      }

      const impact =
        input.enabled === false ? await this.impactSummary(client, featureId) : undefined
      if (wrote) {
        await insertAuditEvent(client, {
          actorKind: audit.actorKind,
          actorId: audit.actorId,
          action: 'feature.update',
          resourceKind: 'feature',
          resourceId: featureId,
          requestId: audit.requestId ?? null,
          sourceIp: audit.sourceIp ?? null,
          details: {
            scope: FEATURE_OVERRIDE_SCOPE,
            from: typeof currentRow?.enabled === 'boolean' ? (currentRow.enabled as boolean) : null,
            to: input.enabled,
            stage: definition.stage,
          },
        })
      }
      await client.query('commit')
      inTransaction = false

      this.overrideValues = nextOverrides
      if (input.enabled === null) delete this.revisionValues[featureId]
      else this.revisionValues[featureId] = nextRevision
      const state = this.resolve()[featureId]!
      return {
        feature: featureStatusView(featureId, state, input.enabled === null ? 0 : nextRevision),
        ...(impact ? { impact } : {}),
      }
    } catch (error) {
      if (inTransaction) await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  }
}
