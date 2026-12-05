/**
 * Standalone (long-running, Dokploy-style) containers: wire types, client-side
 * validation mirroring the plane's rules, and the create payload builder.
 * Pure — no Nuxt auto-imports — so the wizard, Settings tab and unit tests
 * share one implementation.
 */
import type { ContainerInstanceType } from './containers'

export type ContainerKind = 'worker' | 'standalone'
export type RestartPolicy = 'always' | 'onFailure'

export interface ContainerPort {
  name: string
  containerPort: number
  protocol: 'http'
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

export interface StandaloneContainerRow {
  kind: 'standalone'
  name: string
  teamId: string
  image: string
  status: string
  hostnames: string[]
  workerName?: string | null
  projectName?: string | null
  environmentName?: string | null
  updatedAt?: string | null
}

export type ContainerListRow = WorkerContainerRow | StandaloneContainerRow

export function isStandaloneRow(row: ContainerListRow): row is StandaloneContainerRow {
  return row.kind === 'standalone'
}

/** Detail of one standalone container as `GET …/containers/:name` serves it. */
export interface StandaloneContainer {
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
  readonlyRootfs?: boolean
  status: string
  hostnames?: string[]
  activeDeploymentId?: string | null
  /** True when the image's configured user is root (uid 0); null = unknown. */
  runsAsRoot?: boolean | null
  /** False when the cell cannot enforce disk quotas for this container. */
  diskEnforced?: boolean | null
  createdAt?: string | null
  updatedAt?: string | null
}

export interface StandaloneDeployment {
  deploymentId: string
  status: string
  image: string
  active?: boolean
  reason?: string | null
  createdAt: string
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
const FORBIDDEN_MOUNT_ROOTS = ['/proc', '/sys', '/dev', '/run/secrets']

/** Returns an error message, or null when `path` is an acceptable mount point. */
export function mountPathError(path: string): string | null {
  if (!path.startsWith('/')) return 'Mount path must be absolute.'
  if (path === '/') return 'Mount path cannot be the root directory.'
  const segments = path.slice(1).split('/')
  if (path.endsWith('/') || segments.some((s) => s === '' || s === '.' || s === '..'))
    return 'Mount path must be normalized (no trailing slash, "." or "..").'
  for (const root of FORBIDDEN_MOUNT_ROOTS)
    if (path === root || path.startsWith(`${root}/`)) return `Mount path cannot be under ${root}.`
  return null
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
  ports: { name: string; containerPort: number | null }[]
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
    ports: c.ports.map((p) => ({ name: p.name, containerPort: p.containerPort })),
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
    readonlyRootfs: c.readonlyRootfs === true,
  }
}

/** Whitespace-split argv. Quoting is deliberately unsupported: what the user
 *  sees split is exactly what is sent. */
export function splitArgv(text: string): string[] {
  return text.trim() ? text.trim().split(/\s+/) : []
}

export function specErrors(d: ContainerSpecDraft, volumeCount: number): string[] {
  const errors: string[] = []
  if (!d.image.trim()) errors.push('Image is required.')
  else if (/\s/.test(d.image.trim())) errors.push('Image reference cannot contain spaces.')
  if (d.ports.length < 1) errors.push('Expose at least one port.')
  if (d.ports.length > 16) errors.push('At most 16 ports.')
  const names = new Set<string>()
  for (const p of d.ports) {
    if (!DNS_LABEL.test(p.name)) errors.push(`Port name "${p.name}" must be a lowercase DNS label.`)
    if (names.has(p.name)) errors.push(`Port name "${p.name}" is used twice.`)
    names.add(p.name)
    if (!Number.isInteger(p.containerPort) || p.containerPort! < 1 || p.containerPort! > 65535)
      errors.push(`Port "${p.name}" needs a container port between 1 and 65535.`)
  }
  if (!Number.isInteger(d.replicas) || d.replicas < 1 || d.replicas > 8)
    errors.push('Replicas must be between 1 and 8.')
  if (volumeCount > 0 && d.replicas !== 1)
    errors.push('A container with volumes runs exactly one replica.')
  if (d.instancePreset !== 'custom' && !INSTANCE_PRESETS.some((p) => p.id === d.instancePreset))
    errors.push('Choose an instance size.')
  const hc = d.healthCheck
  if (hc.enabled) {
    if (!names.has(hc.portName)) errors.push('Health check must target one of the exposed ports.')
    if (hc.kind === 'http' && !hc.path.startsWith('/'))
      errors.push('Health check path must start with "/".')
    for (const [label, v] of [
      ['interval', hc.intervalSecs],
      ['timeout', hc.timeoutSecs],
      ['retries', hc.retries],
    ] as const)
      if (!Number.isInteger(v) || v < 1)
        errors.push(`Health check ${label} must be a positive integer.`)
    if (!Number.isInteger(hc.startPeriodSecs) || hc.startPeriodSecs < 0)
      errors.push('Health check start period cannot be negative.')
  }
  return errors
}

export function createErrors(d: CreateDraft): string[] {
  const errors: string[] = []
  if (!DNS_LABEL.test(d.name))
    errors.push('Name must be a lowercase DNS label (a–z, 0–9, "-", at most 63 characters).')
  if (d.project && !DNS_LABEL.test(d.project))
    errors.push('Project name must be a lowercase DNS label.')
  if (d.environment && !DNS_LABEL.test(d.environment))
    errors.push('Environment name must be a lowercase DNS label.')
  errors.push(...specErrors(d, d.volumes.length))
  const portNames = new Set(d.ports.map((p) => p.name))
  if (d.domainMode === 'custom') {
    if (!d.domains.length) errors.push('Add a domain or pick another domain option.')
    const seen = new Set<string>()
    for (const dom of d.domains) {
      const host = dom.hostname.trim().toLowerCase()
      if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host))
        errors.push(`"${dom.hostname}" is not a valid hostname.`)
      if (seen.has(host)) errors.push(`Domain ${host} is listed twice.`)
      seen.add(host)
      if (!portNames.has(dom.portName)) errors.push(`Domain ${host} must route to an exposed port.`)
    }
  }
  const envNames = new Set<string>()
  for (const e of d.env) {
    if (!ENV_KEY.test(e.name))
      errors.push(
        `Variable "${e.name}" must start with a letter or underscore; letters, digits, underscores.`
      )
    if (envNames.has(e.name)) errors.push(`Variable ${e.name} is defined twice.`)
    envNames.add(e.name)
    if (e.secret && !e.value) errors.push(`Secret ${e.name} has no value.`)
  }
  const volNames = new Set<string>()
  const mounts = new Set<string>()
  for (const v of d.volumes) {
    if (!DNS_LABEL.test(v.name))
      errors.push(`Volume name "${v.name}" must be a lowercase DNS label.`)
    if (volNames.has(v.name)) errors.push(`Volume ${v.name} is defined twice.`)
    volNames.add(v.name)
    const mountErr = mountPathError(v.mountPath)
    if (mountErr) errors.push(`${v.name || 'Volume'}: ${mountErr}`)
    if (mounts.has(v.mountPath)) errors.push(`Two volumes mount at ${v.mountPath}.`)
    mounts.add(v.mountPath)
    if (!Number.isInteger(v.sizeGb) || v.sizeGb < 1)
      errors.push(`Volume ${v.name} needs a size of at least 1 GB.`)
  }
  return errors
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
      protocol: 'http' as const,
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

export function standalonePath(c: { name: string; teamId: string }, sub = ''): string {
  return `/containers/s/${encodeURIComponent(c.name)}${sub}?team=${encodeURIComponent(c.teamId)}`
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
}

export interface EnvironmentGraph {
  nodes: EnvironmentGraphNode[]
  edges?: { from: string; to: string; binding?: string; portName?: string }[]
}

export function projectsApiPath(teamId: string, project?: string): string {
  const base = `/api/v1/teams/${encodeURIComponent(teamId)}/projects`
  return project === undefined ? base : `${base}/${encodeURIComponent(project)}`
}
