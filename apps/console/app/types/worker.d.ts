/** Worker list/detail document as the console reads it. Split out of
 * useConsoleApi.ts under the shrink-only file-size budget and re-exported
 * there so existing imports keep working. */
export interface WorkerInfo {
  pendingTemplate?: { name: string; attemptId: string }
  workerId: string
  teamId: string
  name: string
  status: string
  activeVersionId: string | null
  projectName?: string | null
  environmentName?: string | null
  entrypoint: string
  compatibilityDate: string
  statusReason: string | null
  deployedAt: string | null
  labels?: Record<string, string>
  /** Gradual deployment: weighted versions sharing traffic; null/absent in
   *  the single-active-version model. */
  trafficSplit?: { versionId: string; percentage: number }[] | null
}
