export function workerDeploymentInEnvelope(
  envelope: unknown,
  workerId: string
): { versionId: string; routeCount: number } | null {
  if (!envelope || typeof envelope !== 'object') return null
  const payload = (envelope as { payload?: unknown }).payload
  if (!payload || typeof payload !== 'object') return null
  const tenants = (payload as { tenants?: unknown }).tenants
  if (!Array.isArray(tenants)) return null
  for (const tenant of tenants.slice(0, 1024)) {
    if (!tenant || typeof tenant !== 'object') continue
    const workers = (tenant as { workers?: unknown }).workers
    if (!Array.isArray(workers)) continue
    for (const worker of workers.slice(0, 1024)) {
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

export function ackFailureTargetsWorker(
  failures: unknown,
  teamId: string,
  workerId: string
): boolean {
  if (!Array.isArray(failures)) return false
  return failures.some((failure) => {
    if (!failure || typeof failure !== 'object') return false
    const entry = failure as { tenant?: unknown; workerIds?: unknown }
    if (entry.tenant !== teamId) return false
    return !Array.isArray(entry.workerIds) || entry.workerIds.includes(workerId)
  })
}
