export function workerPath(worker: { teamId: string; name: string }, tab = ''): string {
  return `/workers/${encodeURIComponent(worker.name)}${tab}?team=${encodeURIComponent(worker.teamId)}`
}
