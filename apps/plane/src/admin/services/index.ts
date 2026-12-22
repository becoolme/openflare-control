import type { Hono } from 'hono'
import { type AdminDeps, maskOrigin, rows } from '../context.js'
import { filterRowsForTeamFeature } from '../../featureGates.js'
import { registerD1Service } from './d1.js'
import { registerHyperdriveService } from './hyperdrive.js'
import { registerK2Service } from './k2.js'
import { registerPgService } from './pg.js'
import { registerKvService } from './kv.js'
import { registerQueueService } from './queues.js'
import { registerR2Service } from './r2.js'
import { registerR2PublicService } from '../r2Public.js'
import { registerWorkflowService } from './workflows.js'
import { registerVectorizeService } from './vectorize.js'
import { registerCacheService } from './cache.js'
import { registerAnalyticsService } from './analytics.js'

export function registerServices(app: Hono, deps: AdminDeps): void {
  registerD1Service(app, deps)
  registerR2Service(app, deps)
  registerR2PublicService(app, deps)
  registerKvService(app, deps)
  registerHyperdriveService(app, deps)
  registerPgService(app, deps)
  registerK2Service(app, deps)
  registerQueueService(app, deps)
  registerWorkflowService(app, deps)
  registerVectorizeService(app, deps)
  registerCacheService(app, deps)
  registerAnalyticsService(app, deps)

  // One catalog for "what does this cell own?" — used by the console/CLI to
  // assemble worker bindings without knowing every resource table.
  app.get('/api/v1/cells/:cellId/services', async (c) => {
    const cell = c.req.param('cellId')
    const scope = [cell, c.req.query('teamId') ?? null]
    // Sequential, on the shared pool: nine concurrent catalog queries
    // would hold almost every pooled connection for one read-only
    // request and starve unrelated traffic behind the pool timeout.
    // Each query also selects only the columns the catalog mapping
    // below reads — credential columns were previously hauled through
    // `select *` only to be reduced to a boolean.
    const d1 = await rows(
      deps,
      'select database_id, team_id, name from plane_d1_databases where cluster_id=$1 and ($2::text is null or team_id=$2) order by name',
      scope
    )
    const r2 = await rows(
      deps,
      'select bucket_name, bucket_id, team_id from plane_r2_buckets where cluster_id=$1 and ($2::text is null or team_id=$2) order by bucket_name',
      scope
    )
    const kv = await rows(
      deps,
      'select namespace_id, team_id, title from plane_kv_namespaces where cluster_id=$1 and ($2::text is null or team_id=$2) order by title',
      scope
    )
    const queues = await rows(
      deps,
      'select queue_id, name, team_id, delivery_delay_seconds from plane_queues where cluster_id=$1 and ($2::text is null or team_id=$2) order by name',
      scope
    )
    const workflows = await rows(
      deps,
      'select workflow_id, binding, config_etag, limits_steps, service_worker_id, worker_id, name, class_name, team_id, success_retention_ms, error_retention_ms, concurrency_limit, admission_mode, queue_depth_limit from plane_workflows where cluster_id=$1 and ($2::text is null or team_id=$2) order by name',
      scope
    )
    const hyperdrive = await rows(
      deps,
      "select hyperdrive_id, team_id, name, origin, caching, (credential_user is not null and credential_user <> '') as credential_configured from plane_hyperdrives where cluster_id=$1 and ($2::text is null or team_id=$2) order by name",
      scope
    )
    const vectorize = await rows(
      deps,
      'select index_id, team_id, name, dimensions, metric from plane_vectorize_indexes where cluster_id=$1 and ($2::text is null or team_id=$2) order by name',
      scope
    )
    const k2 = await rows(
      deps,
      'select stream_id, team_id, name from plane_k2_streams where cluster_id=$1 and ($2::text is null or team_id=$2) order by name',
      scope
    )
    const pg = await rows(
      deps,
      "select pg_id, team_id, name, endpoint, tenant_slug, read_only, (credential_token is not null and credential_token <> '') as credential_configured from plane_pg_tenants where cluster_id=$1 and ($2::text is null or team_id=$2) order by name",
      scope
    )
    // mTLS certificates are team-scoped rather than cell-owned: an
    // unfiltered catalog answers the certificates of the teams present on
    // this cell, a filtered one exactly that team's. Metadata only — the
    // chain and the sealed key never leave the certificate routes.
    const mtlsCertificates = await rows(
      deps,
      `select certificate_id, team_id, name, not_after, revision from plane_mtls_certificates
        where ($2::text is not null and team_id=$2)
           or ($2::text is null and team_id in (
             select distinct team_id from plane_workers where cluster_id=$1))
        order by name`,
      scope
    )
    const teamOf = (row: Record<string, unknown>) =>
      typeof row.team_id === 'string' ? row.team_id : null
    // The catalog itself is shared binding inventory and stays reachable,
    // but rows owned by a team where the primitive is hidden must not leak
    // back into cell-wide or another team's catalog view.
    const visibleQueues = filterRowsForTeamFeature(deps.featureFlags, 'queues', queues, teamOf)
    const visibleWorkflows = filterRowsForTeamFeature(
      deps.featureFlags,
      'workflows',
      workflows,
      teamOf
    )
    const visibleHyperdrive = filterRowsForTeamFeature(
      deps.featureFlags,
      'hyperdrive',
      hyperdrive,
      teamOf
    )
    return c.json({
      data: {
        d1: d1.map((r) => ({
          databaseId: r.database_id,
          teamId: r.team_id,
          name: r.name,
          binding: {
            type: 'D1',
            resourceId: r.database_id,
            permissionRead: true,
            permissionWrite: true,
          },
        })),
        r2: r2.map((r) => ({
          bucketName: r.bucket_name,
          bucketId: r.bucket_id,
          teamId: r.team_id,
          binding: {
            type: 'R2',
            resourceId: r.bucket_name,
            permissionRead: true,
            permissionWrite: true,
          },
        })),
        kv: kv.map((r) => ({
          namespaceId: r.namespace_id,
          title: r.title,
          teamId: r.team_id,
          binding: {
            type: 'KV',
            resourceId: r.namespace_id,
            permissionRead: true,
            permissionWrite: true,
          },
        })),
        queues: visibleQueues.map((r) => ({
          queueId: r.queue_id,
          name: r.name,
          teamId: r.team_id,
          deliveryDelaySeconds: r.delivery_delay_seconds,
          binding: {
            type: 'QUEUE',
            resourceId: r.queue_id,
            permissionRead: true,
            permissionWrite: true,
            ...(r.delivery_delay_seconds == null
              ? {}
              : { deliveryDelaySeconds: r.delivery_delay_seconds }),
          },
        })),
        workflows: visibleWorkflows.map((r) => ({
          workflowId: r.workflow_id,
          bindingName: r.binding,
          configEtag: r.config_etag,
          limitsSteps: r.limits_steps,
          serviceWorkerId: r.service_worker_id,
          workerId: r.worker_id,
          name: r.name,
          className: r.class_name,
          teamId: r.team_id,
          successRetentionMs:
            r.success_retention_ms == null ? null : Number(r.success_retention_ms),
          errorRetentionMs: r.error_retention_ms == null ? null : Number(r.error_retention_ms),
          concurrencyLimit: r.concurrency_limit == null ? null : Number(r.concurrency_limit),
          admissionMode: r.admission_mode == null ? null : String(r.admission_mode),
          queueDepthLimit: r.queue_depth_limit == null ? null : Number(r.queue_depth_limit),
        })),
        vectorize: vectorize.map((r) => ({
          indexId: r.index_id,
          teamId: r.team_id,
          name: r.name,
          dimensions: Number(r.dimensions),
          metric: r.metric,
          binding: {
            type: 'VECTORIZE',
            resourceId: r.index_id,
            indexName: r.name,
            dimensions: Number(r.dimensions),
            metric: r.metric,
            permissionRead: true,
            permissionWrite: true,
          },
        })),
        hyperdrive: visibleHyperdrive.map((r) => ({
          hyperdriveId: r.hyperdrive_id,
          teamId: r.team_id,
          name: r.name,
          // Same masking as the hyperdrive GETs — a legacy origin with
          // embedded userinfo must not leak through the catalog either.
          origin: maskOrigin(r as { origin: string }).origin,
          caching: r.caching,
          credentialConfigured: r.credential_configured === true,
          binding: {
            type: 'HYPERDRIVE',
            resourceId: `ofdb:${r.hyperdrive_id}`,
            permissionRead: true,
            permissionWrite: true,
          },
        })),
        pg: pg.map((r) => ({
          pgId: r.pg_id,
          teamId: r.team_id,
          name: r.name,
          endpoint: r.endpoint,
          tenantSlug: r.tenant_slug,
          readOnly: r.read_only,
          credentialConfigured: r.credential_configured === true,
          binding: {
            type: 'PG',
            resourceId: `ofpg:${r.pg_id}`,
            permissionRead: true,
            permissionWrite: true,
          },
        })),
        k2: k2.map((r) => ({
          streamId: r.stream_id,
          teamId: r.team_id,
          name: r.name,
          binding: {
            type: 'K2',
            resourceId: r.stream_id,
            permissionRead: true,
            permissionWrite: true,
          },
        })),
        mtlsCertificates: mtlsCertificates.map((r) => ({
          certificateId: r.certificate_id,
          teamId: r.team_id,
          name: r.name,
          notAfter: r.not_after,
          revision: Number(r.revision),
          binding: {
            type: 'MTLS_CERTIFICATE',
            resourceId: r.certificate_id,
            permissionRead: true,
            permissionWrite: true,
          },
        })),
      },
    })
  })
}
