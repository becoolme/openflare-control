/**
 * Post-deploy TLS audit for standalone containers.
 *
 * The deploy transaction only decides what workload the cell must run. This
 * audit runs after that commit, probes every verified custom hostname through
 * the same locked probe+persist pipeline as the sweep, and records a compact
 * evidence object on the immutable deployment row. Every failure is contained
 * here: routing, DNS or certificate trouble can mark the domain and the audit,
 * but can never roll back an already healthy workload deployment.
 */
import type { Pool } from 'pg'
import {
  probeAndPersistTlsState,
  TLS_RENEWAL_OVERDUE_MS,
  type HostnameTlsRow,
  type TlsProbeDeps,
  type TlsProbeRunState,
  type TlsStatus,
} from './tlsVerification.js'

/** Certificates inside this window should already have renewed; the edge
 * renewal pipeline starts well before expiry, so this is actionable evidence
 * even though the certificate is still technically valid. */
export const CONTAINER_TLS_RENEWAL_AUDIT_MS = TLS_RENEWAL_OVERDUE_MS

export type ContainerTlsAuditStatus = 'ok' | 'failed' | 'unknown'
export type ContainerTlsAuditHostStatus = TlsStatus | 'UNKNOWN'

export interface ContainerTlsAuditHost {
  hostname: string
  status: ContainerTlsAuditHostStatus
  error: string | null
  errorKind: string | null
  certExpiresAt: string | null
  actionRequired: boolean
}

export interface ContainerTlsAudit {
  version: 1
  status: ContainerTlsAuditStatus
  error: string | null
  checkedAt: string
  hostnames: ContainerTlsAuditHost[]
}

function auditHostname(outcome: TlsProbeRunState, now: Date): ContainerTlsAuditHost {
  if (outcome.outcome === 'unknown') {
    return {
      hostname: outcome.hostname,
      status: 'UNKNOWN',
      error: outcome.error,
      errorKind: null,
      certExpiresAt: null,
      actionRequired: false,
    }
  }
  const certExpiresAt = outcome.certExpiresAt
  const expiring =
    outcome.status === 'ACTIVE' &&
    certExpiresAt !== null &&
    certExpiresAt.getTime() - now.getTime() < CONTAINER_TLS_RENEWAL_AUDIT_MS
  return {
    hostname: outcome.hostname,
    status: outcome.status,
    error: expiring
      ? `certificate expires ${certExpiresAt!.toISOString().slice(0, 10)} — renewal appears overdue`
      : outcome.error,
    errorKind: outcome.errorKind,
    certExpiresAt: certExpiresAt?.toISOString() ?? null,
    actionRequired: outcome.actionRequired || expiring,
  }
}

/** Pure aggregation, separated so boundary cases are testable without a
 * database or network. A concretely broken hostname outranks an inconclusive
 * one: the deployment is known to need attention rather than merely unknown. */
export function summarizeContainerTlsAudit(
  outcomes: readonly TlsProbeRunState[],
  now: Date = new Date()
): ContainerTlsAudit {
  const hostnames = outcomes.map((outcome) => auditHostname(outcome, now))
  const failed = hostnames.filter(
    (host) => host.actionRequired || (host.status !== 'ACTIVE' && host.status !== 'UNKNOWN')
  )
  const unknown = hostnames.filter((host) => host.status === 'UNKNOWN')
  const status: ContainerTlsAuditStatus = failed.length
    ? 'failed'
    : unknown.length
      ? 'unknown'
      : 'ok'
  return {
    version: 1,
    status,
    error: failed[0]?.error ?? (status === 'unknown' ? (unknown[0]?.error ?? null) : null),
    checkedAt: now.toISOString(),
    hostnames,
  }
}

/** Run and record one post-deploy audit. Returns null when the container has
 * no verified custom hostname to audit; the deployment then honestly has no
 * TLS evidence because no custom TLS edge exists for it. */
export async function auditContainerTls(
  deps: TlsProbeDeps & { pool: Pool },
  containerId: string,
  deploymentId: string
): Promise<ContainerTlsAudit | null> {
  const { rows } = await deps.pool.query<HostnameTlsRow>(
    `select id, hostname, verified_at, tls_status
       from plane_hostnames
      where container_id=$1 and kind='CUSTOM' and status='VERIFIED' and route_enabled
      order by hostname`,
    [containerId]
  )
  if (rows.length === 0) return null
  const outcomes: TlsProbeRunState[] = []
  // Sequential by design: post-deploy evidence must not turn one redeploy of
  // a multi-domain container into a burst of simultaneous ACME triggers.
  for (const row of rows) {
    try {
      outcomes.push(await probeAndPersistTlsState(deps, row))
    } catch (error) {
      // A plane/database fault is inconclusive evidence, not a domain failure.
      outcomes.push({
        outcome: 'unknown',
        hostname: row.hostname,
        error: `audit error: ${error instanceof Error ? error.message.slice(0, 120) : 'unknown'}`,
        checkedAt: new Date(),
      })
    }
  }
  const audit = summarizeContainerTlsAudit(outcomes)
  await deps.pool.query(
    `update plane_container_deployments set tls_audit=$3
      where deployment_id=$1 and container_id=$2`,
    [deploymentId, containerId, JSON.stringify(audit)]
  )
  return audit
}

/** Fire-and-forget scheduling seam for mutation responses. The audit is
 * deliberately outside the deploy transaction; logging is the only thing to
 * do with a post-commit audit infrastructure failure. */
export function scheduleContainerTlsAudit(
  deps: TlsProbeDeps & { pool: Pool },
  containerId: string,
  deploymentId: string
): void {
  void auditContainerTls(deps, containerId, deploymentId).catch((error) => {
    console.error(
      `[openflare-plane] post-deploy TLS audit failed for container ${containerId}:`,
      error instanceof Error ? error.message : error
    )
  })
}
