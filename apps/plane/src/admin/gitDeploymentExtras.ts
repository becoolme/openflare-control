import { randomBytes } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  FlagshipConfigError,
  MAX_WORKFLOWS_PER_WORKER,
  OfControlError,
  validateFlagshipConfig,
  workerBindingNameSchema,
  workerDoClassNameSchema,
} from 'openflare-control'
import { claimHostname, validateCustomHostname } from '../hostnames.js'
import { flagshipLockKey, type AdminDeps } from './context.js'
import {
  assertWorkflowCapabilities,
  loadCellCapabilities,
  normalizeArtifactWorkflowDeclarations,
  prepareWorkflowDeclaration,
  writeWorkflowDeclaration,
  type WorkflowDeclarationInput,
} from './services/workflows.js'
import { acquireAdvisoryXactLocks } from './workerVersionLocks.js'
import { cellCapabilityMissingError } from '../capabilityMissing.js'

/** Minimal scope every Git deployment operation is fenced to. */
export interface DeploymentResourceScope {
  cellId: string
  teamId: string
  workerId: string
  workerName: string
}

export interface HostnameArchive {
  hostnames: string[]
  routeHostnames: string[]
  customDomains: string[]
}

export interface DurableObjectBindingInput {
  name: string
  className: string
  scriptName: string | null
}

export interface DurableObjectClassDeclaration {
  className: string
  enableSql: boolean
}

export interface FlagshipAppInput {
  appId: string
  config: string
}

export interface ResolvedHostnameArchive {
  autoClaim: string[]
  archive: HostnameArchive
}

const PLANE_WORKER_NAME = /^(?=.{1,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/
const FLAGSHIP_APP_ID = /^[A-Za-z0-9_.:-]{1,128}$/

function invalid(message: string): never {
  throw new OfControlError(400, message, 'OF_GIT_RESOURCE_RESOLUTION_INVALID')
}

function notFound(message: string): never {
  throw new OfControlError(409, message, 'OF_GIT_RESOURCE_NOT_FOUND')
}

function conflict(message: string): never {
  throw new OfControlError(409, message, 'OF_GIT_RESOURCE_CONFLICT')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(object: Record<string, unknown>, keys: readonly string[], label: string): void {
  for (const key of Object.keys(object)) {
    if (!keys.includes(key)) invalid(`${label} has unknown field '${key}'`)
  }
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    invalid(`${label} must be an array of strings`)
  }
  return [...value]
}

export function normalizeHostnameArchive(
  deps: Pick<AdminDeps, 'defaultWorkerDomain' | 'previewDomain' | 'reservedWorkerLabels'>,
  raw: unknown
): HostnameArchive {
  if (!isPlainObject(raw)) invalid('deployment.hostnames must be an object')
  exactKeys(raw, ['hostnames', 'routeHostnames', 'customDomains'], 'deployment.hostnames')
  const out: HostnameArchive = { hostnames: [], routeHostnames: [], customDomains: [] }
  for (const key of ['hostnames', 'routeHostnames', 'customDomains'] as const) {
    if (!(key in raw)) invalid(`deployment.hostnames.${key} must be an array of strings`)
    const list = stringArray(raw[key], `deployment.hostnames.${key}`)
    out[key] = list.map((value, index) => {
      const label = `deployment.hostnames.${key}[${index}]`
      if (value.length === 0) invalid(`${label} must not be empty`)
      let normalized: string
      try {
        normalized = validateCustomHostname(value, {
          workerBaseDomain: deps.defaultWorkerDomain,
          reservedWorkerLabels: deps.reservedWorkerLabels,
          previewDomain: deps.previewDomain,
        })
      } catch (error) {
        if (error instanceof OfControlError) {
          throw new OfControlError(error.status, `${label}: ${error.message}`, error.errorCode)
        }
        throw error
      }
      if (normalized !== value) {
        invalid(`${label} must be the canonical lowercase hostname`)
      }
      return normalized
    })
  }
  return out
}

/**
 * Mirror `plane_hostname_plan` + `reconcile_plane_hostnames` from the CLI:
 * compute which hostnames are auto-claimed, require route-only hostnames to be
 * already verified, refuse undeclared custom hostnames, and refuse missing
 * names already claimed by another owner.
 */
export async function resolveHostnameArchive(
  client: PoolClient,
  deps: Pick<AdminDeps, 'defaultWorkerDomain' | 'previewDomain' | 'reservedWorkerLabels'>,
  scope: DeploymentResourceScope,
  raw: unknown
): Promise<ResolvedHostnameArchive> {
  const archive = normalizeHostnameArchive(deps, raw)
  const autoClaim: string[] = []
  const autoSeen = new Set<string>()
  for (const hostname of [...archive.hostnames, ...archive.customDomains]) {
    if (autoSeen.has(hostname)) continue
    autoSeen.add(hostname)
    autoClaim.push(hostname)
  }
  const requireExisting: string[] = []
  const requiredSeen = new Set<string>()
  for (const hostname of archive.routeHostnames) {
    if (autoSeen.has(hostname) || requiredSeen.has(hostname)) continue
    requiredSeen.add(hostname)
    requireExisting.push(hostname)
  }
  const desired = new Set<string>([...autoSeen, ...requiredSeen])

  const worker = await client.query(
    'select 1 from plane_workers where id=$1 and team_id=$2 and cluster_id=$3',
    [scope.workerId, scope.teamId, scope.cellId]
  )
  if ((worker.rowCount ?? 0) === 0) {
    throw new OfControlError(404, 'Worker not found')
  }
  const rows = (
    await client.query('select hostname, status, kind from plane_hostnames where worker_id=$1', [
      scope.workerId,
    ])
  ).rows as { hostname: string; status: string; kind: string }[]
  const all = new Set(rows.map((row) => String(row.hostname)))
  const verified = new Set(
    rows.filter((row) => row.status === 'VERIFIED').map((row) => String(row.hostname))
  )
  const statusByHostname = new Map(rows.map((row) => [String(row.hostname), String(row.status)]))
  const custom = new Set(
    rows.filter((row) => row.kind !== 'MANAGED').map((row) => String(row.hostname))
  )
  const desiredList = [...desired]
  if (desiredList.length > 0) {
    const occupying = (
      await client.query(
        `select hostname, worker_id, container_id, team_id
           from plane_hostnames
          where hostname = any($1::text[])
            and not (
              kind='CUSTOM' and status='PENDING'
              and verification_expires_at is not null
              and verification_expires_at <= now()
            )`,
        [desiredList]
      )
    ).rows as {
      hostname: string
      worker_id: string | null
      container_id: string | null
      team_id: string | null
    }[]
    const claimed = new Set<string>()
    for (const row of occupying) {
      if (row.worker_id === scope.workerId) continue
      if (claimed.has(row.hostname)) continue
      claimed.add(row.hostname)
      const sameTeam = row.team_id === scope.teamId
      let message = 'Hostname already claimed'
      if (sameTeam && row.worker_id !== null) {
        message = `Hostname already claimed by worker '${row.worker_id}'`
      } else if (sameTeam && row.container_id !== null) {
        message = `Hostname already claimed by container '${row.container_id}'`
      }
      throw new OfControlError(409, message, 'OF_HOSTNAME_TAKEN')
    }
  }
  for (const hostname of requireExisting) {
    if (!verified.has(hostname)) {
      invalid(`route hostname '${hostname}' is not already attached and verified on this worker`)
    }
  }
  for (const hostname of desired) {
    if (all.has(hostname) && statusByHostname.get(hostname) !== 'VERIFIED') {
      invalid(
        `hostname '${hostname}' exists but is not VERIFIED; resolve or remove that row explicitly before deploying`
      )
    }
  }
  const drift = [...custom].filter((hostname) => !desired.has(hostname))
  if (drift.length > 0) {
    invalid(
      `worker has custom hostnames not declared in config: ${drift.join(', ')}; remove them or declare them in config`
    )
  }
  const missing = autoClaim.filter((hostname) => !all.has(hostname))
  return { autoClaim: missing, archive }
}

export async function applyHostnameArchive(
  client: PoolClient,
  deps: Pick<AdminDeps, 'defaultWorkerDomain' | 'previewDomain' | 'reservedWorkerLabels'>,
  scope: DeploymentResourceScope,
  raw: unknown
): Promise<HostnameArchive> {
  const { autoClaim, archive } = await resolveHostnameArchive(client, deps, scope, raw)
  for (const hostname of autoClaim) {
    const claim = await claimHostname(client, {
      workerId: scope.workerId,
      hostname,
      status: 'PENDING',
      kind: 'CUSTOM',
    })
    if (claim.kind === 'MANAGED') continue
    await client.query(
      `update plane_hostnames set
         verification_token = case when verification_expires_at > now() then verification_token else $2 end,
         verification_expires_at = case when verification_expires_at > now() then verification_expires_at else now() + interval '24 hours' end
       where id=$1 and verified_at is null`,
      [claim.id, randomBytes(24).toString('base64url')]
    )
  }
  return archive
}

export function normalizeDurableObjectBindings(raw: unknown): DurableObjectBindingInput[] {
  if (!Array.isArray(raw)) invalid('deployment.durableObjectBindings must be an array')
  if (raw.length > 64) invalid('durableObjectBindings accepts at most 64 entries')
  const out: DurableObjectBindingInput[] = []
  const names = new Set<string>()
  for (const [index, entry] of raw.entries()) {
    const label = `deployment.durableObjectBindings[${index}]`
    if (!isPlainObject(entry)) invalid(`${label} must be an object`)
    exactKeys(entry, ['name', 'className', 'scriptName'], label)
    const name = workerBindingNameSchema.safeParse(entry.name)
    if (!name.success) invalid(`${label}.name must be a valid binding-name string`)
    const className = workerDoClassNameSchema.safeParse(entry.className)
    if (!className.success) invalid(`${label}.className must be a valid class-name string`)
    let scriptName: string | null = null
    if (entry.scriptName !== undefined && entry.scriptName !== null) {
      if (typeof entry.scriptName !== 'string' || !PLANE_WORKER_NAME.test(entry.scriptName)) {
        invalid(`${label}.scriptName must be null or a valid worker name`)
      }
      scriptName = entry.scriptName
    }
    if (names.has(name.data)) {
      invalid(`durable object binding '${name.data}' is declared more than once`)
    }
    names.add(name.data)
    out.push({ name: name.data, className: className.data, scriptName })
  }
  return out
}

export function normalizeDurableObjectMigrations(raw: unknown): DurableObjectClassDeclaration[] {
  if (!Array.isArray(raw)) invalid('deployment.durableObjectMigrations must be an array')
  if (raw.length > 64) invalid('durableObjectMigrations accepts at most 64 entries')
  const declared = new Map<string, boolean>()
  for (const [index, entry] of raw.entries()) {
    const label = `deployment.durableObjectMigrations[${index}]`
    if (!isPlainObject(entry)) invalid(`${label} must be an object`)
    exactKeys(
      entry,
      ['tag', 'newClasses', 'newSqliteClasses', 'renamedClasses', 'deletedClasses'],
      label
    )
    if (entry.tag !== undefined && entry.tag !== null && typeof entry.tag !== 'string') {
      invalid(`${label}.tag must be a string`)
    }
    for (const key of ['renamedClasses', 'deletedClasses'] as const) {
      const rows = entry[key]
      if (rows === undefined || rows === null) continue
      if (!Array.isArray(rows)) invalid(`${label}.${key} must be an array`)
      if (rows.length > 0) {
        invalid(
          `durable-object migrations support additive declarations only; ${label}.${key} is refused`
        )
      }
    }
    for (const [key, enableSql] of [
      ['newClasses', false],
      ['newSqliteClasses', true],
    ] as const) {
      const rows = entry[key]
      if (rows === undefined || rows === null) continue
      if (!Array.isArray(rows)) invalid(`${label}.${key} must be an array`)
      for (const [classIndex, rawClassName] of rows.entries()) {
        const className = workerBindingNameSchema.safeParse(rawClassName)
        if (!className.success) {
          invalid(`${label}.${key}[${classIndex}] must be a class-name string`)
        }
        if (declared.has(className.data)) {
          invalid(`durable object class '${className.data}' is declared more than once`)
        }
        declared.set(className.data, enableSql)
      }
    }
  }
  if (declared.size > 64) {
    invalid('durable-object migrations accept at most 64 classes per worker')
  }
  return [...declared.entries()]
    .map(([className, enableSql]) => ({ className, enableSql }))
    .sort((left, right) => (left.className < right.className ? -1 : 1))
}

export interface DurableObjectBindingOut {
  name: string
  record: Record<string, unknown>
}

export async function translateDurableObjectBindings(
  client: PoolClient,
  scope: DeploymentResourceScope,
  bindings: DurableObjectBindingInput[],
  declarations: DurableObjectClassDeclaration[],
  preview: boolean
): Promise<DurableObjectBindingOut[]> {
  if (bindings.length === 0 && declarations.length === 0) return []
  const ownRows = (
    await client.query('select class_name, enable_sql from plane_do_classes where worker_id=$1', [
      scope.workerId,
    ])
  ).rows as { class_name: string; enable_sql: boolean }[]
  const ownClasses = new Map<string, boolean>(
    ownRows.map((row) => [String(row.class_name), row.enable_sql === true])
  )
  for (const declaration of declarations) {
    const existing = ownClasses.get(declaration.className)
    if (existing !== undefined && existing !== declaration.enableSql) {
      conflict(`Durable Object class storage mode is immutable: ${declaration.className}`)
    }
    ownClasses.set(declaration.className, declaration.enableSql)
  }
  if (ownClasses.size > 64) {
    invalid('control-plane deploy would exceed 64 durable-object classes per worker')
  }

  const out: DurableObjectBindingOut[] = []
  const externalChecked = new Map<string, Set<string>>()
  for (const input of bindings) {
    const target =
      input.scriptName !== null && input.scriptName !== scope.workerName
        ? input.scriptName
        : scope.workerName
    if (preview && target !== scope.workerName) {
      throw new OfControlError(
        409,
        `preview deployments cannot bind Durable Object classes from worker '${target}'`,
        'OF_PREVIEW_BINDING_DENIED'
      )
    }
    if (target === scope.workerName) {
      if (!ownClasses.has(input.className)) {
        invalid(
          `durable object binding '${input.name}' class '${input.className}' is not declared by migrations or the existing plane worker`
        )
      }
    } else {
      let classes = externalChecked.get(target)
      if (!classes) {
        const targetWorkerId = `${scope.teamId}:${target}`
        const targetWorker = await client.query(
          `select 1 from plane_workers
            where id=$1 and team_id=$2 and cluster_id=$3
              and runtime='OF' and status='ACTIVE' and active_version_id is not null`,
          [targetWorkerId, scope.teamId, scope.cellId]
        )
        if ((targetWorker.rowCount ?? 0) === 0) {
          notFound(
            `durable object scriptName worker '${target}' must be an ACTIVE control-plane worker with an active version in this team/cell`
          )
        }
        const classRows = (
          await client.query('select class_name from plane_do_classes where worker_id=$1', [
            targetWorkerId,
          ])
        ).rows as { class_name: string }[]
        classes = new Set(classRows.map((row) => String(row.class_name)))
        externalChecked.set(target, classes)
      }
      if (!classes.has(input.className)) {
        notFound(
          `durable object binding '${input.name}' class '${input.className}' is not declared by scriptName worker '${target}'`
        )
      }
    }
    out.push({
      name: input.name,
      record: {
        name: input.name,
        type: 'DO',
        resourceId: `${scope.teamId}:${target}:${input.className}`,
        permissionRead: true,
        permissionWrite: true,
      },
    })
  }
  return out
}

export function normalizeFlagshipApps(raw: unknown): FlagshipAppInput[] {
  if (!Array.isArray(raw)) invalid('deployment.flagshipApps must be an array')
  if (raw.length > 64) invalid('flagshipApps accepts at most 64 entries')
  const out: FlagshipAppInput[] = []
  for (const [index, entry] of raw.entries()) {
    const label = `deployment.flagshipApps[${index}]`
    if (!isPlainObject(entry)) invalid(`${label} must be an object`)
    exactKeys(entry, ['appId', 'config'], label)
    if (typeof entry.appId !== 'string' || !FLAGSHIP_APP_ID.test(entry.appId)) {
      invalid(`${label}.appId must match [A-Za-z0-9_.:-]{1,128}`)
    }
    if (typeof entry.config !== 'string') invalid(`${label}.config must be a JSON string`)
    let parsed: unknown
    try {
      parsed = JSON.parse(entry.config)
    } catch {
      // ignore: the parser message quotes tenant input; the 400 below names the field instead.
      invalid(`${label}.config is not JSON`)
    }
    if (!isPlainObject(parsed)) invalid(`${label}.config must be a JSON object`)
    if (parsed.appId !== entry.appId) invalid(`${label}.config appId mismatch`)
    let config: string
    try {
      config = validateFlagshipConfig(entry.appId, parsed)
    } catch (error) {
      if (error instanceof FlagshipConfigError) {
        throw new OfControlError(400, `Invalid Flagship config: ${error.message}`)
      }
      throw error
    }
    if (index > 0 && out[index - 1]!.appId >= entry.appId) {
      invalid('deployment.flagshipApps is not canonically ordered')
    }
    out.push({ appId: entry.appId, config })
  }
  return out
}

export async function applyFlagshipApps(
  client: PoolClient,
  deps: Pick<AdminDeps, 'advisoryLockTimeoutMs'>,
  scope: DeploymentResourceScope,
  raw: unknown
): Promise<FlagshipAppInput[]> {
  if (Array.isArray(raw) && raw.length === 0) return []
  const capabilities = await loadCellCapabilities(client, scope.cellId)
  if (capabilities?.flagship !== true) {
    throw cellCapabilityMissingError(
      scope.cellId,
      ['flagship'],
      capabilities,
      'Cell does not support flagship bindings'
    )
  }
  const apps = normalizeFlagshipApps(raw)
  if (apps.length === 0) return []
  await acquireAdvisoryXactLocks(
    client,
    [flagshipLockKey(scope.teamId)],
    deps.advisoryLockTimeoutMs
  )
  const existing = (
    await client.query('select app_id, config from plane_flagship_apps where team_id=$1', [
      scope.teamId,
    ])
  ).rows as { app_id: string; config: string }[]
  const final = new Map<string, string>()
  for (const row of existing) final.set(String(row.app_id), String(row.config))
  for (const app of apps) final.set(app.appId, app.config)
  if (final.size > 64) {
    throw new OfControlError(409, 'Too many Flagship apps for this team')
  }
  let totalBytes = 0
  for (const config of final.values()) totalBytes += Buffer.byteLength(config, 'utf8')
  if (totalBytes > 32 * 1024) {
    throw new OfControlError(409, 'Flagship apps exceed the team byte budget')
  }
  for (const app of apps) {
    await client.query(
      `insert into plane_flagship_apps (team_id, app_id, config, updated_at)
       values ($1,$2,$3,now())
       on conflict (team_id, app_id) do update
         set config=excluded.config, updated_at=now()`,
      [scope.teamId, app.appId, app.config]
    )
  }
  return apps
}

export function normalizeWorkflowArchive(raw: unknown): WorkflowDeclarationInput[] {
  if (!Array.isArray(raw)) invalid('deployment.workflows must be an array')
  if (raw.length > MAX_WORKFLOWS_PER_WORKER) {
    invalid(`deployment.workflows accepts at most ${MAX_WORKFLOWS_PER_WORKER} entries`)
  }
  return normalizeArtifactWorkflowDeclarations(raw)
}

export async function applyWorkflowArchive(
  client: PoolClient,
  scope: DeploymentResourceScope,
  raw: unknown
): Promise<WorkflowDeclarationInput[]> {
  const declarations = normalizeWorkflowArchive(raw)
  if (declarations.length === 0) return []
  const capabilities = await loadCellCapabilities(client, scope.cellId)
  for (const declaration of declarations) {
    const prepared = prepareWorkflowDeclaration(declaration)
    assertWorkflowCapabilities(scope.cellId, capabilities, prepared, scope.workerName)
    await writeWorkflowDeclaration(client, {
      cell: scope.cellId,
      team: scope.teamId,
      workerName: scope.workerName,
      workerId: scope.workerId,
      prepared,
    })
  }
  return declarations
}
