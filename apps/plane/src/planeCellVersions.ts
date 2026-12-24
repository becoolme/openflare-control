import type { PoolClient } from 'pg'
import {
  OfControlError,
  containerCapabilityNeeds,
  type OfCellCapabilities,
  type OfContainerView,
  type OfQuotasRecord,
} from 'openflare-control'
import { quotaNeeds } from './workerLimits.js'
import type { Row } from './storeRows.js'
import { cellCapabilityMissingError } from './capabilityMissing.js'
import { assertVersionBindingTargets } from './versionBindingTargets.js'

async function queryRows(client: PoolClient, sql: string, params: unknown[] = []): Promise<Row[]> {
  const res = await client.query(sql, params)
  return res.rows as Row[]
}

async function assertSingleActivationRow(
  result: { rowCount?: number | null },
  subject: 'worker' | 'version'
): Promise<void> {
  if ((result.rowCount ?? 0) === 0) {
    throw new OfControlError(
      404,
      subject === 'worker' ? 'Worker not found' : 'Version not found',
      subject === 'worker' ? 'OF_WORKER_NOT_FOUND' : 'OF_VERSION_NOT_FOUND'
    )
  }
  if ((result.rowCount ?? 0) !== 1) {
    throw new OfControlError(
      500,
      `${subject} activation did not update exactly one row`,
      'OF_ACTIVATION_ROW_COUNT_INVALID'
    )
  }
}

export async function planeCellActivateVersion(
  client: PoolClient,
  workerId: string,
  versionId: string
): Promise<void> {
  // Single-version activation is also the rollback operation out of a
  // mid-rollout split: the weighted set is always cleared here, so one
  // call restores 100% stable regardless of the previous split state.
  const worker = await client.query(
    'update plane_workers set active_version_id=$2, traffic_split=null where id=$1 returning id',
    [workerId, versionId]
  )
  await assertSingleActivationRow(worker, 'worker')
  await client.query(
    `update plane_versions set status='SUPERSEDED'
      where worker_id=$1 and version_id<>$2 and status='ACTIVE'`,
    [workerId, versionId]
  )
  const version = await client.query(
    `update plane_versions
        set status='ACTIVE', expected_vars_revision=null
      where worker_id=$1 and version_id=$2 returning version_id`,
    [workerId, versionId]
  )
  await assertSingleActivationRow(version, 'version')
}

/** Gradual deployment: point the worker at a weighted set of versions.
 * `entries` is pre-validated by the caller (2+ entries, unique versionIds,
 * integer percentages totalling 100). The primary member — highest
 * percentage, input order breaking ties — becomes `active_version_id`,
 * the pointer every worker-level consumer (bindings, crons, quotas, DO
 * classes) follows; members are configuration-identical by admission
 * rule, so the choice only decides which version a split-unaware reader
 * would consider "the" active one. */
export async function planeCellActivateVersionSet(
  client: PoolClient,
  workerId: string,
  entries: readonly { versionId: string; percentage: number }[]
): Promise<void> {
  let primary = entries[0]!
  for (const entry of entries) if (entry.percentage > primary.percentage) primary = entry
  const memberIds = entries.map((entry) => entry.versionId)
  const worker = await client.query(
    'update plane_workers set active_version_id=$2, traffic_split=$3 where id=$1 returning id',
    [workerId, primary.versionId, JSON.stringify(entries)]
  )
  await assertSingleActivationRow(worker, 'worker')
  await client.query(
    `update plane_versions set status='SUPERSEDED'
      where worker_id=$1 and not (version_id = any($2::text[])) and status='ACTIVE'`,
    [workerId, memberIds]
  )
  const versions = await client.query(
    `update plane_versions set status='ACTIVE', expected_vars_revision=null
      where worker_id=$1 and version_id = any($2::text[]) returning version_id`,
    [workerId, memberIds]
  )
  if ((versions.rowCount ?? 0) !== memberIds.length) {
    throw new OfControlError(404, 'Version not found', 'OF_VERSION_NOT_FOUND')
  }
}

export type PlaneCellVersionReferenceInput = {
  readonly versionId: string
  readonly quotas?: OfQuotasRecord | null
  readonly bindings?: readonly {
    readonly name?: string
    readonly type?: string
    readonly resourceId?: string
  }[]
  readonly varValues?: Readonly<Record<string, string>>
  readonly jsonVars?: Readonly<Record<string, unknown>> | null
  readonly versionMetadata?: string | null
  readonly queueConsumers?:
    | readonly {
        readonly queueId: string
        readonly queueName: string
        readonly deadLetterQueueId: string | null
      }[]
    | null
  readonly tailConsumers?: readonly string[] | null
  readonly streamingTailConsumers?: readonly string[] | null
  readonly containers?: readonly OfContainerView[] | null
}

/** Reference-plane-only: revalidate catalog-backed binding targets plus
 * queue/tail references against the current rows while holding share locks, so
 * a concurrent delete/suspend cannot race activation. Kept off OfCellTx
 * (reference-only hardening). */
export async function planeCellAssertVersionReferences(
  client: PoolClient,
  clusterId: string,
  teamId: string,
  workerIdToActivate: string,
  version: PlaneCellVersionReferenceInput
): Promise<void> {
  await assertVersionBindingTargets({
    client,
    teamId,
    clusterId,
    bindings: version.bindings ?? [],
    phase: 'activation',
    workerId: workerIdToActivate,
    versionId: version.versionId,
  })
  const needs = quotaNeeds(version.quotas)
  const hasJson = Object.keys(version.jsonVars ?? {}).length > 0
  const containerNeeds = containerCapabilityNeeds(version.containers)
  // mTLS certificate bindings fail the WHOLE snapshot on a cell that
  // predates the wire variant, so activation re-gates them exactly like
  // admission does — a rollback must never re-sign what the cell rejects.
  const hasMtls = (version.bindings ?? []).some((binding) => binding.type === 'MTLS_CERTIFICATE')
  if (
    hasJson ||
    hasMtls ||
    containerNeeds.containersDeclared ||
    version.versionMetadata ||
    needs.quotaDeviation ||
    needs.quotaOutboundDeviation
  ) {
    const [cell] = await queryRows(
      client,
      'select capabilities from plane_cells where cluster_id=$1 for share',
      [clusterId]
    )
    const caps = cell?.capabilities as OfCellCapabilities | null
    if (hasJson && caps?.jsonBindings !== true)
      throw cellCapabilityMissingError(
        clusterId,
        ['jsonBindings'],
        caps,
        'Cell lacks capability: jsonBindings'
      )
    if (hasMtls && caps?.mtlsCertificates !== true)
      throw cellCapabilityMissingError(
        clusterId,
        ['mtlsCertificates'],
        caps,
        'Cell lacks capability: mtlsCertificates'
      )
    if (caps) {
      const missing = []
      if (version.versionMetadata && !caps.versionMetadata) missing.push('versionMetadata')
      if (containerNeeds.containersDeclared && !caps.containers) missing.push('containers')
      if (containerNeeds.containerInstanceTypesDeclared && !caps.containerInstanceTypes)
        missing.push('containerInstanceTypes')
      if (containerNeeds.containerMaxInstancesDeclared && !caps.containerMaxInstances)
        missing.push('containerMaxInstances')
      if (containerNeeds.containerRegistryCredentialsDeclared && !caps.containerRegistryCredentials)
        missing.push('containerRegistryCredentials')
      if (needs.quotaDeviation && !caps.quotas) missing.push('quotas')
      if (needs.quotaOutboundDeviation && !caps.quotasOutboundConnections)
        missing.push('quotasOutboundConnections')
      if (missing.length) throw cellCapabilityMissingError(clusterId, missing, caps)
    }
  }
  for (const consumer of version.queueConsumers ?? []) {
    const [queue] = await queryRows(
      client,
      `select name,http_pull from plane_queues
          where queue_id=$1 and team_id=$2 and cluster_id=$3 for share`,
      [consumer.queueId, teamId, clusterId]
    )
    if (!queue) throw new OfControlError(409, 'Queue consumer target not found')
    if (queue.http_pull) throw new OfControlError(409, 'Queue has an HTTP pull consumer')
    if (String(queue.name) !== consumer.queueName) {
      throw new OfControlError(409, 'Queue consumer name does not match the target queue')
    }
    if (consumer.deadLetterQueueId !== null) {
      const [dlq] = await queryRows(
        client,
        `select 1 from plane_queues
            where queue_id=$1 and team_id=$2 and cluster_id=$3 for share`,
        [consumer.deadLetterQueueId, teamId, clusterId]
      )
      if (!dlq) throw new OfControlError(409, 'Dead-letter queue not found')
    }
  }
  const versionNames = new Set<string>()
  for (const binding of version.bindings ?? []) {
    if (typeof binding.name === 'string') versionNames.add(binding.name)
  }
  for (const name of Object.keys(version.jsonVars ?? {})) versionNames.add(name)
  for (const name of Object.keys(version.varValues ?? {})) versionNames.add(name)
  if (version.versionMetadata) versionNames.add(version.versionMetadata)
  const workflows = await queryRows(
    client,
    `select binding from plane_workflows where worker_id=$1 and binding is not null`,
    [workerIdToActivate]
  )
  for (const workflow of workflows) {
    if (versionNames.has(String(workflow.binding))) {
      throw new OfControlError(
        409,
        `Workflow binding "${String(workflow.binding)}" collides with the activated version`
      )
    }
  }

  for (const binding of version.bindings ?? []) {
    if (binding.type === 'FLAGSHIP' && typeof binding.resourceId === 'string') {
      const [app] = await queryRows(
        client,
        `select 1 from plane_flagship_apps
            where team_id=$1 and app_id=$2 for share`,
        [teamId, binding.resourceId]
      )
      if (!app) throw new OfControlError(409, 'Flagship app is no longer declared')
      continue
    }
    if (binding.type !== 'DO' || typeof binding.resourceId !== 'string') continue
    const sep = binding.resourceId.lastIndexOf(':')
    const declaringId = sep === -1 ? '' : binding.resourceId.slice(0, sep)
    const className = sep === -1 ? '' : binding.resourceId.slice(sep + 1)
    const [declaringWorker] = await queryRows(
      client,
      `select id from plane_workers
          where id=$1 and team_id=$2 and cluster_id=$3 for share`,
      [declaringId, teamId, clusterId]
    )
    if (!declaringWorker) {
      throw new OfControlError(409, 'DO binding declaring worker is not in this team/cell')
    }
    const [declared] = await queryRows(
      client,
      `select 1 from plane_do_classes
          where worker_id=$1 and class_name=$2 for share`,
      [declaringId, className]
    )
    if (!declared) {
      throw new OfControlError(409, `Durable Object class is not declared: ${className}`)
    }
  }

  const tailIds = [...(version.tailConsumers ?? []), ...(version.streamingTailConsumers ?? [])]
  if (tailIds.length === 0) return
  const found = await queryRows(
    client,
    `select id from plane_workers
        where id = any($1::text[]) and team_id=$2 and cluster_id=$3
          and runtime='OF' and status='ACTIVE' and active_version_id is not null
        for share`,
    [tailIds, teamId, clusterId]
  )
  if (found.length !== tailIds.length) {
    throw new OfControlError(409, 'Tail consumer target is not an active worker')
  }
}

/** Reference-plane-only helper used to validate the complete env namespace
 * at activation time. Secrets are persistent worker state and can change
 * after a version was created, so creation-time validation alone is not
 * sufficient for rollback/staged activation. */
export async function planeCellWorkerSecretCount(
  client: PoolClient,
  workerId: string
): Promise<number> {
  const [row] = await queryRows(
    client,
    'select count(*) as count from plane_secrets where worker_id=$1',
    [workerId]
  )
  return Number(row?.count ?? 0)
}

export type PlaneCellWorkerEnvState = {
  readonly vars: Readonly<Record<string, string>>
  readonly secretKeys: readonly string[]
  readonly workflowBindings: readonly string[]
}

export async function planeCellWorkerEnvState(
  client: PoolClient,
  workerId: string
): Promise<PlaneCellWorkerEnvState> {
  const vars = await queryRows(client, 'select key, value from plane_vars where worker_id=$1', [
    workerId,
  ])
  const secrets = await queryRows(client, 'select key from plane_secrets where worker_id=$1', [
    workerId,
  ])
  const workflows = await queryRows(
    client,
    'select binding from plane_workflows where worker_id=$1 and binding is not null',
    [workerId]
  )
  return {
    vars: Object.fromEntries(vars.map((row) => [String(row.key), String(row.value)])),
    secretKeys: secrets.map((row) => String(row.key)),
    workflowBindings: workflows.map((row) => String(row.binding)),
  }
}

/** Reference-plane-only: replace the worker's render-input vars with the
 * activated version's values inside the same cell transaction. Kept off
 * OfCellTx so other store implementations are not forced to grow it. */
export async function planeCellApplyVersionVars(
  client: PoolClient,
  workerId: string,
  vars: Readonly<Record<string, string>>
): Promise<void> {
  await client.query('delete from plane_vars where worker_id=$1', [workerId])
  for (const [key, value] of Object.entries(vars)) {
    await client.query(
      `insert into plane_vars (worker_id, key, value) values ($1,$2,$3)
         on conflict (worker_id, key) do update set value=excluded.value`,
      [workerId, key, value]
    )
  }
}
