/**
 * Workflow document and statistics types, split out of useConsoleApi.ts under
 * the shrink-only file-size budget. Consumers pick them up through the Nuxt
 * composables auto-import scan or import them from this module directly.
 */
export interface WorkflowInfo {
  workflow_id: string
  worker_id: string
  team_id: string
  cluster_id: string
  name: string
  class_name: string
  created_at: string
  admission_mode: 'reject' | 'queue' | null
  queue_depth_limit: number | null
}

export interface WorkflowStatsInfo {
  runningInstances: number | null
  waitingInstances: number | null
  completedInstances: number | null
  erroredInstances: number | null
  workflow: string
  className: string
  ops: number
  pendingOps: number
  failedOps: number
  instances: number | null
  storageBytes: number | null
  truncated: boolean | null
  sampledAt: string | null
  note: string
}
