export const STEP_UP_RISKS = ['low', 'medium', 'high', 'critical'] as const
export type StepUpRisk = (typeof STEP_UP_RISKS)[number]

export type StepUpCatalogEntry = [
  id: string,
  risk: StepUpRisk,
  label: string,
  routes: readonly string[],
]

export const STEP_UP_CELL_ROUTE = '/api/v1/cells/:cellId'
export const STEP_UP_TEAM_ROUTE = `${STEP_UP_CELL_ROUTE}/teams/:teamId`
export const STEP_UP_WORKER_ROUTE = `${STEP_UP_TEAM_ROUTE}/workers/:name`
export const STEP_UP_CONTAINER_ROUTE = `${STEP_UP_TEAM_ROUTE}/containers/:name`
export const STEP_UP_D1_ROUTE = `${STEP_UP_CELL_ROUTE}/d1/databases/:databaseId`
export const STEP_UP_WORKER_LABELS_ROUTE = '/api/v1/workers/:workerId/labels'
