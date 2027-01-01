export function workerPath(worker: { teamId: string; name: string }, tab = ''): string {
  return `/workers/${encodeURIComponent(worker.name)}${tab}?team=${encodeURIComponent(worker.teamId)}`
}

/**
 * Canonical worker name, mirroring the plane's `workerName` schema and the
 * runtime's `valid_worker_name`: lowercase alphanumerics joined by single
 * hyphens, at most 63 characters. Names with `--` (the `<worker>--<team>`
 * hostname separator) or a trailing hyphen would pass a plain DNS-label
 * check but are excluded from every snapshot, so they are rejected here too.
 */
export const WORKER_NAME_RE = /^(?=.{1,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/

export function isValidWorkerName(name: string): boolean {
  return WORKER_NAME_RE.test(name)
}
