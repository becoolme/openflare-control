export const CONTAINER_MIGRATION_STATES = [
  'planned',
  'quiescing',
  'moving-data',
  'deploying',
  'verifying',
  'awaiting-cutover',
  'cutover',
  'done',
  'rolling-back',
  'rolled-back',
] as const

export type ContainerMigrationState = (typeof CONTAINER_MIGRATION_STATES)[number]

export const CONTAINER_MIGRATION_CUTOVER_MODES = ['manual', 'automatic'] as const
export type ContainerMigrationCutoverMode = (typeof CONTAINER_MIGRATION_CUTOVER_MODES)[number]

export const CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_DEFAULT = 24
export const CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MIN = 1
export const CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MAX = 168

export const CONTAINER_MIGRATION_STEP_STATUSES = [
  'PENDING',
  'RUNNING',
  'DONE',
  'FAILED',
  'CONFLICT',
  'SKIPPED',
  'ROLLED_BACK',
] as const

export type ContainerMigrationStepStatus = (typeof CONTAINER_MIGRATION_STEP_STATUSES)[number]

export const TERMINAL_CONTAINER_MIGRATION_STATES = ['done', 'rolled-back'] as const

const forwardTransitions = new Map<ContainerMigrationState, ContainerMigrationState>([
  ['planned', 'quiescing'],
  ['quiescing', 'moving-data'],
  ['moving-data', 'deploying'],
  ['deploying', 'verifying'],
  ['verifying', 'awaiting-cutover'],
  ['awaiting-cutover', 'cutover'],
  ['cutover', 'done'],
])

// The SQL guard also has one executor-internal `cutover` ->
// `awaiting-cutover` reset for endpoint-plan invalidation. That edge is
// deliberately not in the unconditional transition API: it is valid only
// before placement is armed and only when the same update clears the stale
// confirmation digest.
const rollbackOrigins = new Set<ContainerMigrationState>([
  'planned',
  'quiescing',
  'moving-data',
  'deploying',
  'verifying',
  'awaiting-cutover',
])

export class ContainerMigrationTransitionError extends Error {
  readonly code = 'OF_CONTAINER_MIGRATION_INVALID_TRANSITION'

  constructor(
    readonly from: ContainerMigrationState,
    readonly to: ContainerMigrationState
  ) {
    super(`cannot transition container migration from ${from} to ${to}`)
    this.name = 'ContainerMigrationTransitionError'
  }
}

export function isContainerMigrationState(value: unknown): value is ContainerMigrationState {
  return (
    typeof value === 'string' && (CONTAINER_MIGRATION_STATES as readonly string[]).includes(value)
  )
}

export function isTerminalContainerMigrationState(state: ContainerMigrationState): boolean {
  return (TERMINAL_CONTAINER_MIGRATION_STATES as readonly string[]).includes(state)
}

export function canRollbackContainerMigration(state: ContainerMigrationState): boolean {
  return rollbackOrigins.has(state)
}

export function canTransitionContainerMigration(
  from: ContainerMigrationState,
  to: ContainerMigrationState
): boolean {
  if (from === to) return false
  if (forwardTransitions.get(from) === to) return true
  if (to === 'rolling-back') return rollbackOrigins.has(from)
  return from === 'rolling-back' && to === 'rolled-back'
}

export function assertContainerMigrationTransition(
  from: ContainerMigrationState,
  to: ContainerMigrationState
): void {
  if (!canTransitionContainerMigration(from, to)) {
    throw new ContainerMigrationTransitionError(from, to)
  }
}

export function nextContainerMigrationState(
  state: ContainerMigrationState
): ContainerMigrationState | null {
  if (state === 'rolling-back') return 'rolled-back'
  return forwardTransitions.get(state) ?? null
}
