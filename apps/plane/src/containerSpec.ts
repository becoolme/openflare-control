/**
 * Standalone container spec: the strict request whitelist, instance presets
 * and the canonical deployment spec stored in `plane_container_deployments`.
 *
 * Nothing in the request can express privilege — no capAdd, privileged,
 * devices, host paths/ports, namespaces, runtime or user. Unknown keys are
 * rejected (zod `.strict()`), never ignored.
 */
import { z } from 'zod'
import {
  CONTAINER_ENV_NAME_RE,
  CONTAINER_NAME_RE,
  CONTAINER_PORT_NAME_RE,
  OF_MAX_CONTAINER_ARGV,
  OF_MAX_CONTAINER_ARG_BYTES,
  OF_MAX_CONTAINER_ENV,
  OF_MAX_CONTAINER_ENV_VALUE_BYTES,
  OF_MAX_CONTAINER_PORTS,
  OF_MAX_CONTAINER_REPLICAS,
  OF_MAX_CONTAINER_VOLUMES,
  OfControlError,
  validContainerHealthCheckPath,
  validContainerImageDigestRef,
  validContainerInstanceSize,
  validContainerMountPath,
} from 'openflare-control'

/** Tombstones and retained volumes live this long (contract: 7 days). */
export const CONTAINER_TOMBSTONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const CONTAINER_VOLUME_RETENTION_MS = CONTAINER_TOMBSTONE_RETENTION_MS

/**
 * Custom-domain budgets for standalone containers. The per-container value
 * is the create-time schema cap; the incremental `POST .../domains` route
 * and every create path enforce the same two caps against the stored
 * `plane_hostnames` rows, so neither path can grow a container (or a team)
 * past them. The bind rate limit is per team: it bounds churn (bind, verify,
 * delete, repeat) that the static caps cannot see.
 */
export const MAX_CUSTOM_DOMAINS_PER_CONTAINER = 32
export const MAX_CUSTOM_DOMAINS_PER_TEAM = 256
export const CUSTOM_DOMAIN_BIND_MAX_PER_TEAM_PER_WINDOW = 20
export const CUSTOM_DOMAIN_BIND_WINDOW_MS = 60_000
export const CUSTOM_DOMAIN_LIMIT_CODE = 'OF_CUSTOM_DOMAIN_LIMIT'
export const CUSTOM_DOMAIN_RATE_LIMIT_CODE = 'OF_CUSTOM_DOMAIN_RATE_LIMITED'

/**
 * Refuse an allocation that would exceed either custom-domain budget.
 * `additional` counts only genuinely new hostnames: re-claiming a hostname
 * the container already owns allocates nothing and is checked by the caller
 * before it gets here.
 */
export function assertCustomDomainCapacity(
  counts: { perContainer: number; perTeam: number },
  additional = 1
): void {
  if (counts.perContainer + additional > MAX_CUSTOM_DOMAINS_PER_CONTAINER) {
    throw new OfControlError(
      409,
      `A container may have at most ${MAX_CUSTOM_DOMAINS_PER_CONTAINER} custom domains`,
      CUSTOM_DOMAIN_LIMIT_CODE
    )
  }
  if (counts.perTeam + additional > MAX_CUSTOM_DOMAINS_PER_TEAM) {
    throw new OfControlError(
      409,
      `A team may have at most ${MAX_CUSTOM_DOMAINS_PER_TEAM} custom domains on its containers`,
      CUSTOM_DOMAIN_LIMIT_CODE
    )
  }
}

/**
 * Fixed-window limiter for the incremental custom-domain bind route, keyed
 * by team. In-memory and per process, like the plane's other route
 * limiters: a restart forgets the window, which only ever errs toward the
 * caller. Returns 0 when the attempt may proceed, otherwise the seconds
 * until the window resets.
 */
export class CustomDomainBindRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>()

  take(team: string, now = Date.now()): number {
    const current = this.buckets.get(team)
    if (!current || current.resetAt <= now) {
      this.buckets.set(team, { count: 1, resetAt: now + CUSTOM_DOMAIN_BIND_WINDOW_MS })
    } else {
      current.count += 1
      if (current.count > CUSTOM_DOMAIN_BIND_MAX_PER_TEAM_PER_WINDOW) {
        return Math.max(1, Math.ceil((current.resetAt - now) / 1000))
      }
    }
    if (this.buckets.size > 4096) {
      for (const [key, entry] of this.buckets) {
        if (entry.resetAt <= now) this.buckets.delete(key)
      }
      while (this.buckets.size > 4096) {
        const oldest = this.buckets.keys().next().value
        if (oldest === undefined) break
        this.buckets.delete(oldest)
      }
    }
    return 0
  }
}

export interface InstanceSize {
  vcpuMicros: number
  memoryMib: number
  diskMb: number
}

/** Named sizes, inside the ContainerInstanceDesired bounds. */
export const CONTAINER_INSTANCE_PRESETS: Readonly<Record<string, InstanceSize>> = {
  lite: { vcpuMicros: 62_500, memoryMib: 256, diskMb: 2_000 },
  basic: { vcpuMicros: 250_000, memoryMib: 1_024, diskMb: 4_000 },
  'standard-1': { vcpuMicros: 500_000, memoryMib: 4_096, diskMb: 8_000 },
  'standard-2': { vcpuMicros: 1_000_000, memoryMib: 6_144, diskMb: 12_000 },
  'standard-3': { vcpuMicros: 2_000_000, memoryMib: 8_192, diskMb: 16_000 },
  'standard-4': { vcpuMicros: 4_000_000, memoryMib: 12_288, diskMb: 20_000 },
}

export interface ContainerPortSpec {
  name: string
  containerPort: number
  protocol: 'http' | 'tcp'
}

export interface ContainerHealthCheckSpec {
  kind: 'http' | 'tcp'
  portName: string
  path?: string
  intervalSecs: number
  timeoutSecs: number
  retries: number
  startPeriodSecs: number
}

export interface ContainerVolumeSpec {
  name: string
  mountPath: string
  readOnly: boolean
  sizeGb: number
}

/** Canonical, fully-resolved spec of one deployment (jsonb). Vars live here;
 * secrets are table-backed and referenced at publication time. */
export interface ContainerSpec {
  image: string
  /** The reference the user asked for (tag or digest), for display only. */
  imageRef?: string
  imageCredentialRef?: string
  command?: string[]
  args?: string[]
  env: { name: string; value: string }[]
  ports: ContainerPortSpec[]
  instance: InstanceSize
  instancePreset?: string
  replicas: number
  healthCheck?: ContainerHealthCheckSpec
  volumes: ContainerVolumeSpec[]
  restartPolicy: 'always' | 'onFailure'
  /**
   * Grace period in seconds between the stop signal and SIGKILL when an
   * instance is retired (rollout, scale-down, delete). The signal itself is
   * the image's own stop signal. Absent means the cell runner's default
   * grace applies. Stateful images still shutting down or finishing first
   * boot need more than the historical 10s.
   */
  stopTimeoutSecs?: number
  readonlyRootfs?: boolean
}

const argv = z
  .array(z.string().max(OF_MAX_CONTAINER_ARG_BYTES))
  .max(OF_MAX_CONTAINER_ARGV)
  .refine((items) => items.every((item) => !item.includes('\u0000')), 'NUL in argument')

export const containerName = z.string().regex(CONTAINER_NAME_RE)
const portName = z.string().regex(CONTAINER_PORT_NAME_RE)
export const envName = z.string().regex(CONTAINER_ENV_NAME_RE)
export const envValue = z
  .string()
  // Postgres `text`/`jsonb` cannot store NUL; reject it here as a field-level
  // 400 instead of failing at insert (the argv schema above does the same).
  .refine((v) => !v.includes('\u0000'), 'NUL characters are not allowed')
  .refine((v) => Buffer.byteLength(v) <= OF_MAX_CONTAINER_ENV_VALUE_BYTES, 'value too large')

export const containerImageRef = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (v) =>
      !v.includes('://') &&
      !/\s/.test(v) &&
      ![...v].some((ch) => ch <= ' ' || ch === '\x7f' || ch === '"' || ch === '\\'),
    'invalid image reference'
  )

const credentialRef = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)

const port = z
  .object({
    name: portName,
    containerPort: z.number().int().min(1).max(65_535),
    protocol: z.enum(['http', 'tcp']).optional(),
  })
  .strict()

const instance = z.union([
  z.string().refine((v) => Object.hasOwn(CONTAINER_INSTANCE_PRESETS, v), 'unknown preset'),
  z
    .object({
      vcpuMicros: z.number().int(),
      memoryMib: z.number().int(),
      diskMb: z.number().int(),
    })
    .strict()
    .refine((v) => validContainerInstanceSize(v), 'instance size out of bounds'),
])

const healthCheck = z
  .object({
    kind: z.enum(['http', 'tcp']),
    portName,
    path: z
      .string()
      .max(1024)
      .regex(/^\/[\x21-\x7e]*$/)
      // Exactly one leading `/`: `//host`, `/\host` and encoded forms such
      // as `/%2fhost` are network-path references and must never reach the
      // cell-side HTTP prober, or it can be aimed at another host.
      .refine((v) => validContainerHealthCheckPath(v), 'invalid health check path')
      .optional(),
    intervalSecs: z.number().int().min(1).max(300).optional(),
    timeoutSecs: z.number().int().min(1).max(60).optional(),
    retries: z.number().int().min(1).max(10).optional(),
    startPeriodSecs: z.number().int().min(0).max(600).optional(),
  })
  .strict()

export const volumeName = z.string().regex(/^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/)
const volume = z
  .object({
    name: volumeName,
    mountPath: z.string().refine((v) => validContainerMountPath(v), 'invalid mountPath'),
    sizeGb: z.number().int().min(1).max(100),
    readOnly: z.boolean().optional(),
  })
  .strict()

const envEntry = z.object({ name: envName, value: envValue }).strict()
export const secretEntry = z
  .object({ name: envName, value: envValue, asFile: z.boolean().optional() })
  .strict()
/** Body of `PUT .../containers/{name}/vars/{key}`: the value half of one env entry. */
export const containerVarValueInput = z.object({ value: envValue }).strict()
/** Body of `PUT .../containers/{name}/secrets/{key}`: the value half of one secret entry. */
export const containerSecretValueInput = z
  .object({ value: envValue, asFile: z.boolean().optional() })
  .strict()
export const domainEntry = z.object({ hostname: z.string().min(1).max(253), portName }).strict()

/** Fields that shape a deployment; shared by POST and PATCH. */
const specFields = {
  image: containerImageRef,
  imageCredentialRef: credentialRef.nullable().optional(),
  command: argv.nullable().optional(),
  args: argv.nullable().optional(),
  env: z.array(envEntry).max(OF_MAX_CONTAINER_ENV).optional(),
  ports: z.array(port).min(1).max(OF_MAX_CONTAINER_PORTS),
  instance,
  replicas: z.number().int().min(1).max(OF_MAX_CONTAINER_REPLICAS).optional(),
  healthCheck: healthCheck.nullable().optional(),
  volumes: z.array(volume).max(OF_MAX_CONTAINER_VOLUMES).optional(),
  restartPolicy: z.enum(['always', 'onFailure']).optional(),
  stopTimeoutSecs: z
    .number()
    .int()
    .min(1)
    .max(3600)
    .nullable()
    .optional()
    .describe(
      'Grace in seconds between the stop signal and SIGKILL when the container is replaced or removed; null or omitted uses the cell default. The stop signal is the image stop signal.'
    ),
  readonlyRootfs: z.boolean().optional(),
}

export const createContainerInput = z
  .object({
    name: containerName,
    project: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
      .optional(),
    environment: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
      .optional(),
    ...specFields,
    secrets: z.array(secretEntry).max(OF_MAX_CONTAINER_ENV).optional(),
    domains: z.array(domainEntry).max(MAX_CUSTOM_DOMAINS_PER_CONTAINER).optional(),
    autoDomain: z.boolean().optional(),
  })
  .strict()
export type CreateContainerInput = z.infer<typeof createContainerInput>

/** PATCH: any subset of the spec fields; omitted fields keep their value,
 * `null` clears an optional one. Volumes are immutable after create. */
export const patchContainerInput = z
  .object({
    image: specFields.image.optional(),
    imageCredentialRef: specFields.imageCredentialRef,
    command: specFields.command,
    args: specFields.args,
    env: specFields.env,
    ports: specFields.ports.optional(),
    instance: instance.optional(),
    replicas: specFields.replicas,
    healthCheck: specFields.healthCheck,
    restartPolicy: specFields.restartPolicy,
    stopTimeoutSecs: specFields.stopTimeoutSecs,
    readonlyRootfs: specFields.readonlyRootfs,
  })
  .strict()
export type PatchContainerInput = z.infer<typeof patchContainerInput>

const invalid = (message: string): never => {
  throw new OfControlError(400, `Invalid request: ${message}`)
}

export function resolveInstance(value: string | InstanceSize): {
  instance: InstanceSize
  preset?: string
} {
  if (typeof value === 'string') {
    const preset = CONTAINER_INSTANCE_PRESETS[value]
    if (!preset) return invalid('instance')
    return { instance: { ...preset }, preset: value }
  }
  return { instance: { ...value } }
}

type SpecDraft = Omit<ContainerSpec, 'image'> & { image: string }

/** Port names with `protocol: 'http'` (routable, HTTP-probeable). */
export function httpPortNames(spec: Pick<ContainerSpec, 'ports'>): Set<string> {
  return new Set(spec.ports.filter((p) => p.protocol === 'http').map((p) => p.name))
}

/** Advisory note on a create response. It never blocks or changes the create. */
export interface ContainerWarning {
  code: string
  message: string
}

export const CONTAINER_NO_HOSTNAME_WARNING = 'container_no_hostname'

/**
 * A create with an HTTP port but no claimed hostname leaves an ACTIVE
 * deployment that no route can reach. The create still succeeds — the caller
 * may attach a custom domain afterwards through `POST .../domains` — but the
 * response must say so instead of leaving the caller to notice an empty
 * `hostnames` list. A container without an HTTP port is internal by design and
 * is not warned about.
 */
export function createWarnings(
  spec: Pick<ContainerSpec, 'ports'>,
  assignedHostnames: number
): ContainerWarning[] {
  if (assignedHostnames > 0 || !spec.ports.some((port) => port.protocol === 'http')) return []
  return [
    {
      code: CONTAINER_NO_HOSTNAME_WARNING,
      message:
        'no hostname assigned: the container has an http port but claimed no hostname, ' +
        'so no route reaches it. Set autoDomain or domains on create, or attach a custom domain with POST .../domains.',
    },
  ]
}

/** Port names with `protocol: 'tcp'` (raw TCP, may be exposed publicly). */
export function tcpPortNames(spec: Pick<ContainerSpec, 'ports'>): Set<string> {
  return new Set(spec.ports.filter((p) => p.protocol === 'tcp').map((p) => p.name))
}

/**
 * Cross-field validation of a fully-merged spec. `secretNames` are the
 * container's secret keys (they share the env namespace with vars).
 */
export function assertContainerSpec(spec: SpecDraft, secretNames: Iterable<string>): void {
  if (!validContainerImageDigestRef(spec.image)) invalid('image must resolve to a digest')
  const ports = new Set<string>()
  for (const p of spec.ports) {
    if (ports.has(p.name)) invalid(`duplicate port name '${p.name}'`)
    ports.add(p.name)
  }
  const containerPorts = new Set(spec.ports.map((p) => p.containerPort))
  if (containerPorts.size !== spec.ports.length) invalid('duplicate containerPort')
  if (spec.healthCheck) {
    if (!ports.has(spec.healthCheck.portName)) invalid('healthCheck.portName')
    if (
      spec.healthCheck.kind === 'http' &&
      !spec.ports.some((p) => p.name === spec.healthCheck?.portName && p.protocol === 'http')
    )
      invalid('healthCheck.portName must name an http port for http checks')
    if (spec.healthCheck.kind === 'tcp' && spec.healthCheck.path !== undefined)
      invalid('healthCheck.path is only valid for http checks')
    if (
      spec.healthCheck.kind === 'http' &&
      spec.healthCheck.path !== undefined &&
      !validContainerHealthCheckPath(spec.healthCheck.path)
    )
      invalid('healthCheck.path must have exactly one leading slash')
  }
  const env = new Set<string>()
  for (const e of spec.env) {
    if (env.has(e.name)) invalid(`duplicate env '${e.name}'`)
    env.add(e.name)
  }
  for (const name of secretNames) if (env.has(name)) invalid(`'${name}' is both a var and a secret`)
  if (env.size + [...secretNames].length > OF_MAX_CONTAINER_ENV) invalid('too many env entries')
  const volumes = new Set<string>()
  const mounts = new Set<string>()
  for (const v of spec.volumes) {
    if (volumes.has(v.name)) invalid(`duplicate volume '${v.name}'`)
    if (mounts.has(v.mountPath)) invalid(`duplicate mountPath '${v.mountPath}'`)
    volumes.add(v.name)
    mounts.add(v.mountPath)
  }
  if (spec.volumes.length > 0 && spec.replicas !== 1)
    invalid('replicas must be 1 when volumes are attached')
  if (
    spec.stopTimeoutSecs !== undefined &&
    (!Number.isInteger(spec.stopTimeoutSecs) ||
      spec.stopTimeoutSecs < 1 ||
      spec.stopTimeoutSecs > 3600)
  )
    invalid('stopTimeoutSecs must be between 1 and 3600')
  if (!validContainerInstanceSize(spec.instance)) invalid('instance')
}

/** Build the canonical spec from a create body (image already resolved). */
export function specFromCreate(body: CreateContainerInput, resolvedImage: string): ContainerSpec {
  const { instance: size, preset } = resolveInstance(body.instance)
  return canonical({
    image: resolvedImage,
    imageRef: body.image,
    imageCredentialRef: body.imageCredentialRef ?? undefined,
    command: body.command ?? undefined,
    args: body.args ?? undefined,
    env: body.env ?? [],
    ports: body.ports.map((p) => ({
      name: p.name,
      containerPort: p.containerPort,
      protocol: p.protocol ?? 'http',
    })),
    instance: size,
    instancePreset: preset,
    replicas: body.replicas ?? 1,
    healthCheck: body.healthCheck ? withHealthDefaults(body.healthCheck) : undefined,
    volumes: (body.volumes ?? []).map((v) => ({
      name: v.name,
      mountPath: v.mountPath,
      readOnly: v.readOnly === true,
      sizeGb: v.sizeGb,
    })),
    restartPolicy: body.restartPolicy ?? 'always',
    stopTimeoutSecs: body.stopTimeoutSecs ?? undefined,
    readonlyRootfs: body.readonlyRootfs === true ? true : undefined,
  })
}

/** Merge a PATCH onto the active spec. `resolvedImage` is set iff
 * `patch.image` was supplied. */
export function specFromPatch(
  base: ContainerSpec,
  patch: PatchContainerInput,
  resolvedImage?: string
): ContainerSpec {
  const next: ContainerSpec = { ...base }
  if (patch.image !== undefined && resolvedImage) {
    next.image = resolvedImage
    next.imageRef = patch.image
  }
  if (patch.imageCredentialRef !== undefined)
    next.imageCredentialRef = patch.imageCredentialRef ?? undefined
  if (patch.command !== undefined) next.command = patch.command ?? undefined
  if (patch.args !== undefined) next.args = patch.args ?? undefined
  if (patch.env !== undefined) next.env = patch.env
  if (patch.ports !== undefined)
    next.ports = patch.ports.map((p) => ({
      name: p.name,
      containerPort: p.containerPort,
      protocol: p.protocol ?? 'http',
    }))
  if (patch.instance !== undefined) {
    const { instance: size, preset } = resolveInstance(patch.instance)
    next.instance = size
    next.instancePreset = preset
  }
  if (patch.replicas !== undefined) next.replicas = patch.replicas
  if (patch.healthCheck !== undefined)
    next.healthCheck = patch.healthCheck ? withHealthDefaults(patch.healthCheck) : undefined
  if (patch.restartPolicy !== undefined) next.restartPolicy = patch.restartPolicy
  if (patch.stopTimeoutSecs !== undefined) next.stopTimeoutSecs = patch.stopTimeoutSecs ?? undefined
  if (patch.readonlyRootfs !== undefined)
    next.readonlyRootfs = patch.readonlyRootfs ? true : undefined
  return canonical(next)
}

function withHealthDefaults(h: z.infer<typeof healthCheck>): ContainerHealthCheckSpec {
  return {
    kind: h.kind,
    portName: h.portName,
    ...(h.kind === 'http' ? { path: h.path ?? '/' } : {}),
    intervalSecs: h.intervalSecs ?? 10,
    timeoutSecs: h.timeoutSecs ?? 5,
    retries: h.retries ?? 3,
    startPeriodSecs: h.startPeriodSecs ?? 10,
  }
}

/** Drop undefined keys so the stored jsonb is stable. */
function canonical(spec: ContainerSpec): ContainerSpec {
  return JSON.parse(JSON.stringify(spec)) as ContainerSpec
}

/** Public projection of a stored spec. */
export function publicSpec(spec: ContainerSpec) {
  return {
    image: spec.imageRef ?? spec.image,
    imageDigest: spec.image,
    ...(spec.imageCredentialRef ? { imageCredentialRef: spec.imageCredentialRef } : {}),
    ...(spec.command ? { command: spec.command } : {}),
    ...(spec.args ? { args: spec.args } : {}),
    env: spec.env,
    ports: spec.ports,
    instance: spec.instancePreset ?? spec.instance,
    instanceSize: spec.instance,
    replicas: spec.replicas,
    ...(spec.healthCheck ? { healthCheck: spec.healthCheck } : {}),
    volumes: spec.volumes,
    restartPolicy: spec.restartPolicy,
    ...(spec.stopTimeoutSecs !== undefined ? { stopTimeoutSecs: spec.stopTimeoutSecs } : {}),
    readonlyRootfs: spec.readonlyRootfs === true,
  }
}
