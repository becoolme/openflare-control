export function workerDeploymentInEnvelope(
  envelope: unknown,
  workerId: string
): { versionId: string; routeCount: number } | null {
  if (!envelope || typeof envelope !== 'object') return null
  const payload = (envelope as { payload?: unknown }).payload
  if (!payload || typeof payload !== 'object') return null
  const tenants = (payload as { tenants?: unknown }).tenants
  if (!Array.isArray(tenants)) return null
  for (const tenant of tenants) {
    if (!tenant || typeof tenant !== 'object') continue
    const workers = (tenant as { workers?: unknown }).workers
    if (!Array.isArray(workers)) continue
    for (const worker of workers) {
      if (!worker || typeof worker !== 'object') continue
      const entry = worker as {
        workerId?: unknown
        activeVersion?: unknown
        routes?: unknown
      }
      if (entry.workerId !== workerId) continue
      if (!entry.activeVersion || typeof entry.activeVersion !== 'object') return null
      const versionId = (entry.activeVersion as { versionId?: unknown }).versionId
      if (typeof versionId !== 'string') return null
      return {
        versionId,
        routeCount: Array.isArray(entry.routes) ? entry.routes.length : 0,
      }
    }
  }
  return null
}

export interface WorkerAckFailure {
  tenant: string
  code: string
  detail: string | null
}

/** Tenant failures from a cell ACK that target one Worker. A tenant-wide
 * failure (no `workerIds`) targets every Worker of that tenant; malformed
 * worker lists fail closed and target the Worker rather than silently
 * reporting success. */
export function ackFailuresTargetingWorker(
  failures: unknown,
  teamId: string,
  workerId: string
): WorkerAckFailure[] {
  if (!Array.isArray(failures)) return []
  const targeting: WorkerAckFailure[] = []
  for (const failure of failures) {
    if (!failure || typeof failure !== 'object') continue
    const entry = failure as {
      tenant?: unknown
      workerIds?: unknown
      code?: unknown
      detail?: unknown
    }
    if (entry.tenant !== teamId) continue
    if (Array.isArray(entry.workerIds) && !entry.workerIds.includes(workerId)) continue
    targeting.push({
      tenant: teamId,
      code: typeof entry.code === 'string' ? entry.code : 'unknown',
      detail: typeof entry.detail === 'string' ? entry.detail : null,
    })
  }
  return targeting
}

export function ackFailureTargetsWorker(
  failures: unknown,
  teamId: string,
  workerId: string
): boolean {
  return ackFailuresTargetingWorker(failures, teamId, workerId).length > 0
}
