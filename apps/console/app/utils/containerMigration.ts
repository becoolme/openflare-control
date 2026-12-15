/** Client-side presentation helpers for cross-cell standalone-container
 * migrations. Pure (no Nuxt/runtime imports) so the migration console tests
 * exercise the same state and endpoint rules the component renders. */
import type {
  ContainerMigration,
  ContainerMigrationStep,
} from '../types/generated/plane-openapi.v1'

export type ContainerMigrationState = ContainerMigration['state']
export type ContainerMigrationStepStatus = ContainerMigrationStep['status']

export const CONTAINER_MIGRATION_FORWARD_STATES = [
  'planned',
  'quiescing',
  'moving-data',
  'deploying',
  'verifying',
  'awaiting-cutover',
  'cutover',
  'done',
] as const satisfies readonly ContainerMigrationState[]

export const CONTAINER_MIGRATION_STATES = [
  ...CONTAINER_MIGRATION_FORWARD_STATES,
  'rolling-back',
  'rolled-back',
] as const satisfies readonly ContainerMigrationState[]

const terminalStates = new Set<ContainerMigrationState>(['done', 'rolled-back'])
const rollbackStates = new Set<ContainerMigrationState>([
  'planned',
  'quiescing',
  'moving-data',
  'deploying',
  'verifying',
  'awaiting-cutover',
])

export function isTerminalContainerMigration(state: ContainerMigrationState): boolean {
  return terminalStates.has(state)
}

/** Mirrors the plane state machine: once `cutover` is entered, compensation
 * is closed and the migration only moves forward. */
export function canRollbackContainerMigration(state: ContainerMigrationState): boolean {
  return rollbackStates.has(state)
}

export function migrationStateLabel(state: ContainerMigrationState): string {
  switch (state) {
    case 'planned':
      return 'Planned'
    case 'quiescing':
      return 'Quiescing source'
    case 'moving-data':
      return 'Moving data'
    case 'deploying':
      return 'Deploying target'
    case 'verifying':
      return 'Verifying target'
    case 'awaiting-cutover':
      return 'Awaiting cutover'
    case 'cutover':
      return 'Cutting over'
    case 'done':
      return 'Done'
    case 'rolling-back':
      return 'Rolling back'
    case 'rolled-back':
      return 'Rolled back'
  }
}

export function migrationStateTone(
  state: ContainerMigrationState
): 'ok' | 'warn' | 'err' | 'info' | 'vio' | 'org' | 'neu' {
  switch (state) {
    case 'done':
      return 'ok'
    case 'rolled-back':
      return 'neu'
    case 'rolling-back':
      return 'warn'
    case 'awaiting-cutover':
      return 'warn'
    case 'cutover':
      return 'org'
    default:
      return 'info'
  }
}

export type MigrationTimelineStatus = 'done' | 'current' | 'pending' | 'interrupted'
export interface MigrationTimelineEntry {
  state: ContainerMigrationState
  label: string
  status: MigrationTimelineStatus
}

/** Render the forward path plus the rollback branch without pretending that
 * rollback means every earlier step completed. The origin state is the point
 * whose work was interrupted; later forward steps are not applicable. */
export function containerMigrationTimeline(
  state: ContainerMigrationState,
  rollbackOriginState: ContainerMigrationState | null = null
): MigrationTimelineEntry[] {
  if (state === 'rolling-back' || state === 'rolled-back') {
    const origin =
      rollbackOriginState && rollbackStates.has(rollbackOriginState)
        ? rollbackOriginState
        : 'awaiting-cutover'
    const originIndex = CONTAINER_MIGRATION_FORWARD_STATES.indexOf(
      origin as (typeof CONTAINER_MIGRATION_FORWARD_STATES)[number]
    )
    const entries = CONTAINER_MIGRATION_FORWARD_STATES.slice(0, originIndex + 1).map(
      (step, index): MigrationTimelineEntry => ({
        state: step,
        label: migrationStateLabel(step),
        status: index < originIndex ? 'done' : 'interrupted',
      })
    )
    entries.push({
      state: 'rolling-back',
      label: migrationStateLabel('rolling-back'),
      status: state === 'rolling-back' ? 'current' : 'done',
    })
    entries.push({
      state: 'rolled-back',
      label: migrationStateLabel('rolled-back'),
      status: state === 'rolled-back' ? 'current' : 'pending',
    })
    return entries
  }

  const currentIndex = CONTAINER_MIGRATION_FORWARD_STATES.indexOf(
    state as (typeof CONTAINER_MIGRATION_FORWARD_STATES)[number]
  )
  return CONTAINER_MIGRATION_FORWARD_STATES.map((step, index) => ({
    state: step,
    label: migrationStateLabel(step),
    status:
      state === 'done' || index < currentIndex
        ? 'done'
        : index === currentIndex
          ? 'current'
          : 'pending',
  }))
}

export interface MigrationEndpointRow {
  portName: string
  sourceHostPort: number | null
  targetHostPort: number | null
  sourceAddress: string | null
  targetAddress: string | null
  allowCidrs: string[]
  /** True when the planned endpoint the user reviews differs from the source. */
  changed: boolean
  /** The management plan intentionally does not promise a numeric target port
   * before the placement step allocates it. */
  targetPortPending: boolean
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Read the public-TCP handoff exactly as the management API returns it. The
 * pre-cutover plan carries source ports and the two cell addresses; numeric
 * target ports are added to cutover evidence only after allocation. */
export function plannedMigrationEndpoints(plan: Record<string, unknown>): MigrationEndpointRow[] {
  const ports = Array.isArray(plan.ports) ? plan.ports : []
  const sourceAddress = textOrNull(plan.sourceAddress)
  const targetAddress = textOrNull(plan.targetAddress)
  return ports.flatMap((entry): MigrationEndpointRow[] => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
    const record = entry as Record<string, unknown>
    const portName = textOrNull(record.portName)
    if (!portName) return []
    const sourceHostPort = numberOrNull(record.sourceHostPort)
    const targetHostPort = numberOrNull(record.targetHostPort)
    return [
      {
        portName,
        sourceHostPort,
        targetHostPort,
        sourceAddress,
        targetAddress,
        allowCidrs: Array.isArray(record.allowCidrs)
          ? record.allowCidrs.filter((cidr): cidr is string => typeof cidr === 'string')
          : [],
        changed:
          sourceAddress !== targetAddress ||
          (targetHostPort !== null && sourceHostPort !== targetHostPort),
        targetPortPending: targetHostPort === null,
      },
    ]
  })
}

/** Must match the plane's acknowledgement rule: an address change with at
 * least one public TCP exposure requires the explicit checkbox. */
export function migrationEndpointAckRequired(plan: Record<string, unknown>): boolean {
  return (
    Array.isArray(plan.ports) && plan.ports.length > 0 && plan.sourceAddress !== plan.targetAddress
  )
}

export function migrationEndpointText(address: string | null, hostPort: number | null): string {
  if (!address && !hostPort) return '—'
  if (!address) return `:${hostPort ?? '—'}`
  if (!hostPort) return address
  return `${address}:${hostPort}`
}

/** Compact a JSON value for an operator-visible evidence table. Strings stay
 * readable; structure remains exact JSON rather than a lossy stringification. */
export function migrationEvidenceText(value: unknown): string {
  if (value == null) return '—'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

export interface MigrationEvidenceRow {
  key: string
  value: string
}

export function migrationConflictRows(conflict: Record<string, unknown>): MigrationEvidenceRow[] {
  return Object.keys(conflict)
    .sort()
    .map((key) => ({ key, value: migrationEvidenceText(conflict[key]) }))
}

/** Order step evidence by the migration state machine rather than by the
 * persistence query's step-key alphabetical tie-breaker. Unknown future steps
 * stay last in input order. */
export function orderedMigrationSteps(
  steps: readonly ContainerMigrationStep[]
): ContainerMigrationStep[] {
  const order = new Map<string, number>(
    CONTAINER_MIGRATION_STATES.map((state, index) => [state, index])
  )
  return steps
    .map((step, index) => ({ step, index }))
    .sort((a, b) => {
      const stateDelta =
        (order.get(a.step.stepKey) ?? CONTAINER_MIGRATION_STATES.length) -
        (order.get(b.step.stepKey) ?? CONTAINER_MIGRATION_STATES.length)
      if (stateDelta !== 0) return stateDelta
      if (a.step.attempt !== b.step.attempt) return a.step.attempt - b.step.attempt
      return a.index - b.index
    })
    .map(({ step }) => step)
}

export function migrationStepStatusTone(
  status: ContainerMigrationStepStatus
): 'ok' | 'warn' | 'err' | 'info' | 'vio' | 'org' | 'neu' {
  switch (status) {
    case 'DONE':
      return 'ok'
    case 'FAILED':
    case 'CONFLICT':
      return 'err'
    case 'RUNNING':
      return 'info'
    case 'PENDING':
      return 'warn'
    default:
      return 'neu'
  }
}

export function migrationStepWaiting(step: ContainerMigrationStep): string | null {
  const waiting = step.output?.waiting
  return typeof waiting === 'string' && waiting ? waiting : null
}

export interface CutoverEndpointChange {
  portName: string
  sourceHostPort: number | null
  targetHostPort: number | null
  sourceAddress: string | null
  targetAddress: string | null
}

/** Exact endpoint changes recorded by the completed cutover step. Earlier
 * attempts are ignored; the newest attempt is the authoritative evidence. */
export function cutoverEndpointChanges(
  steps: readonly ContainerMigrationStep[]
): CutoverEndpointChange[] {
  const cutover = [...steps]
    .filter((step) => step.stepKey === 'cutover')
    .sort((a, b) => b.attempt - a.attempt)[0]
  const changes = cutover?.output?.endpointChanges
  if (!Array.isArray(changes)) return []
  return changes.flatMap((entry): CutoverEndpointChange[] => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
    const record = entry as Record<string, unknown>
    const portName = textOrNull(record.portName)
    if (!portName) return []
    return [
      {
        portName,
        sourceHostPort: numberOrNull(record.sourceHostPort),
        targetHostPort: numberOrNull(record.targetHostPort),
        sourceAddress: textOrNull(record.sourceAddress),
        targetAddress: textOrNull(record.targetAddress),
      },
    ]
  })
}
