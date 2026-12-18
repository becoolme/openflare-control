/**
 * Standalone (long-running, Dokploy-style) containers: wire types, client-side
 * validation mirroring the plane's rules, and the create payload builder.
 * Pure — no Nuxt auto-imports — so the wizard, Settings tab and unit tests
 * share one implementation.
 */
import type { ContainerInstanceType } from './containers'
import type {
  ContainerBuildSummary,
  ContainerDeployment,
  ContainerStackMembership,
} from '../types/generated/plane-openapi.v1'

export type ContainerKind = 'worker' | 'standalone'
export type RestartPolicy = 'always' | 'onFailure'

export type PortProtocol = 'http' | 'tcp'

export interface ContainerPort {
  name: string
  containerPort: number
  /** Older planes omit it (http). */
  protocol?: PortProtocol
}

export interface ContainerHealthCheck {
  kind: 'http' | 'tcp'
  portName: string
  path?: string
  intervalSecs?: number
  timeoutSecs?: number
  retries?: number
  startPeriodSecs?: number
}

export interface ContainerVolumeSpec {
  name: string
  mountPath: string
  sizeGb: number
  readOnly?: boolean
}

export interface ContainerDomain {
  hostname: string
  portName: string
}

/** Row of the cell-wide containers list for a worker-declared class. Items
 *  served by planes predating standalone containers carry no `kind`. */
export interface WorkerContainerRow {
  kind?: 'worker'
  className: string
  workerId: string
  workerName: string
  teamId: string
  versionId: string
  schedulingPolicy: 'default' | 'durable_object'
  image: string | null
  namedImages: { name: string; image: string }[]
  instance: ContainerInstanceType | null
  maxInstances: number | null
  instances: number | null
  status?: string | null
  hostnames?: string[]
  projectName?: string | null
  environmentName?: string | null
  updatedAt?: string | null
}

export interface AppGitSourceSummary {
  repository: string
  branch: string
  status: 'ACTIVE' | 'DISABLED'
}

type AppStack = Pick<ContainerStackMembership, 'id' | 'source' | 'serviceKey' | 'primary'>

export interface StandaloneContainerRow {
  stack?: AppStack | null
  kind: 'standalone'
  name: string
  teamId: string
  image: string
  status: string
  /** Plain names; `normalizeStandaloneRow` flattens the plane's objects. */
  hostnames: string[]
  workerName?: string | null
  projectName?: string | null
  environmentName?: string | null
  updatedAt?: string | null
  /** Connected repository intent; null when the app runs a manual image. */
  git?: AppGitSourceSummary | null
}

export function primaryFirst(a: StandaloneContainerRow, b: StandaloneContainerRow) {
  return Number(!!b.stack?.primary) - Number(!!a.stack?.primary) || a.name.localeCompare(b.name)
}

export function groupApps(rows: StandaloneContainerRow[]) {
  const groups = new Map<string, StandaloneContainerRow[]>()
  for (const row of rows) {
    const key = JSON.stringify([row.teamId, row.stack?.id || null, row.stack?.id ? null : row.name])
    const members = groups.get(key)
    if (members) members.push(row)
    else groups.set(key, [row])
  }
  return Array.from(groups, ([key, members]) => {
    members.sort(primaryFirst)
    const first = members[0]!
    const title = first.stack?.id ? (first.stack.primary ? first.name : first.stack.source) : null
    const status = members.every((row) => row.status === first.status) ? first.status : null
    return { key, title, members, status }
  })
}

export type ContainerListRow = WorkerContainerRow | StandaloneContainerRow

export function isStandaloneRow(row: ContainerListRow): row is StandaloneContainerRow {
  return row.kind === 'standalone'
}

/** Detail of one standalone container as `GET …/containers/:name` serves it. */
export interface StandaloneContainer {
  stack?: AppStack | null
  containerId: string
  name: string
  teamId: string
  projectName?: string | null
  environmentName?: string | null
  image: string
  imageCredentialRef?: string | null
  command?: string[] | null
  args?: string[] | null
  ports: ContainerPort[]
  instance: ContainerInstanceType
  replicas: number
  readyReplicas?: number | null
  healthCheck?: ContainerHealthCheck | null
  restartPolicy: RestartPolicy
  /** Stop grace in seconds override; null/absent = the cell default applies. */
  stopTimeoutSecs?: number | null
  readonlyRootfs?: boolean
  status: string
  hostnames?: string[]
  /** Hostname records (status, TXT verification) when the plane serves them. */
  domains?: StandaloneDomain[]
  /** Digest-pinned reference the active deployment runs. */
  imageDigest?: string | null
  env?: { name: string; value: string }[]
  volumes?: ContainerVolumeSpec[]
  runtime?: StandaloneRuntime | null
  secrets?: string[]
  activeDeploymentId?: string | null
  rollbackRetention?: number
  createdAt?: string | null
  updatedAt?: string | null
  /** Public TCP exposures (containers-public-tcp-design); absent on older planes. */
  publicPorts?: ContainerPublicPort[]
  /** Set when created from a template; `connection` masks the password. */
  template?: {
    id: string
    major: string
    unverifiedConnectionPort?: string | null
    passwordEnv?: string | null
    connection: TemplateConnection | null
  } | null
}

export interface ContainerPublicPort {
  portName: string
  hostPort: number
  /** Cell public address; null while the cell does not serve public TCP. */
  address: string | null
  showUnverifiedConnection?: boolean
  allowCidrs: string[]
  openToInternet: boolean
  /** SUSPENDED: kept but not served (cell disabled public TCP or moved the pool). */
  status: 'ACTIVE' | 'SUSPENDED'
  listener?: { state: string; error: string | null } | null
  createdAt?: string | null
  updatedAt?: string | null
}

export interface TemplateConnection {
  internal: string
  public: string | null
  cli: string
}

export interface StandaloneTlsAudit {
  version?: number
  status?: 'ok' | 'failed' | 'unknown'
  error?: string | null
  checkedAt?: string
  hostnames?: {
    hostname: string
    status: string
    error: string | null
    errorKind: string | null
    certExpiresAt: string | null
    actionRequired: boolean
  }[]
}

export interface PreDeployBackup {
  backupId: string
  volumeId: string
  status: string
  bytes: number | null
  sha256: string | null
}

export interface StandaloneDeployment {
  deploymentId: string
  /** CREATE, CONFIG, RESTART, ROLLBACK, … */
  cause?: string | null
  createdBy?: string | null
  active?: boolean
  createdAt: string
  status?: ContainerDeployment['status']
  source?: ContainerDeployment['source']
  sourceRef?: string | null
  buildId?: string | null
  error?: ContainerDeployment['error']
  build?: ContainerBuildSummary | null
  sourceCommit?: string | null
  freezeState?: 'frozen' | 'legacy'
  imageDigest?: string | null
  envKeys?: string[]
  spec?: { image?: string; imageDigest?: string | null } | null
  /** Post-deploy TLS evidence; null when no verified custom domain existed. */
  tlsAudit?: StandaloneTlsAudit | null
  /** Volume backups a deploy waited for before it started. */
  preDeployBackups?: PreDeployBackup[]
  /** Exact source-checkout provenance when the image came from a git build. */
  git?: AppGitDeploymentInfo | null
  /** Older mocked shape. */
  image?: string
  reason?: string | null
}

export interface AppGitDeploymentInfo {
  provider: string
  repository: string
  branch: string
  commitSha: string
  commitMessage: string | null
  authorLogin: string | null
  actorLogin: string | null
  sourceJobId: string
  rootDirectory: string
  dockerfilePath: string | null
}

export interface ContainerRollbackEnvDiff {
  frozenWins: string[]
  removedSince: string[]
  addedSince: string[]
}

export interface ContainerRollbackPlan {
  activeDeploymentId: string | null
  targetDeploymentId: string
  rollbackable: boolean
  mode: 'in-place' | 'redeploy-pinned' | 're-pull-digest' | 'rebuild-from-commit' | null
  reason: string | null
  explanation: string
}

export interface StandaloneDomain {
  hostname: string
  portName: string
  /** PENDING until the TXT challenge passes; VERIFIED for managed names. */
  status?: string
  kind?: string
  preemption?: boolean
  verification?: { name: string; value: string; expiresAt?: string | null } | null
  /** TLS verification lifecycle, absent while the plane has never probed. */
  tlsStatus?: 'ACTIVE' | 'PENDING' | 'FAILED' | null
  tlsError?: string | null
  tlsErrorKind?: string | null
  tlsCheckedAt?: string | null
  certExpiresAt?: string | null
  tlsActionRequired?: boolean
  tlsNextRetryAt?: string | null
  tlsStale?: boolean
}

export interface StandaloneInstance {
  id: string
  state: string
  restarts?: number
  startedAt?: string | null
  lastExit?: { code?: number | null; reason?: string | null; at?: string | null } | null
}

export interface StandaloneRuntime {
  deploymentId?: string | null
  desiredReplicas?: number
  readyReplicas?: number
  error?: string | null
  observedAt?: string | null
  instances?: StandaloneInstance[]
}

type RawHostname = string | StandaloneDomain

export function hostnameText(h: RawHostname): string {
  return typeof h === 'string' ? h : h.hostname
}

/** Image the deployment ran: its digest when known. */
export function deploymentImage(d: StandaloneDeployment): string | null {
  return d.spec?.imageDigest ?? d.spec?.image ?? d.image ?? null
}

function isInstanceSize(v: unknown): v is ContainerInstanceType {
  return !!v && typeof v === 'object' && 'vcpuMicros' in v && 'memoryMib' in v && 'diskMb' in v
}

/**
 * The plane serves `{…identity, spec:{image,ports,instance,instanceSize,…},
 * hostnames:[{hostname,…}], runtime}`; the console works on one flat shape.
 * Already-flat input passes through unchanged.
 */
export function normalizeStandaloneContainer(raw: Record<string, unknown>): StandaloneContainer {
  const spec = (raw.spec && typeof raw.spec === 'object' ? raw.spec : {}) as Record<string, unknown>
  const pick = <T>(key: string): T | undefined => (raw[key] ?? spec[key]) as T | undefined
  const rawHosts = (raw.hostnames ?? []) as RawHostname[]
  const runtime = (raw.runtime ?? null) as StandaloneRuntime | null
  const instance = [raw.instance, spec.instanceSize, spec.instance].find(isInstanceSize)
  return {
    ...(raw as unknown as StandaloneContainer),
    image: pick<string>('image') ?? '',
    imageDigest: pick<string>('imageDigest') ?? null,
    imageCredentialRef: pick<string>('imageCredentialRef') ?? null,
    command: pick<string[]>('command') ?? null,
    args: pick<string[]>('args') ?? null,
    env: pick('env') ?? [],
    ports: pick<ContainerPort[]>('ports') ?? [],
    instance: instance ?? { vcpuMicros: 0, memoryMib: 0, diskMb: 0 },
    replicas: pick<number>('replicas') ?? 1,
    readyReplicas: (raw.readyReplicas as number | undefined) ?? runtime?.readyReplicas ?? null,
    healthCheck: pick<ContainerHealthCheck>('healthCheck') ?? null,
    volumes: pick('volumes') ?? [],
    restartPolicy: pick<RestartPolicy>('restartPolicy') ?? 'always',
    stopTimeoutSecs: pick<number>('stopTimeoutSecs') ?? null,
    readonlyRootfs: pick<boolean>('readonlyRootfs'),
    hostnames: rawHosts.map(hostnameText),
    domains: rawHosts.map((h) => (typeof h === 'string' ? { hostname: h, portName: '' } : h)),
    publicPorts: (raw.publicPorts as ContainerPublicPort[] | undefined) ?? [],
    runtime,
  }
}

export function normalizeStandaloneRow<T extends { kind?: string; hostnames?: unknown }>(
  row: T
): T {
  if (row.kind !== 'standalone') return row
  return { ...row, hostnames: ((row.hostnames ?? []) as RawHostname[]).map(hostnameText) }
}

export interface StandaloneVolume {
  volumeId?: string
  name: string
  mountPath: string
  sizeGb: number
  readOnly?: boolean
  usedBytes?: number | null
  createdAt?: string | null
}

/** Instance sizes offered by the wizard. Sent as the explicit
 *  `{vcpuMicros,memoryMib,diskMb}` object so the plane needs no preset table. */
export const INSTANCE_PRESETS: readonly {
  id: string
  label: string
  instance: ContainerInstanceType
}[] = [
  { id: 'xs', label: 'XS', instance: { vcpuMicros: 250_000, memoryMib: 256, diskMb: 2000 } },
  { id: 's', label: 'S', instance: { vcpuMicros: 500_000, memoryMib: 512, diskMb: 4000 } },
  { id: 'm', label: 'M', instance: { vcpuMicros: 1_000_000, memoryMib: 1024, diskMb: 4000 } },
  { id: 'l', label: 'L', instance: { vcpuMicros: 2_000_000, memoryMib: 4096, diskMb: 8000 } },
  { id: 'xl', label: 'XL', instance: { vcpuMicros: 4_000_000, memoryMib: 8192, diskMb: 16000 } },
]

export function presetFor(instance: ContainerInstanceType | null | undefined): string | null {
  if (!instance) return null
  return (
    INSTANCE_PRESETS.find(
      (p) =>
        p.instance.vcpuMicros === instance.vcpuMicros &&
        p.instance.memoryMib === instance.memoryMib &&
        p.instance.diskMb === instance.diskMb
    )?.id ?? null
  )
}

export const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
export const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const FORBIDDEN_MOUNT_ROOTS = ['/proc', '/sys', '/dev', '/run']

/** Machine-readable validation failure with the historical English message as
 *  a fallback. Console pages can translate `code` and `params`; existing
 *  callers that are not localized yet keep using `message`. */
export interface ContainerValidationError {
  code: string
  message: string
  params?: Record<string, string | number>
  cause?: ContainerValidationError
}

function validationError(
  code: string,
  message: string,
  params?: Record<string, string | number>,
  cause?: ContainerValidationError
): ContainerValidationError {
  return { code, message, ...(params ? { params } : {}), ...(cause ? { cause } : {}) }
}

/** Returns a validation error, or null when `path` is an acceptable mount point.
 *  Mirrors the plane's `validContainerMountPath`: 2–256 characters of ASCII
 *  letters, digits and `._-/`, normalized, and not under a pseudo-filesystem. */
export function mountPathErrorDetail(path: string): ContainerValidationError | null {
  if (!path.startsWith('/'))
    return validationError('mountPathAbsolute', 'Mount path must be absolute.')
  if (path === '/')
    return validationError('mountPathRoot', 'Mount path cannot be the root directory.')
  if (path.length > 256)
    return validationError('mountPathTooLong', 'Mount path must be at most 256 characters.')
  if (!/^[A-Za-z0-9._\-/]+$/.test(path))
    return validationError(
      'mountPathCharacters',
      'Mount path may only contain ASCII letters, digits, ".", "_", "-" and "/".'
    )
  const segments = path.slice(1).split('/')
  if (path.endsWith('/') || segments.some((s) => s === '' || s === '.' || s === '..'))
    return validationError(
      'mountPathNormalized',
      'Mount path must be normalized (no trailing slash, "." or "..").'
    )
  for (const root of FORBIDDEN_MOUNT_ROOTS)
    if (path === root || path.startsWith(`${root}/`))
      return validationError('mountPathForbiddenRoot', `Mount path cannot be under ${root}.`, {
        root,
      })
  return null
}

/** Returns an error message, or null when `path` is an acceptable mount point. */
export function mountPathError(path: string): string | null {
  return mountPathErrorDetail(path)?.message ?? null
}

/** Volume size rule shared by the create form and its validators: the plane
 *  accepts whole gigabytes from 1 to 100. */
export function volumeSizeErrorDetail(
  sizeGb: number | null | undefined
): ContainerValidationError | null {
  return !Number.isInteger(sizeGb) || sizeGb! < 1 || sizeGb! > 100
    ? validationError('volumeSize', 'Enter a whole number from 1 to 100 GB.')
    : null
}

/** Returns an error message, or null when `sizeGb` is an acceptable volume size. */
export function volumeSizeError(sizeGb: number | null | undefined): string | null {
  return volumeSizeErrorDetail(sizeGb)?.message ?? null
}

export interface ContainerEnvEntry {
  name: string
  value: string
  secret: boolean
  asFile: boolean
}

/** Everything the create wizard and the Settings spec editor edit. */
export interface ContainerSpecDraft {
  image: string
  imageCredentialRef: string
  command: string
  args: string
  ports: { name: string; containerPort: number | null; protocol?: PortProtocol }[]
  instancePreset: string
  replicas: number
  healthCheck: {
    enabled: boolean
    kind: 'http' | 'tcp'
    portName: string
    path: string
    intervalSecs: number
    timeoutSecs: number
    retries: number
    startPeriodSecs: number
  }
  restartPolicy: RestartPolicy
  /** Stop grace override in seconds; null = the cell default applies. */
  stopTimeoutSecs: number | null
  readonlyRootfs: boolean
}

export interface CreateDraft extends ContainerSpecDraft {
  name: string
  project: string
  environment: string
  domainMode: 'auto' | 'custom' | 'none'
  domains: { hostname: string; portName: string }[]
  env: ContainerEnvEntry[]
  volumes: { name: string; mountPath: string; sizeGb: number; readOnly: boolean }[]
}

export function emptySpecDraft(): ContainerSpecDraft {
  return {
    image: '',
    imageCredentialRef: '',
    command: '',
    args: '',
    ports: [{ name: 'http', containerPort: 8080 }],
    instancePreset: 'm',
    replicas: 1,
    healthCheck: {
      enabled: false,
      kind: 'http',
      portName: 'http',
      path: '/',
      intervalSecs: 10,
      timeoutSecs: 5,
      retries: 3,
      startPeriodSecs: 10,
    },
    restartPolicy: 'always',
    stopTimeoutSecs: null,
    readonlyRootfs: true,
  }
}

export function emptyCreateDraft(): CreateDraft {
  return {
    ...emptySpecDraft(),
    name: '',
    project: '',
    environment: '',
    domainMode: 'auto',
    domains: [],
    env: [],
    volumes: [],
  }
}

/** Spec draft for an existing container, for the Settings editor. */
export function specDraftFrom(c: StandaloneContainer): ContainerSpecDraft {
  const base = emptySpecDraft()
  return {
    image: c.image,
    imageCredentialRef: c.imageCredentialRef ?? '',
    command: (c.command ?? []).join(' '),
    args: (c.args ?? []).join(' '),
    ports: c.ports.map((p) => ({
      name: p.name,
      containerPort: p.containerPort,
      protocol: p.protocol ?? 'http',
    })),
    instancePreset: presetFor(c.instance) ?? 'custom',
    replicas: c.replicas,
    healthCheck: c.healthCheck
      ? {
          ...base.healthCheck,
          ...c.healthCheck,
          enabled: true,
          path: c.healthCheck.path ?? '/',
        }
      : base.healthCheck,
    restartPolicy: c.restartPolicy,
    stopTimeoutSecs: c.stopTimeoutSecs ?? null,
    readonlyRootfs: c.readonlyRootfs === true,
  }
}

/** Whitespace-split argv. Quoting is deliberately unsupported: what the user
 *  sees split is exactly what is sent. */
export function splitArgv(text: string): string[] {
  return text.trim() ? text.trim().split(/\s+/) : []
}

export function specErrorDetails(
  d: ContainerSpecDraft,
  volumeCount: number
): ContainerValidationError[] {
  const errors: ContainerValidationError[] = []
  if (!d.image.trim()) errors.push(validationError('imageRequired', 'Image is required.'))
  else if (/\s/.test(d.image.trim()))
    errors.push(validationError('imageNoSpaces', 'Image reference cannot contain spaces.'))
  if (d.ports.length < 1) errors.push(validationError('portsRequired', 'Expose at least one port.'))
  if (d.ports.length > 16) errors.push(validationError('portsMax', 'At most 16 ports.'))
  const names = new Set<string>()
  for (const p of d.ports) {
    if (!DNS_LABEL.test(p.name))
      errors.push(
        validationError('portNameDns', `Port name "${p.name}" must be a lowercase DNS label.`, {
          name: p.name,
        })
      )
    if (names.has(p.name))
      errors.push(
        validationError('portNameDuplicate', `Port name "${p.name}" is used twice.`, {
          name: p.name,
        })
      )
    names.add(p.name)
    if (!Number.isInteger(p.containerPort) || p.containerPort! < 1 || p.containerPort! > 65535)
      errors.push(
        validationError(
          'portNumberRange',
          `Port "${p.name}" needs a container port between 1 and 65535.`,
          { name: p.name }
        )
      )
  }
  const tcp = d.ports.filter((p) => p.protocol === 'tcp')
  if (hcOnTcpHttp(d))
    errors.push(
      validationError('httpHealthCheckTcpPort', 'An HTTP health check cannot target a TCP port.')
    )
  if (tcp.length > 4) errors.push(validationError('tcpPortsMax', 'At most 4 TCP ports.'))
  if (!Number.isInteger(d.replicas) || d.replicas < 1 || d.replicas > 8)
    errors.push(validationError('replicasRange', 'Replicas must be between 1 and 8.'))
  if (
    d.stopTimeoutSecs !== null &&
    (!Number.isInteger(d.stopTimeoutSecs) || d.stopTimeoutSecs < 1 || d.stopTimeoutSecs > 3600)
  )
    errors.push(
      validationError(
        'stopTimeoutRange',
        'Stop timeout must be between 1 and 3600 seconds, or blank for the cell default.'
      )
    )
  if (volumeCount > 0 && d.replicas !== 1)
    errors.push(
      validationError('volumeOneReplica', 'A container with volumes runs exactly one replica.')
    )
  if (d.instancePreset !== 'custom' && !INSTANCE_PRESETS.some((p) => p.id === d.instancePreset))
    errors.push(validationError('instancePresetRequired', 'Choose an instance size.'))
  const hc = d.healthCheck
  if (hc.enabled) {
    if (!names.has(hc.portName))
      errors.push(
        validationError(
          'healthCheckPortExposed',
          'Health check must target one of the exposed ports.'
        )
      )
    if (hc.kind === 'http' && !hc.path.startsWith('/'))
      errors.push(validationError('healthCheckPathSlash', 'Health check path must start with "/".'))
    if (!Number.isInteger(hc.intervalSecs) || hc.intervalSecs < 1)
      errors.push(
        validationError(
          'healthCheckIntervalPositive',
          'Health check interval must be a positive integer.'
        )
      )
    if (!Number.isInteger(hc.timeoutSecs) || hc.timeoutSecs < 1)
      errors.push(
        validationError(
          'healthCheckTimeoutPositive',
          'Health check timeout must be a positive integer.'
        )
      )
    if (!Number.isInteger(hc.retries) || hc.retries < 1)
      errors.push(
        validationError(
          'healthCheckRetriesPositive',
          'Health check retries must be a positive integer.'
        )
      )
    if (!Number.isInteger(hc.startPeriodSecs) || hc.startPeriodSecs < 0)
      errors.push(
        validationError(
          'healthCheckStartPeriodNegative',
          'Health check start period cannot be negative.'
        )
      )
  }
  return errors
}

export function specErrors(d: ContainerSpecDraft, volumeCount: number): string[] {
  return specErrorDetails(d, volumeCount).map((error) => error.message)
}

/** Per-control version of `specErrors`; array entries align with `d.ports`. */
export interface SpecFieldErrors {
  image: string
  ports: string
  portNames: string[]
  portNumbers: string[]
  replicas: string
  stopTimeout: string
  healthCheckPort: string
  healthCheckPath: string
  healthCheckInterval: string
  healthCheckTimeout: string
  healthCheckRetries: string
  healthCheckStartPeriod: string
}

export function specFieldErrors(d: ContainerSpecDraft, volumeCount: number): SpecFieldErrors {
  const names = new Set<string>()
  const portNames: string[] = []
  const portNumbers: string[] = []
  for (const p of d.ports) {
    const nameErrors: string[] = []
    if (!DNS_LABEL.test(p.name)) nameErrors.push('Port name must be a lowercase DNS label.')
    if (names.has(p.name)) nameErrors.push('This port name is used twice.')
    names.add(p.name)
    portNames.push(nameErrors.join(' '))
    portNumbers.push(
      !Number.isInteger(p.containerPort) || p.containerPort! < 1 || p.containerPort! > 65535
        ? 'Enter a container port between 1 and 65535.'
        : ''
    )
  }
  const ports: string[] = []
  if (d.ports.length < 1) ports.push('Expose at least one port.')
  if (d.ports.length > 16) ports.push('Use at most 16 ports.')
  if (d.ports.filter((p) => p.protocol === 'tcp').length > 4) ports.push('Use at most 4 TCP ports.')
  const hc = d.healthCheck
  const integerError = (value: number, label: string) =>
    !Number.isInteger(value) || value < 1 ? `Health check ${label} must be a positive integer.` : ''
  return {
    image: !d.image.trim()
      ? 'Image is required.'
      : /\s/.test(d.image.trim())
        ? 'Image reference cannot contain spaces.'
        : '',
    ports: ports.join(' '),
    portNames,
    portNumbers,
    replicas:
      !Number.isInteger(d.replicas) || d.replicas < 1 || d.replicas > 8
        ? 'Replicas must be between 1 and 8.'
        : volumeCount > 0 && d.replicas !== 1
          ? 'A container with volumes runs exactly one replica.'
          : '',
    stopTimeout:
      d.stopTimeoutSecs !== null &&
      (!Number.isInteger(d.stopTimeoutSecs) || d.stopTimeoutSecs < 1 || d.stopTimeoutSecs > 3600)
        ? 'Enter 1–3600 seconds, or blank for the cell default.'
        : '',
    healthCheckPort:
      hc.enabled && !names.has(hc.portName)
        ? 'Choose one of the exposed ports.'
        : hcOnTcpHttp(d)
          ? 'An HTTP health check cannot target a TCP port.'
          : '',
    healthCheckPath:
      hc.enabled && hc.kind === 'http' && !hc.path.startsWith('/')
        ? 'Health check path must start with "/".'
        : '',
    healthCheckInterval: hc.enabled ? integerError(hc.intervalSecs, 'interval') : '',
    healthCheckTimeout: hc.enabled ? integerError(hc.timeoutSecs, 'timeout') : '',
    healthCheckRetries: hc.enabled ? integerError(hc.retries, 'retries') : '',
    healthCheckStartPeriod:
      hc.enabled && (!Number.isInteger(hc.startPeriodSecs) || hc.startPeriodSecs < 0)
        ? 'Health check start period cannot be negative.'
        : '',
  }
}

function hcOnTcpHttp(d: ContainerSpecDraft): boolean {
  const hc = d.healthCheck
  return (
    hc.enabled &&
    hc.kind === 'http' &&
    d.ports.some((p) => p.name === hc.portName && p.protocol === 'tcp')
  )
}

/** Names that collide with static pages under `/apps` (`/apps/new`,
 *  `/apps/registry-credentials`). The plane accepts them, but the console could
 *  not open such an app, so the create form refuses them. */
export const RESERVED_APP_NAMES: readonly string[] = ['new', 'registry-credentials']
export function isReservedAppName(name: string): boolean {
  return RESERVED_APP_NAMES.includes(name)
}
function reservedAppNameErrorDetail(name: string): ContainerValidationError {
  return validationError(
    'reservedName',
    `"${name}" is reserved by the console; pick another name.`,
    { name }
  )
}

export function createErrorDetails(d: CreateDraft): ContainerValidationError[] {
  const errors: ContainerValidationError[] = []
  if (!DNS_LABEL.test(d.name))
    errors.push(
      validationError(
        'dnsLabel',
        'Name must be a lowercase DNS label (a–z, 0–9, "-", at most 63 characters).'
      )
    )
  else if (isReservedAppName(d.name)) errors.push(reservedAppNameErrorDetail(d.name))
  if (d.project && !DNS_LABEL.test(d.project))
    errors.push(validationError('projectDnsLabel', 'Project name must be a lowercase DNS label.'))
  if (d.environment && !DNS_LABEL.test(d.environment))
    errors.push(
      validationError('environmentDnsLabel', 'Environment name must be a lowercase DNS label.')
    )
  errors.push(...specErrorDetails(d, d.volumes.length))
  const portNames = new Set(d.ports.map((p) => p.name))
  if (d.domainMode === 'custom') {
    if (!d.domains.length)
      errors.push(validationError('domainRequired', 'Add a domain or pick another domain option.'))
    const seen = new Set<string>()
    for (const dom of d.domains) {
      const host = dom.hostname.trim().toLowerCase()
      if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host))
        errors.push(
          validationError('invalidHostname', `"${dom.hostname}" is not a valid hostname.`, {
            hostname: dom.hostname,
          })
        )
      if (seen.has(host))
        errors.push(
          validationError('domainDuplicateDetailed', `Domain ${host} is listed twice.`, { host })
        )
      seen.add(host)
      if (!portNames.has(dom.portName))
        errors.push(
          validationError('domainExposedPort', `Domain ${host} must route to an exposed port.`, {
            host,
          })
        )
      else if (d.ports.find((p) => p.name === dom.portName)?.protocol === 'tcp')
        errors.push(
          validationError('domainHttpPort', `Domain ${host} must route to an HTTP port.`, { host })
        )
    }
  }
  const envNames = new Set<string>()
  for (const e of d.env) {
    if (!ENV_KEY.test(e.name))
      errors.push(
        validationError(
          'envVariableName',
          `Variable "${e.name}" must start with a letter or underscore; letters, digits, underscores.`,
          { name: e.name }
        )
      )
    if (envNames.has(e.name))
      errors.push(
        validationError('envVariableDuplicate', `Variable ${e.name} is defined twice.`, {
          name: e.name,
        })
      )
    envNames.add(e.name)
    if (e.secret && !e.value)
      errors.push(
        validationError('secretMissingValue', `Secret ${e.name} has no value.`, { name: e.name })
      )
  }
  const volNames = new Set<string>()
  const mounts = new Set<string>()
  for (const v of d.volumes) {
    if (!DNS_LABEL.test(v.name))
      errors.push(
        validationError('volumeNameDns', `Volume name "${v.name}" must be a lowercase DNS label.`, {
          name: v.name,
        })
      )
    if (volNames.has(v.name))
      errors.push(
        validationError('volumeDuplicateNamed', `Volume ${v.name} is defined twice.`, {
          name: v.name,
        })
      )
    volNames.add(v.name)
    const mountErr = mountPathErrorDetail(v.mountPath)
    if (mountErr)
      errors.push(
        validationError(
          'volumeMountPath',
          `${v.name || 'Volume'}: ${mountErr.message}`,
          {
            name: v.name || 'Volume',
          },
          mountErr
        )
      )
    if (mounts.has(v.mountPath))
      errors.push(
        validationError('volumeMountDuplicate', `Two volumes mount at ${v.mountPath}.`, {
          mountPath: v.mountPath,
        })
      )
    mounts.add(v.mountPath)
    const sizeErr = volumeSizeErrorDetail(v.sizeGb)
    if (sizeErr)
      errors.push(
        validationError(
          'volumeSizeNamed',
          `Volume ${v.name}: ${sizeErr.message}`,
          {
            name: v.name,
          },
          sizeErr
        )
      )
  }
  return errors
}

export function createErrors(d: CreateDraft): string[] {
  return createErrorDetails(d).map((error) => error.message)
}

function instanceFor(
  d: ContainerSpecDraft,
  current?: ContainerInstanceType
): ContainerInstanceType {
  const preset = INSTANCE_PRESETS.find((p) => p.id === d.instancePreset)
  return preset ? { ...preset.instance } : (current ?? INSTANCE_PRESETS[2]!.instance)
}

/** Spec fields shared by create and PATCH bodies. */
export function specPayload(d: ContainerSpecDraft, current?: ContainerInstanceType) {
  const hc = d.healthCheck
  const command = splitArgv(d.command)
  const args = splitArgv(d.args)
  return {
    image: d.image.trim(),
    ...(d.imageCredentialRef.trim() ? { imageCredentialRef: d.imageCredentialRef.trim() } : {}),
    ...(command.length ? { command } : {}),
    ...(args.length ? { args } : {}),
    ports: d.ports.map((p) => ({
      name: p.name,
      containerPort: p.containerPort!,
      protocol: p.protocol ?? 'http',
    })),
    instance: instanceFor(d, current),
    replicas: d.replicas,
    ...(hc.enabled
      ? {
          healthCheck: {
            kind: hc.kind,
            portName: hc.portName,
            ...(hc.kind === 'http' ? { path: hc.path } : {}),
            intervalSecs: hc.intervalSecs,
            timeoutSecs: hc.timeoutSecs,
            retries: hc.retries,
            startPeriodSecs: hc.startPeriodSecs,
          },
        }
      : {}),
    restartPolicy: d.restartPolicy,
    // Always sent: null clears an override on PATCH and means "cell default" on create.
    stopTimeoutSecs: d.stopTimeoutSecs,
    readonlyRootfs: d.readonlyRootfs,
  }
}

/** Body for `POST …/containers`. */
export function createPayload(d: CreateDraft) {
  const env = d.env.filter((e) => !e.secret).map((e) => ({ name: e.name, value: e.value }))
  const secrets = d.env
    .filter((e) => e.secret)
    .map((e) => ({ name: e.name, value: e.value, ...(e.asFile ? { asFile: true } : {}) }))
  return {
    name: d.name,
    ...(d.project ? { project: d.project } : {}),
    ...(d.environment ? { environment: d.environment } : {}),
    ...specPayload(d),
    ...(env.length ? { env } : {}),
    ...(secrets.length ? { secrets } : {}),
    ...(d.domainMode === 'auto' ? { autoDomain: true } : {}),
    ...(d.domainMode === 'custom'
      ? {
          domains: d.domains.map((x) => ({
            hostname: x.hostname.trim().toLowerCase(),
            portName: x.portName,
          })),
        }
      : {}),
    ...(d.volumes.length
      ? {
          volumes: d.volumes.map((v) => ({
            name: v.name,
            mountPath: v.mountPath,
            sizeGb: v.sizeGb,
            ...(v.readOnly ? { readOnly: true } : {}),
          })),
        }
      : {}),
  }
}

/** A container (or worker) with no public route is reachable only from its
 *  environment's network. */
export function isInternal(hostnames: readonly string[] | null | undefined): boolean {
  return !hostnames || hostnames.length === 0
}

/**
 * The public hostname an app header should show: a routed custom domain when
 * one is attached, else the platform-managed domain, else the first hostname.
 * `domains` preserves the kind/status the flat `hostnames` strings lose.
 */
export function canonicalStandaloneHostname(
  container: Pick<StandaloneContainer, 'domains' | 'hostnames'> | null | undefined
): string | null {
  const domains = (container?.domains ?? []).filter(
    (domain) => !domain.status || domain.status === 'VERIFIED'
  )
  return (
    domains.find((domain) => domain.kind === 'CUSTOM')?.hostname ??
    domains.find((domain) => domain.kind === 'MANAGED')?.hostname ??
    container?.hostnames?.[0] ??
    null
  )
}

/** Preview of the auto-assigned hostname, `<name>.<team>.<base-domain>`. */
export function autoDomainPreview(name: string, team: string, baseDomain?: string | null): string {
  return `${name || '<name>'}.${team || '<team>'}.${baseDomain || '<base-domain>'}`
}

export function containerStatusTone(
  status: string | null | undefined
): 'ok' | 'warn' | 'err' | 'neu' | 'info' {
  switch ((status ?? '').toLowerCase()) {
    case 'running':
    case 'active':
    case 'healthy':
      return 'ok'
    case 'deploying':
    case 'pending':
    case 'starting':
      return 'info'
    case 'degraded':
    case 'unhealthy':
    case 'restarting':
      return 'warn'
    case 'failed':
    case 'crashed':
    case 'error':
      return 'err'
    default:
      return 'neu'
  }
}

/** Console list of standalone containers, shown to users as Apps. */
export const APPS_PAGE = '/apps'
export const NEW_APP_PAGE = '/apps/new'

/** Console page of one app (a standalone container); `sub` is a tab path such as `/logs`. */
export function standalonePath(c: { name: string; teamId: string }, sub = ''): string {
  return `${APPS_PAGE}/${encodeURIComponent(c.name)}${sub}?team=${encodeURIComponent(c.teamId)}`
}

/** Where an app's continuous source comes from. A connected repository owns
 *  future image production even before the first git build activates. */
export type AppSource = 'image' | 'git'

export function appSource(row: { image?: string | null; git?: unknown }): AppSource {
  return row.git ? 'git' : 'image'
}

/** Canonical commit page for the only provider the app source API accepts. */
export function gitCommitUrl(
  provider: string | null | undefined,
  repository: string,
  commitSha: string
): string | null {
  if (provider && provider !== 'github') return null
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) return null
  if (!/^[0-9a-f]{40}$/.test(commitSha)) return null
  return `https://github.com/${repository}/commit/${commitSha}`
}

export function standaloneApiPath(cell: string, teamId: string, name?: string): string {
  const base = `/api/v1/cells/${encodeURIComponent(cell)}/teams/${encodeURIComponent(teamId)}/containers`
  return name === undefined ? base : `${base}/${encodeURIComponent(name)}`
}

/* ---------- projects ---------- */

export interface ProjectEnvironment {
  name: string
  egressMode?: 'internet' | 'none' | string
  networkId?: string | null
}

export interface ProjectInfo {
  name: string
  teamId?: string
  description?: string | null
  environments?: ProjectEnvironment[]
  createdAt?: string | null
}

export interface EnvironmentGraphNode {
  kind: 'worker' | 'container' | string
  name: string
  status?: string | null
  hostnames?: string[]
  /** Multi-service catalog/compose membership on planes that support stacks. */
  stack?: {
    id: string
    sourceKind: 'catalog' | 'compose' | string
    source: string
    serviceKey: string
    primary: boolean
    dependsOn: string[]
  } | null
}

export interface EnvironmentGraph {
  nodes: EnvironmentGraphNode[]
  edges?: { from: string; to: string; binding?: string; portName?: string }[]
}

export function projectsApiPath(teamId: string, project?: string): string {
  const base = `/api/v1/teams/${encodeURIComponent(teamId)}/projects`
  return project === undefined ? base : `${base}/${encodeURIComponent(project)}`
}

/* ---------- templates (containers-templates-design) ---------- */

export interface ContainerTemplateInfo {
  id: 'postgres' | 'redis' | 'mysql' | 'mariadb' | 'mongodb' | string
  name: string
  description: string
  license: string
  versions: { major: string; image: string; default: boolean; note?: string }[]
  defaults: { volumeGb: number; instance: string; database?: string; persistence?: boolean }
  port: { name: string; containerPort: number; protocol: 'tcp' }
  /** False when the cell cannot run TCP ports yet. */
  available: boolean
  unavailableReason?: string
}

export interface TemplateDraft {
  name: string
  project: string
  environment: string
  templateId: string
  major: string
  database: string
  volumeGb: number
  persistence: boolean
}

export function templatesApiPath(cell: string, teamId: string): string {
  return `/api/v1/cells/${encodeURIComponent(cell)}/teams/${encodeURIComponent(teamId)}/container-templates`
}

/* ---------- image builds (local upload source) ---------- */

/** Plane-wide build availability and the upload limits it enforces. */
export interface ImageBuildSettings {
  enabled: boolean
  maxUploadBytes: number
  uploadTtlMs: number
}

export const IMAGE_BUILD_SETTINGS_PATH = '/api/v1/image-builds/settings'

/** CLI command shown on New app. `of apps deploy` packs `path`, uploads it,
 *  builds and deploys against the selected cell and team. */
export function appUploadCommand(cell: string, teamId: string, path = '.'): string {
  const parts = ['of apps deploy']
  if (cell) parts.push('--cell', cell)
  if (teamId) parts.push('--team', teamId)
  parts.push(path)
  return parts.join(' ')
}

/* ---------- compose import ---------- */

export interface ComposeIssue {
  severity: 'error' | 'warning'
  code: string
  service?: string
  path: string
  message: string
}

export interface ComposeServicePreview {
  name: string
  composeName: string
  image: string
  command?: string[]
  args?: string[]
  env: { name: string; value: string }[]
  secrets: { name: string }[]
  ports: {
    name: string
    containerPort: number
    protocol: 'tcp'
    published: number | null
    hostIp: string | null
  }[]
  volumes: { name: string; mountPath: string; readOnly: boolean; sizeGb: number; source: string }[]
  dependsOn: { service: string; condition: string }[]
  healthcheck?: {
    test: string[]
    intervalSecs: number
    timeoutSecs: number
    retries: number
    startPeriodSecs: number
  }
  restartPolicy: RestartPolicy
  replicas: number
  readonlyRootfs: boolean
  networkMode: string | null
  pid: string | null
}

export interface ComposeFieldDiff {
  field: string
  from: unknown
  to: unknown
}

export interface ComposePreviewService {
  name: string
  composeName: string
  action: 'create' | 'resume' | 'conflict'
  changes: ComposeFieldDiff[]
  service: ComposeServicePreview
}

export interface ComposePreview {
  revision: string
  compose: { name: string | null; project: string; environment: string }
  services: ComposePreviewService[]
  skippedServices: string[]
  issues: ComposeIssue[]
  canDeploy: boolean
}

export interface ComposeDeployResult {
  revision: string
  compose: { name: string | null; project: string; environment: string }
  services: {
    name: string
    composeName: string
    container: StandaloneContainer & { name: string; teamId: string }
    deployment: StandaloneDeployment
    revision: number | null
  }[]
  skippedServices: string[]
  issues: ComposeIssue[]
}

export function composeImportApiPath(cell: string, teamId: string, action: 'import' | 'deploy') {
  return `/api/v1/cells/${encodeURIComponent(cell)}/teams/${encodeURIComponent(teamId)}/compose/${action}`
}

/** One-line summary of a diff value; arrays and objects are JSON. */
export function composeDiffValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

export function templateDraftFor(
  t: ContainerTemplateInfo,
  prev?: Partial<TemplateDraft>
): TemplateDraft {
  return {
    name: prev?.name || t.id,
    project: prev?.project ?? '',
    environment: prev?.environment ?? '',
    templateId: t.id,
    major: (t.versions.find((v) => v.default) ?? t.versions[0])?.major ?? '',
    database: t.defaults.database ?? '',
    volumeGb: t.defaults.volumeGb,
    persistence: t.defaults.persistence ?? true,
  }
}

const PG_DATABASE = /^[a-z_][a-z0-9_]{0,62}$/

export function templateErrorDetails(d: TemplateDraft): ContainerValidationError[] {
  const errors: ContainerValidationError[] = []
  if (!DNS_LABEL.test(d.name))
    errors.push(
      validationError(
        'dnsLabel',
        'Name must be a lowercase DNS label (a–z, 0–9, "-", at most 63 characters).'
      )
    )
  else if (isReservedAppName(d.name)) errors.push(reservedAppNameErrorDetail(d.name))
  if (d.project && !DNS_LABEL.test(d.project))
    errors.push(validationError('projectDnsLabel', 'Project name must be a lowercase DNS label.'))
  if (d.environment && !DNS_LABEL.test(d.environment))
    errors.push(
      validationError('environmentDnsLabel', 'Environment name must be a lowercase DNS label.')
    )
  if (!d.major) errors.push(validationError('majorRequired', 'Choose a version.'))
  if (d.templateId !== 'redis' && !PG_DATABASE.test(d.database))
    errors.push(
      validationError(
        'databaseName',
        'Database name must start with a letter or "_"; lowercase letters, digits, "_".'
      )
    )
  const needsVolume = d.templateId !== 'redis' || d.persistence
  if (needsVolume && (!Number.isInteger(d.volumeGb) || d.volumeGb < 1 || d.volumeGb > 100))
    errors.push(validationError('templateVolumeSize', 'Volume size must be between 1 and 100 GB.'))
  return errors
}

export function templateErrors(d: TemplateDraft): string[] {
  return templateErrorDetails(d).map((error) => error.message)
}

/** Body for a template `POST …/containers`. */
export function templatePayload(d: TemplateDraft) {
  const isRedis = d.templateId === 'redis'
  return {
    name: d.name,
    ...(d.project ? { project: d.project } : {}),
    ...(d.environment ? { environment: d.environment } : {}),
    template: { id: d.templateId, major: d.major },
    templateInput: {
      ...(isRedis ? { persistence: d.persistence } : { database: d.database }),
      ...(!isRedis || d.persistence ? { volumeGb: d.volumeGb } : {}),
    },
  }
}

/* ---------- application template catalog ---------- */

export type CatalogTemplateStatus =
  | 'compatible-current'
  | 'blocked-platform'
  | 'unsupported-network'
  | 'unsupported-by-design'
  | 'invalid-upstream'

export interface CatalogTemplateReason {
  severity: string
  code: string
  message: string
  service?: string
  directive?: string
  optional?: boolean
}

export interface CatalogTemplateSummary {
  id: string
  name: string
  version?: string
  description: string
  logo?: string | null
  tags: string[]
  status: CatalogTemplateStatus
  /** `not-run` in the served bundle: static compatibility is not runtime evidence. */
  verification: string
  serviceCount: number
  multiService: boolean
  available: boolean
  unavailableReason?: string
  reasons: CatalogTemplateReason[]
}

export interface CatalogTemplateSetting {
  key: string
  kind: 'env' | 'secret'
  sensitive: boolean
  required: boolean
  inputPlaceholder: boolean
  generated: boolean
  editable: boolean
  /** Display default. Sensitive defaults are null and generated values are symbolic. */
  defaultValue: string | null
}

export interface CatalogTemplateRecipeInfo {
  image: string
  ports: ContainerPort[]
  volumes: { name: string; mountPath: string; readOnly: boolean; sizeGb: number }[]
  autoDomain: boolean
  domainRequests: { requestedHost: string; portName: string; path?: string }[]
  settings: CatalogTemplateSetting[]
}

export interface CatalogStackServiceInfo {
  key: string
  primary?: boolean
  dependsOn: string[]
  recipe: CatalogTemplateRecipeInfo
}

export interface CatalogTemplateDetail extends CatalogTemplateSummary {
  features?: Record<string, unknown>
  diagnostics?: CatalogTemplateReason[]
  recipe?: CatalogTemplateRecipeInfo
  /** Multi-service templates carry `stack` instead of a top-level `recipe`. */
  stack?: { services: CatalogStackServiceInfo[] }
}

/** One deployable unit of a catalog template. Single-service templates yield
 * one group with a `null` key; stacks yield one group per service. */
export interface CatalogRecipeGroup {
  key: string | null
  primary: boolean
  dependsOn: string[]
  recipe: CatalogTemplateRecipeInfo
}

export function catalogRecipeGroups(detail: CatalogTemplateDetail | null): CatalogRecipeGroup[] {
  if (!detail) return []
  if (detail.stack)
    return detail.stack.services.map((service) => ({
      key: service.key,
      primary: service.primary === true,
      dependsOn: service.dependsOn,
      recipe: service.recipe,
    }))
  return detail.recipe ? [{ key: null, primary: true, dependsOn: [], recipe: detail.recipe }] : []
}

export function catalogIsStack(detail: CatalogTemplateDetail | null): boolean {
  return !!detail?.stack
}

/** Container names a create will produce: the primary is the app name, every
 * other service is `${name}-${key}`. The primary is listed first. */
export function catalogContainerNames(
  name: string,
  detail: CatalogTemplateDetail | null
): string[] {
  const groups = catalogRecipeGroups(detail)
  const primary = groups.find((group) => group.primary)
  return [
    name,
    ...groups
      .filter((group) => group !== primary && group.key)
      .map((group) => `${name}-${group.key}`),
  ]
}

export interface CatalogDomainRequestRef {
  /** Key into `CatalogDraft.domains`: the port name, prefixed by the service for stacks. */
  draftKey: string
  service: string | null
  portName: string
  requestedHost: string
}

export function catalogDomainRequests(
  detail: CatalogTemplateDetail | null
): CatalogDomainRequestRef[] {
  return catalogRecipeGroups(detail).flatMap((group) =>
    group.recipe.domainRequests.map((request) => ({
      draftKey: group.key ? `${group.key}/${request.portName}` : request.portName,
      service: group.key,
      portName: request.portName,
      requestedHost: request.requestedHost,
    }))
  )
}

export interface AppCatalogResponse {
  source: { repository: string; revision: string; license: string; contentSha256: string }
  templates: CatalogTemplateSummary[]
}

export function appCatalogApiPath(cell: string, teamId: string, templateId?: string): string {
  const base = `/api/v1/cells/${encodeURIComponent(cell)}/teams/${encodeURIComponent(teamId)}/app-catalog`
  return templateId === undefined ? base : `${base}/${encodeURIComponent(templateId)}`
}

export type CatalogDomainMode = 'auto' | 'custom' | 'internal'
export type CatalogInstancePreset = 'template' | (typeof INSTANCE_PRESETS)[number]['id']

export interface CatalogDraft {
  name: string
  project: string
  environment: string
  templateId: string
  settings: Record<string, string>
  volumes: Record<string, number>
  domainMode: CatalogDomainMode
  /** Keyed by the catalog port name. */
  domains: Record<string, string>
  instancePreset: CatalogInstancePreset
  /** Per-service inputs of a stack template; empty for single-service templates. */
  services: Record<string, { values: Record<string, string>; volumes: Record<string, number> }>
}

export function emptyCatalogDraft(): CatalogDraft {
  return {
    name: '',
    project: '',
    environment: '',
    templateId: '',
    settings: {},
    volumes: {},
    domainMode: 'auto',
    domains: {},
    instancePreset: 'template',
    services: {},
  }
}

/** Initial form state for one catalog detail. Static non-sensitive defaults
 * are editable text; generated values stay blank so the plane generates them. */
export function catalogDraftFor(
  detail: CatalogTemplateDetail,
  prev?: Partial<CatalogDraft>
): CatalogDraft {
  const settings: Record<string, string> = {}
  const volumes: Record<string, number> = {}
  const services: CatalogDraft['services'] = {}
  for (const group of catalogRecipeGroups(detail)) {
    const values: Record<string, string> = group.key ? {} : settings
    const sizes: Record<string, number> = group.key ? {} : volumes
    for (const setting of group.recipe.settings) {
      values[setting.key] =
        !setting.generated && !setting.sensitive && !setting.inputPlaceholder
          ? (setting.defaultValue ?? '')
          : ''
    }
    for (const volume of group.recipe.volumes) sizes[volume.name] = volume.sizeGb
    if (group.key) services[group.key] = { values, volumes: sizes }
  }
  const requests = catalogDomainRequests(detail)
  const domains: Record<string, string> = {}
  for (const request of requests) domains[request.draftKey] = ''
  return {
    name: prev?.name || detail.id,
    project: prev?.project ?? '',
    environment: prev?.environment ?? '',
    templateId: detail.id,
    settings,
    volumes,
    domainMode: requests.length ? 'auto' : 'internal',
    domains,
    instancePreset: 'template',
    services,
  }
}

export function validHostnameText(host: string): boolean {
  return /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)
}

export function splitCatalogSettings(settings: CatalogTemplateSetting[]): {
  primary: CatalogTemplateSetting[]
  advanced: CatalogTemplateSetting[]
} {
  const primary = settings.filter((setting) => setting.required || setting.inputPlaceholder)
  const important = new Set(primary.map((setting) => setting.key))
  const advanced: CatalogTemplateSetting[] = []
  for (const setting of settings) {
    if (important.has(setting.key)) continue
    if (primary.length < 8) primary.push(setting)
    else advanced.push(setting)
  }
  return { primary, advanced }
}

export function catalogDraftErrorDetails(
  d: CatalogDraft,
  detail: CatalogTemplateDetail | null
): ContainerValidationError[] {
  const errors: ContainerValidationError[] = []
  if (!detail) {
    errors.push(validationError('catalogTemplateRequired', 'Choose a catalog template.'))
    return errors
  }
  const groups = catalogRecipeGroups(detail)
  if (!detail.available || !groups.length)
    errors.push(
      validationError(
        'catalogTemplateUnavailable',
        'This template cannot be deployed on this cell.'
      )
    )
  if (!DNS_LABEL.test(d.name))
    errors.push(
      validationError(
        'dnsLabel',
        'Name must be a lowercase DNS label (a–z, 0–9, "-", at most 63 characters).'
      )
    )
  else if (isReservedAppName(d.name)) errors.push(reservedAppNameErrorDetail(d.name))
  else if (catalogIsStack(detail)) {
    for (const container of catalogContainerNames(d.name, detail))
      if (container.length > 63)
        errors.push(
          validationError(
            'serviceContainerNameTooLong',
            `Service container name ${container} is longer than 63 characters.`,
            { container }
          )
        )
  }
  if (d.project && !DNS_LABEL.test(d.project))
    errors.push(validationError('projectDnsLabel', 'Project name must be a lowercase DNS label.'))
  if (d.environment && !DNS_LABEL.test(d.environment))
    errors.push(
      validationError('environmentDnsLabel', 'Environment name must be a lowercase DNS label.')
    )
  for (const group of groups) {
    const values = group.key ? (d.services[group.key]?.values ?? {}) : d.settings
    const sizes = group.key ? (d.services[group.key]?.volumes ?? {}) : d.volumes
    const scope = group.key ? `${group.key}: ` : ''
    for (const setting of group.recipe.settings) {
      if (
        setting.required &&
        setting.editable &&
        !setting.generated &&
        (values[setting.key] ?? '') === ''
      )
        if (group.key)
          errors.push(
            validationError(
              'catalogServiceSettingRequired',
              `${scope}Setting ${setting.key} is required.`,
              { key: setting.key, service: group.key }
            )
          )
        else
          errors.push(
            validationError(
              'catalogSettingRequired',
              `${scope}Setting ${setting.key} is required.`,
              {
                key: setting.key,
              }
            )
          )
    }
    for (const volume of group.recipe.volumes) {
      const size = sizes[volume.name]
      if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > 100)
        if (group.key)
          errors.push(
            validationError(
              'catalogServiceVolumeSize',
              `${scope}Volume ${volume.name} size must be between 1 and 100 GB.`,
              { name: volume.name, service: group.key }
            )
          )
        else
          errors.push(
            validationError(
              'catalogVolumeSizeRange',
              `${scope}Volume ${volume.name} size must be between 1 and 100 GB.`,
              { name: volume.name }
            )
          )
    }
  }
  if (d.domainMode === 'custom') {
    const seen = new Set<string>()
    for (const request of catalogDomainRequests(detail)) {
      const raw = d.domains[request.draftKey] ?? ''
      const host = raw.trim().toLowerCase()
      if (!validHostnameText(host))
        errors.push(
          validationError(
            'catalogDomainInvalid',
            `Domain for port ${request.portName} must be a valid hostname.`,
            { port: request.portName }
          )
        )
      if (seen.has(host))
        errors.push(
          validationError('domainDuplicateDetailed', `Domain ${host} is listed twice.`, { host })
        )
      seen.add(host)
    }
  }
  return errors
}

export function catalogDraftErrors(
  d: CatalogDraft,
  detail: CatalogTemplateDetail | null
): string[] {
  return catalogDraftErrorDetails(d, detail).map((error) => error.message)
}

function catalogValueOverrides(
  recipe: CatalogTemplateRecipeInfo,
  current: Record<string, string>
): Record<string, string> {
  const values: Record<string, string> = {}
  for (const setting of recipe.settings) {
    if (!setting.editable) continue
    const value = current[setting.key] ?? ''
    if (setting.generated || setting.sensitive || setting.inputPlaceholder) {
      if (value !== '') values[setting.key] = value
    } else if (value !== (setting.defaultValue ?? '')) values[setting.key] = value
  }
  return values
}

/** Body for an application catalog `POST …/containers`. Blank generated and
 * sensitive fields are omitted so the plane uses the recipe default or creates
 * the helper value; changing a static default to blank is still sent as an
 * explicit blank override. */
export function catalogPayload(d: CatalogDraft, detail: CatalogTemplateDetail) {
  const stack = catalogIsStack(detail)
  const values: Record<string, string> = {}
  const volumes: Record<string, number> = {}
  const services: Record<
    string,
    { values?: Record<string, string>; volumes?: Record<string, number> }
  > = {}
  for (const group of catalogRecipeGroups(detail)) {
    if (group.key) {
      const input = d.services[group.key]
      const serviceValues = catalogValueOverrides(group.recipe, input?.values ?? {})
      const serviceVolumes: Record<string, number> = {}
      for (const volume of group.recipe.volumes)
        serviceVolumes[volume.name] = input?.volumes[volume.name] ?? volume.sizeGb
      services[group.key] = {
        ...(Object.keys(serviceValues).length ? { values: serviceValues } : {}),
        ...(Object.keys(serviceVolumes).length ? { volumes: serviceVolumes } : {}),
      }
    } else {
      Object.assign(values, catalogValueOverrides(group.recipe, d.settings))
      for (const volume of group.recipe.volumes) volumes[volume.name] = d.volumes[volume.name]!
    }
  }
  const preset = INSTANCE_PRESETS.find((entry) => entry.id === d.instancePreset)
  return {
    name: d.name,
    ...(d.project ? { project: d.project } : {}),
    ...(d.environment ? { environment: d.environment } : {}),
    template: { source: 'catalog', id: d.templateId },
    templateInput: {
      ...(Object.keys(values).length ? { values } : {}),
      ...(Object.keys(volumes).length ? { volumes } : {}),
      ...(stack ? { services } : {}),
      autoDomain: d.domainMode === 'auto',
      ...(d.domainMode === 'custom'
        ? {
            domains: catalogDomainRequests(detail).map((request) => ({
              hostname: (d.domains[request.draftKey] ?? '').trim().toLowerCase(),
              portName: request.portName,
              ...(request.service ? { service: request.service } : {}),
            })),
          }
        : {}),
    },
    ...(preset ? { instance: { ...preset.instance } } : {}),
  }
}

/* ---------- public TCP (containers-public-tcp-design) ---------- */

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/

/** Split a comma/space/newline separated allow-list. */
export function splitCidrs(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map((x) => x.trim())
        .filter(Boolean)
    ),
  ]
}

/** Light client-side check; the plane does the authoritative parse. */
export function cidrError(cidr: string): string | null {
  const [addr, bits, extra] = cidr.split('/')
  if (extra !== undefined || !addr) return `"${cidr}" is not a CIDR.`
  const v4 = IPV4.test(addr)
  const v6 = !v4 && addr.includes(':') && /^[0-9a-fA-F:.]+$/.test(addr)
  if (!v4 && !v6) return `"${cidr}" is not an IP address or CIDR.`
  if (bits !== undefined) {
    const n = Number(bits)
    if (!/^\d{1,3}$/.test(bits) || n > (v4 ? 32 : 128))
      return `"${cidr}" has an invalid prefix length.`
  }
  return null
}

/** Does the allow-list admit every address? */
export function opensToInternet(cidrs: readonly string[]): boolean {
  return cidrs.some((c) => {
    const [addr, bits] = c.split('/')
    if (bits !== '0') return false
    return addr !== undefined && (IPV4.test(addr) || addr.includes(':'))
  })
}

export function publicEndpoint(
  p: Pick<ContainerPublicPort, 'address' | 'hostPort'>
): string | null {
  if (!p.address) return null
  return `${p.address.includes(':') ? `[${p.address}]` : p.address}:${p.hostPort}`
}
