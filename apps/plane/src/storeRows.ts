import type { Pool, PoolClient } from 'pg'
import type { OfAckTenantFailure, OfStorePublicationDetail } from 'openflare-control'

export type Row = Record<string, unknown>

export const mapPublication = (r: Row): OfStorePublicationDetail => ({
  id: r.id as string,
  cellId: r.cell_id as string,
  revision: Number(r.revision),
  payloadDigest: r.payload_digest as string,
  envelopeDigest: r.envelope_digest as string,
  clusterId: r.cell_id as string,
  envelope: r.envelope,
  publishedById: (r.published_by_id as string | null) ?? null,
  publishedBySource: (r.published_by_source as 'USER' | 'SYSTEM_RENEWAL') ?? 'USER',
  issuedAt: r.issued_at as Date,
  expiresAt: r.expires_at as Date,
  workerId: (r.worker_id as string | null) ?? null,
  versionId: (r.version_id as string | null) ?? null,
  cause: r.cause as string,
  ackStatus: r.ack_status as OfStorePublicationDetail['ackStatus'],
  ackedAt: (r.acked_at as Date | null) ?? null,
  ackRevision:
    r.ack_revision === null || r.ack_revision === undefined ? null : Number(r.ack_revision),
  ackEnvelopeDigest: (r.ack_envelope_digest as string | null) ?? null,
  ackReason: (r.ack_reason as string | null) ?? null,
  ackTenantFailures: (r.ack_tenant_failures as OfAckTenantFailure[] | null) ?? null,
})

export async function dependentCounts(db: Pool | PoolClient, worker: string) {
  const {
    rows: [counts],
  } = await db.query<{ service: number; durableObject: number; workflow: number }>(
    `
    select count(*) filter(where d.kind='SERVICE')::int as service,
      count(*) filter(where d.kind='DO')::int as "durableObject",
      count(*) filter(where d.kind='WORKFLOW')::int as workflow
    from plane_worker_dependencies d join plane_workers t on t.id=d.target_id and t.cluster_id=d.cell_id
    where t.id=$1 and d.source_id<>t.id`,
    [worker]
  )
  return counts!
}
