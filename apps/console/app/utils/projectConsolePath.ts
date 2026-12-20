/** Console route for one project, optionally focused on one environment. */
export function projectConsolePath(
  project: string,
  teamId: string,
  environment?: string | null
): string {
  return (
    `/projects/${encodeURIComponent(project)}?team=${encodeURIComponent(teamId)}` +
    (environment ? `&env=${encodeURIComponent(environment)}` : '')
  )
}
