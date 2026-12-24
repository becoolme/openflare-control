/** Stable public inventory identities; route parameters are resolved by fixtures. */
export const metricEndpoints = {
  edgeAnalytics: 'GET /api/v1/teams/{teamId}/edge-security',
  d1Stats: 'GET /api/v1/cells/{cellId}/d1/databases/{databaseId}/stats',
  queueStats: 'GET /api/v1/cells/{cellId}/queues/{queueId}/stats',
  teamUsage: 'GET /api/v1/teams/{teamId}/usage',
  cellUsage: 'GET /api/v1/cells/{cellId}/usage',
  usageSeries: 'GET /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/usage/series',
  workerMetrics: 'GET /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/metrics',
  cellMetrics: 'GET /api/v1/cells/{cellId}/metrics',
  doStats: 'GET /api/v1/cells/{cellId}/durable-objects/{className}/stats',
  doInstances: 'GET /api/v1/cells/{cellId}/durable-objects/{className}/instances',
  workflowStats:
    'GET /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/workflows/{workflowName}/stats',
  workflowWorkerInstances:
    'GET /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/workflows/{workflowName}/instances',
  workflowCellInstances: 'GET /api/v1/cells/{cellId}/workflows/{name}/instances',
  hostMetrics: 'GET /api/v1/metrics/host',
  alerts: 'GET /api/v1/metrics/alerts',
  containerMetrics: 'GET /api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/metrics',
  observabilityLogStats: 'GET /api/v1/observability/logs/stats',
  r2Stats: 'GET /api/v1/cells/{cellId}/r2/buckets/{bucketName}/stats',
}
