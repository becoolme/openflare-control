import { consoleApi, type WorkerInfo } from './useConsoleApi'

export function apiUpdateWorkerLabels(
  workerId: string,
  input: { set?: Record<string, string>; remove?: string[] }
) {
  return consoleApi<{ worker: WorkerInfo; labels: Record<string, string> }>(
    `/api/v1/workers/${encodeURIComponent(workerId)}/labels`,
    { method: 'PATCH', body: input }
  )
}
