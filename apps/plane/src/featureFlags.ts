import {
  OF_FEATURE_DEFINITIONS,
  OfControlError,
  extensionFeatureDefinitions,
  resolveFeatureStates,
  resolveTeamFeatureStates,
  ofExtensionManifestInput,
  type OfExtensionAvailability,
  type OfExtensionFeatureDeclaration,
  type OfExtensionStatus,
  type OfFeatureCellCapabilityInput,
  type OfFeatureDefinition,
  type OfFeatureState,
  type OfFeatureUnavailableReason,
} from 'openflare-control'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { insertAuditEvent, type AuditActorKind } from './audit.js'
import { EXTENSION_OFFLINE_AFTER_MS } from './admin/extensions.js'
import { canManageTeamWithRole, lockedActiveTeamRole } from './teamRoles.js'

export const FEATURE_OVERRIDE_SCOPE = 'instance'
export const FEATURE_OVERRIDE_SCOPE_ID = 'instance'
export const FEATURE_TEAM_OVERRIDE_SCOPE = 'team'
export const MCP_ENV_IMPORT_ID = 'mcp-env-v1'

export const featureUnavailableReason = z.strictObject({
  code: z.enum([
    'dependency_off',
    'not_installed',
    'capability_missing',
    'capability_unknown',
    'extension_missing',
    'instance_off',
  ]),
  featureIds: z.array(z.string()).optional(),
  check: z.string().optional(),
  missingKeys: z.array(z.string()).optional(),
  cells: z.array(z.string()).optional(),
})
export const featureExtensionStatus = z.strictObject({
  id: z.string(),
  displayName: z.string(),
  status: z.enum(['healthy', 'degraded', 'unhealthy', 'offline', 'unregistered']),
  statusReason: z.string().nullable(),
  name: z.record(z.string(), z.string()),
  description: z.record(z.string(), z.string()),
})
export const featureStatus = z.strictObject({
  id: z.string(),
  status: z.enum(['on', 'off', 'unavailable']),
  reason: featureUnavailableReason.optional(),
  overridden: z.boolean(),
  default: z.boolean(),
  stage: z.enum(['stable', 'beta', 'labs', 'deprecated']),
  revision: z.number().int().nonnegative(),
  extension: featureExtensionStatus.optional(),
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
    existingQueues: z.number().int().nonnegative().optional(),
    existingHyperdrives: z.number().int().nonnegative().optional(),
    existingWorkflows: z.number().int().nonnegative().optional(),
    existingDurableObjectClasses: z.number().int().nonnegative().optional(),
    existingTcpRoutes: z.number().int().nonnegative().optional(),
    publicR2Buckets: z.number().int().nonnegative().optional(),
    existingD1Databases: z.number().int().nonnegative().optional(),
    existingExtensions: z.number().int().nonnegative().optional(),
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
export const teamFeatureInstanceStatus = z.strictObject({
  status: z.enum(['on', 'off', 'unavailable']),
  overridden: z.boolean(),
  revision: z.number().int().nonnegative(),
})
export const teamFeatureStatus = z.strictObject({
  id: z.string(),
  status: z.enum(['on', 'off', 'unavailable']),
  reason: featureUnavailableReason.optional(),
  overridden: z.boolean(),
  default: z.boolean(),
  stage: z.enum(['stable', 'beta', 'labs', 'deprecated']),
  revision: z.number().int().nonnegative(),
  instance: teamFeatureInstanceStatus,
})
export const teamFeatureList = z.strictObject({ features: z.array(teamFeatureStatus) })
export const teamFeatureUpdateResult = z.strictObject({
  feature: teamFeatureStatus,
  impact: featureImpactSummary.optional(),
})
export const teamFeatureImpactResult = z.strictObject({
  feature: teamFeatureStatus,
  impact: featureImpactSummary,
})

export type FeatureUpdateInput = z.infer<typeof featureUpdateInput>
export type FeatureStatus = z.infer<typeof featureStatus>
export type FeatureList = z.infer<typeof featureList>
export type FeatureMemberList = z.infer<typeof featureMemberList>
export type FeatureImpactSummary = z.infer<typeof featureImpactSummary>
export type FeatureUpdateResult = z.infer<typeof featureUpdateResult>
export type FeatureImpactResult = z.infer<typeof featureImpactResult>
export type TeamFeatureStatus = z.infer<typeof teamFeatureStatus>
export type TeamFeatureList = z.infer<typeof teamFeatureList>
export type TeamFeatureUpdateResult = z.infer<typeof teamFeatureUpdateResult>
export type TeamFeatureImpactResult = z.infer<typeof teamFeatureImpactResult>

interface StoredOverrideRow {
  scope: unknown
  scope_id: unknown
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
  definitions?: readonly OfFeatureDefinition[]
}

/** Resolver reasons plus the team-ceiling failure only a team write can hit. */
export type FeatureWriteUnavailableReason =
  OfFeatureUnavailableReason | { readonly code: 'instance_off' }

/** 409 `OF_FEATURE_UNAVAILABLE`; the resolver reason is merged into the
 * error envelope next to `code` and `message`. */
export class FeatureUnavailableError extends OfControlError {
  constructor(
    featureId: string,
    readonly reason: FeatureWriteUnavailableReason | undefined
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

  get responseFields(): { reason: FeatureWriteUnavailableReason | null } {
    return { reason: this.reason ?? null }
  }
}

function featureUnavailable(
  featureId: string,
  reason: FeatureWriteUnavailableReason | undefined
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
  reason: FeatureWriteUnavailableReason | undefined
): FeatureUnavailableReasonView | undefined {
  if (!reason) return undefined
  if (reason.code === 'dependency_off') {
    return { code: reason.code, featureIds: [...reason.featureIds] }
  }
  if (reason.code === 'not_installed') return { code: reason.code, check: reason.check }
  if (reason.code === 'instance_off' || reason.code === 'extension_missing') {
    return { code: reason.code }
  }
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
    ...(state.extension ? { extension: { ...state.extension } } : {}),
  }
}

function teamFeatureStatusView(
  featureId: string,
  state: OfFeatureState,
  revision: number,
  instanceState: OfFeatureState,
  instanceRevision: number
): TeamFeatureStatus {
  const reason = unavailableReasonView(state.reason)
  return {
    id: featureId,
    status: state.status,
    ...(reason ? { reason } : {}),
    overridden: state.overridden,
    default: state.default,
    stage: state.stage,
    revision,
    instance: {
      status: instanceState.status,
      overridden: instanceState.overridden,
      revision: instanceRevision,
    },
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
  private teamOverrideValues: Record<string, Record<string, boolean>> = {}
  private teamRevisionValues: Record<string, Record<string, number>> = {}
  private cells: OfFeatureCellCapabilityInput[] = []
  private extensionDefinitions: OfFeatureDefinition[] = []
  private extensionAvailability: OfExtensionAvailability[] = []
  /** Incremented by every same-replica write. A refresh that started before
   * that write must not overwrite the fresher post-commit cache with rows it
   * read before the commit. */
  private stateGeneration = 0
  private readonly definitions: readonly OfFeatureDefinition[]

  constructor(
    private readonly pool: Pool,
    private readonly options: FeatureFlagsOptions = {}
  ) {
    this.definitions = options.definitions ?? OF_FEATURE_DEFINITIONS
  }

  private allDefinitions(): readonly OfFeatureDefinition[] {
    return this.extensionDefinitions.length
      ? [...this.definitions, ...this.extensionDefinitions]
      : this.definitions
  }

  private provisioning(): Readonly<Record<string, boolean>> {
    const value = this.options.provisioning
    return typeof value === 'function' ? value() : (value ?? {})
  }

  private resolve() {
    return resolveFeatureStates({
      definitions: this.allDefinitions(),
      overrides: this.overrideValues,
      provisioning: this.provisioning(),
      cells: this.cells,
      extensions: this.extensionAvailability,
    })
  }

  private resolveTeam(teamId: string, teamOverrides?: Readonly<Record<string, boolean>>) {
    return resolveTeamFeatureStates({
      definitions: this.allDefinitions(),
      overrides: this.overrideValues,
      teamOverrides: teamOverrides ?? this.teamOverrideValues[teamId] ?? {},
      provisioning: this.provisioning(),
      cells: this.cells,
      extensions: this.extensionAvailability,
    })
  }

  /** Reload instance and team overrides plus cell capabilities. Rows from
   * unknown or removed registry entries are retained but ignored by the
   * resolver. */
  async refresh(): Promise<FeatureList> {
    const generation = this.stateGeneration
    const [{ rows: overrideRows }, { rows: cells }, { rows: extensionRows }] = await Promise.all([
      this.pool.query(
        'select scope, scope_id, feature_id, enabled, revision from plane_feature_overrides'
      ),
      this.pool.query('select cell_id as id, capabilities from plane_cells'),
      this.pool.query(
        `select id, display_name, status, status_reason, manifest,
                (last_seen_at is null or last_seen_at < now() - make_interval(secs => $1::double precision)) as offline
           from plane_extensions
          order by id asc`,
        [EXTENSION_OFFLINE_AFTER_MS / 1000]
      ),
    ])
    const stored = overrideRows as StoredOverrideRow[]
    const instanceRows = stored.filter(
      (row) => row.scope === FEATURE_OVERRIDE_SCOPE && row.scope_id === FEATURE_OVERRIDE_SCOPE_ID
    )
    const teamOverrides: Record<string, StoredOverrideRow[]> = {}
    for (const row of stored) {
      if (row.scope !== FEATURE_TEAM_OVERRIDE_SCOPE || typeof row.scope_id !== 'string') continue
      ;(teamOverrides[row.scope_id] ??= []).push(row)
    }
    if (generation === this.stateGeneration) {
      this.overrideValues = booleanRows(instanceRows)
      this.revisionValues = revisions(instanceRows)
      this.teamOverrideValues = Object.fromEntries(
        Object.entries(teamOverrides).map(([teamId, rows]) => [teamId, booleanRows(rows)])
      )
      this.teamRevisionValues = Object.fromEntries(
        Object.entries(teamOverrides).map(([teamId, rows]) => [teamId, revisions(rows)])
      )
    }
    const nextCells = (cells as { id?: unknown; capabilities?: unknown }[]).flatMap((row) =>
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
    this.cells = nextCells
    const registered = (extensionRows as Record<string, unknown>[]).flatMap((row) => {
      if (typeof row.id !== 'string') return []
      const parsed = ofExtensionManifestInput.safeParse(row.manifest)
      const status = (row.offline === true ? 'offline' : row.status) as OfExtensionStatus
      if (
        status !== 'healthy' &&
        status !== 'degraded' &&
        status !== 'unhealthy' &&
        status !== 'offline'
      ) {
        return []
      }
      const features: readonly OfExtensionFeatureDeclaration[] = parsed.success
        ? parsed.data.features.map((feature) => ({
            id: feature.id,
            stage: feature.stage,
            name: feature.name,
            description: feature.description,
            navItems: feature.navItems,
            consoleRoutes: feature.consoleRoutes,
          }))
        : []
      return [
        {
          availability: {
            id: row.id,
            status,
            statusReason: typeof row.status_reason === 'string' ? row.status_reason : null,
          } satisfies OfExtensionAvailability,
          definitionSource: {
            id: row.id,
            displayName: typeof row.display_name === 'string' ? row.display_name : row.id,
            features,
          },
        },
      ]
    })
    if (generation === this.stateGeneration) {
      this.extensionAvailability = registered.map((entry) => entry.availability)
      this.extensionDefinitions = extensionFeatureDefinitions(
        registered.map((entry) => entry.definitionSource)
      )
    }
    return this.view()
  }

  view(): FeatureList {
    const states = this.resolve()
    return {
      features: this.allDefinitions().map((definition) =>
        featureStatusView(
          definition.id,
          states[definition.id]!,
          this.revisionValues[definition.id] ?? 0
        )
      ),
    }
  }

  /** Effective state of the features declared by one extension. */
  extensionView(extensionId: string): FeatureList {
    const prefix = `ext.${extensionId}.`
    return {
      features: this.view().features.filter((feature) => feature.id.startsWith(prefix)),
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

  /** Detailed effective state of every team-scoped feature inside one team.
   * Instance-only features are deliberately absent: a team cannot override
   * them, so they are not team policy. */
  teamView(teamId: string): TeamFeatureList {
    const instanceStates = this.resolve()
    const teamStates = this.resolveTeam(teamId)
    return {
      features: this.allDefinitions()
        .filter((definition) => (definition.scopes as readonly string[]).includes('team'))
        .map((definition) =>
          teamFeatureStatusView(
            definition.id,
            teamStates[definition.id]!,
            this.teamRevisionValues[teamId]?.[definition.id] ?? 0,
            instanceStates[definition.id]!,
            this.revisionValues[definition.id] ?? 0
          )
        ),
    }
  }

  memberTeamView(teamId: string): FeatureMemberList {
    return {
      features: this.teamView(teamId).features.map((feature) => ({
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

  /** Drop one team's in-memory overrides after the team-delete transaction
   * commits. Other replicas converge on the ordinary refresh; the writer must
   * not resurrect the dead team's switches if the id is recreated immediately. */
  forgetTeam(teamId: string): void {
    if (this.teamOverrideValues[teamId]) {
      const next = { ...this.teamOverrideValues }
      delete next[teamId]
      this.teamOverrideValues = next
    }
    if (this.teamRevisionValues[teamId]) {
      const next = { ...this.teamRevisionValues }
      delete next[teamId]
      this.teamRevisionValues = next
    }
    this.stateGeneration += 1
  }

  /** Effective team-scoped admission. Instance off always wins through the
   * resolver; unavailable still does not mean explicitly off. */
  isTeamOn(featureId: string, teamId: string): boolean {
    return this.resolveTeam(teamId)[featureId]?.status === 'on'
  }

  isTeamOff(featureId: string, teamId: string): boolean {
    return this.resolveTeam(teamId)[featureId]?.status === 'off'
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
        this.stateGeneration += 1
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

  private async count(client: PoolClient, sql: string, params: unknown[] = []): Promise<number> {
    const { rows } = await client.query(sql, params)
    return Number((rows[0] as { count?: unknown } | undefined)?.count ?? 0)
  }

  private async impactSummary(
    client: PoolClient,
    featureId: string,
    teamId?: string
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
    } else if (featureId === 'queues') {
      counts.existingQueues = await this.count(
        client,
        'select count(*)::int as count from plane_queues where ($1::text is null or team_id=$1)',
        [teamId ?? null]
      )
    } else if (featureId === 'hyperdrive') {
      counts.existingHyperdrives = await this.count(
        client,
        'select count(*)::int as count from plane_hyperdrives where ($1::text is null or team_id=$1)',
        [teamId ?? null]
      )
    } else if (featureId === 'workflows') {
      counts.existingWorkflows = await this.count(
        client,
        'select count(*)::int as count from plane_workflows where ($1::text is null or team_id=$1)',
        [teamId ?? null]
      )
    } else if (featureId === 'durableObjects') {
      counts.existingDurableObjectClasses = await this.count(
        client,
        `select count(*)::int as count
           from plane_do_classes d join plane_workers w on w.id=d.worker_id
          where ($1::text is null or w.team_id=$1)`,
        [teamId ?? null]
      )
    } else if (featureId === 'r2PublicAccess') {
      counts.publicR2Buckets = await this.count(
        client,
        `select count(*)::int as count from plane_r2_buckets
          where public_access=true and ($1::text is null or team_id=$1)`,
        [teamId ?? null]
      )
    } else if (featureId === 'd1TimeTravel') {
      counts.existingD1Databases = await this.count(
        client,
        'select count(*)::int as count from plane_d1_databases where ($1::text is null or team_id=$1)',
        [teamId ?? null]
      )
    } else if (featureId === 'extensions') {
      counts.existingExtensions = await this.count(
        client,
        'select count(*)::int as count from plane_extensions'
      )
    } else if (featureId === 'tcpIngress') {
      counts.existingTcpRoutes = await this.count(
        client,
        `select count(*)::int as count from plane_worker_tcp_routes
          where released_at is null and ($1::text is null or team_id=$1)`,
        [teamId ?? null]
      )
      return {
        message:
          'Turning this off closes the public TCP listeners of existing routes. The routes stay stored and reopen when it is turned back on.',
        counts,
      }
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
    const definition = this.allDefinitions().find((entry) => entry.id === featureId)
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

  /** Existence check shared by the team read surfaces. Writes take the team
   * row lock themselves before revalidating the caller's owner role. */
  async assertTeamExists(teamId: string): Promise<void> {
    const { rows } = await this.pool.query('select team_id from plane_teams where team_id=$1', [
      teamId,
    ])
    if (rows.length === 0) {
      throw new OfControlError(404, 'Team not found', 'OF_TEAM_NOT_FOUND')
    }
  }

  /** Read-only team disable impact preview. Counts are filtered to the team;
   * the same compare-and-swap revision rule as the instance preview applies. */
  async teamImpactPreview(teamId: string, featureId: string): Promise<TeamFeatureImpactResult> {
    const definition = this.allDefinitions().find((entry) => entry.id === featureId)
    if (!definition || !(definition.scopes as readonly string[]).includes('team')) {
      throw new OfControlError(404, `Unknown team feature: ${featureId}`, 'OF_NOT_FOUND')
    }
    await this.refresh()
    await this.assertTeamExists(teamId)
    const client = await this.pool.connect()
    try {
      const impact = await this.impactSummary(client, featureId, teamId)
      const state = this.resolveTeam(teamId)[featureId]!
      const instanceState = this.resolve()[featureId]!
      return {
        feature: teamFeatureStatusView(
          featureId,
          state,
          this.teamRevisionValues[teamId]?.[featureId] ?? 0,
          instanceState,
          this.revisionValues[featureId] ?? 0
        ),
        impact,
      }
    } finally {
      client.release()
    }
  }

  /** Compare-and-swap one team override inside the instance ceiling. When
   * `ownerLogin` is present the team row lock is taken first and the live
   * owner role is re-read inside the transaction, linearizing the write with
   * owner revocation exactly like the other team-governance mutations. */
  async updateTeam(
    teamId: string,
    featureId: string,
    input: FeatureUpdateInput,
    audit: FeatureWriteAudit,
    options: { ownerLogin?: string } = {}
  ): Promise<TeamFeatureUpdateResult> {
    const definition = this.allDefinitions().find((entry) => entry.id === featureId)
    if (!definition || !(definition.scopes as readonly string[]).includes('team')) {
      throw new OfControlError(404, `Unknown team feature: ${featureId}`, 'OF_NOT_FOUND')
    }
    await this.refresh()

    const client = await this.pool.connect()
    let inTransaction = false
    try {
      await client.query('begin')
      inTransaction = true
      const team = await client.query(
        'select team_id from plane_teams where team_id=$1 for update',
        [teamId]
      )
      if (team.rows.length === 0) {
        throw new OfControlError(404, 'Team not found', 'OF_TEAM_NOT_FOUND')
      }
      if (options.ownerLogin) {
        const role = await lockedActiveTeamRole(client, teamId, options.ownerLogin)
        if (!role || !canManageTeamWithRole(role)) {
          throw new OfControlError(
            403,
            'Team feature governance requires the team owner role with the member credential or a console session',
            'OF_TEAM_OWNER_REQUIRED'
          )
        }
      }
      // Serialize with installation writes before evaluating the ceiling.
      // The instance rows below are authoritative inside this transaction;
      // otherwise a team enable could race a concurrent instance disable and
      // pass the ceiling check from a pre-transaction cache.
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `plane-feature:${FEATURE_OVERRIDE_SCOPE}:${FEATURE_OVERRIDE_SCOPE_ID}`,
      ])
      const { rows: instanceStored } = await client.query(
        `select scope, scope_id, feature_id, enabled, revision
           from plane_feature_overrides
          where scope=$1 and scope_id=$2`,
        [FEATURE_OVERRIDE_SCOPE, FEATURE_OVERRIDE_SCOPE_ID]
      )
      const instanceOverrides = booleanRows(instanceStored as StoredOverrideRow[])
      const instanceRevisions = revisions(instanceStored as StoredOverrideRow[])
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `plane-feature:${FEATURE_TEAM_OVERRIDE_SCOPE}:${teamId}`,
      ])
      const { rows } = await client.query(
        `select scope, scope_id, feature_id, enabled, revision
           from plane_feature_overrides
          where scope=$1 and scope_id=$2`,
        [FEATURE_TEAM_OVERRIDE_SCOPE, teamId]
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
        const candidate = resolveTeamFeatureStates({
          definitions: this.allDefinitions(),
          overrides: instanceOverrides,
          teamOverrides: nextOverrides,
          provisioning: this.provisioning(),
          cells: this.cells,
          extensions: this.extensionAvailability,
        })[featureId]!
        if (candidate.status !== 'on') {
          const instanceState = resolveFeatureStates({
            definitions: this.allDefinitions(),
            overrides: instanceOverrides,
            provisioning: this.provisioning(),
            cells: this.cells,
            extensions: this.extensionAvailability,
          })[featureId]!
          throw featureUnavailable(
            featureId,
            candidate.reason ??
              (instanceState.status === 'off' ? { code: 'instance_off' as const } : undefined)
          )
        }
      }

      let wrote = false
      if (input.enabled === null) {
        if (currentRow) {
          const result = await client.query(
            `delete from plane_feature_overrides
              where scope=$1 and scope_id=$2 and feature_id=$3 and revision=$4`,
            [FEATURE_TEAM_OVERRIDE_SCOPE, teamId, featureId, currentRevision]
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
            FEATURE_TEAM_OVERRIDE_SCOPE,
            teamId,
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
          [FEATURE_TEAM_OVERRIDE_SCOPE, teamId, featureId, input.enabled, audit.actorId]
        )
        if ((result.rowCount ?? 0) !== 1) throw featureConflict(featureId)
        wrote = true
      }

      const impact =
        input.enabled === false ? await this.impactSummary(client, featureId, teamId) : undefined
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
            scope: FEATURE_TEAM_OVERRIDE_SCOPE,
            scopeId: teamId,
            from: typeof currentRow?.enabled === 'boolean' ? (currentRow.enabled as boolean) : null,
            to: input.enabled,
            stage: definition.stage,
          },
        })
      }
      await client.query('commit')
      inTransaction = false

      this.stateGeneration += 1
      this.teamOverrideValues = { ...this.teamOverrideValues, [teamId]: nextOverrides }
      const revisionsForTeam = { ...(this.teamRevisionValues[teamId] ?? {}) }
      if (input.enabled === null) delete revisionsForTeam[featureId]
      else revisionsForTeam[featureId] = nextRevision
      this.teamRevisionValues = { ...this.teamRevisionValues, [teamId]: revisionsForTeam }
      const state = resolveTeamFeatureStates({
        definitions: this.allDefinitions(),
        overrides: instanceOverrides,
        teamOverrides: nextOverrides,
        provisioning: this.provisioning(),
        cells: this.cells,
        extensions: this.extensionAvailability,
      })[featureId]!
      const instanceState = resolveFeatureStates({
        definitions: this.allDefinitions(),
        overrides: instanceOverrides,
        provisioning: this.provisioning(),
        cells: this.cells,
        extensions: this.extensionAvailability,
      })[featureId]!
      return {
        feature: teamFeatureStatusView(
          featureId,
          state,
          input.enabled === null ? 0 : nextRevision,
          instanceState,
          instanceRevisions[featureId] ?? 0
        ),
        ...(impact ? { impact } : {}),
      }
    } catch (error) {
      if (inTransaction) await client.query('rollback').catch(() => {})
      throw error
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
    const definition = this.allDefinitions().find((entry) => entry.id === featureId)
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
          definitions: this.allDefinitions(),
          overrides: nextOverrides,
          provisioning: this.provisioning(),
          cells: this.cells,
          extensions: this.extensionAvailability,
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

      this.stateGeneration += 1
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
