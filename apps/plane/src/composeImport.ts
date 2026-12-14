/**
 * Compose import: fold a `docker-compose.yml` into the strict standalone
 * container spec. The cell never executes compose; it receives the same
 * signed `StandaloneContainerDesired` it already understands, so this module
 * is only a compile step.
 *
 * Two rules shape the whole file:
 *
 * 1. Every compose key that the platform cannot express becomes a blocking
 *    issue. Nothing is silently dropped.
 * 2. Values of unsupported features (build contexts, secrets, env files,
 *    host paths) are never copied into an issue or an API response. Reviewers
 *    only see what is safe to show; the authored compose text itself is not
 *    echoed back.
 */
import {
  CONTAINER_ENV_NAME_RE,
  OF_MAX_CONTAINER_ENV,
  OF_MAX_CONTAINER_ENV_VALUE_BYTES,
  OF_MAX_CONTAINER_PORTS,
  OF_MAX_CONTAINER_REPLICAS,
  OF_MAX_CONTAINER_VOLUMES,
  validContainerMountPath,
} from 'openflare-control'
import { parse as parseYaml } from 'yaml'
import type { CreateContainerInput } from './containerSpec.js'

/** Host binds are only accepted below this root; everything becomes a
 * managed volume. The path itself is never mounted inside the container. */
export const COMPOSE_ALLOWED_BIND_ROOT = '/srv/openflare/compose'

/** Compose has no volume-size syntax. A named volume starts at 1 GB and the
 * user can grow it from the volume page. */
export const COMPOSE_DEFAULT_VOLUME_GB = 1

/**
 * Caps Docker grants every container by default. `cap_add` for one of these
 * is a no-op, so it is accepted and dropped; anything else is rejected
 * because the container spec cannot grant additional capabilities.
 */
export const COMPOSE_DEFAULT_CAPS: ReadonlySet<string> = new Set([
  'AUDIT_WRITE',
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'FSETID',
  'KILL',
  'MKNOD',
  'NET_BIND_SERVICE',
  'NET_RAW',
  'SETFCAP',
  'SETGID',
  'SETPCAP',
  'SETUID',
  'SYS_CHROOT',
])

/** Env names that are treated as write-only secrets instead of plain vars. */
const SECRET_NAME_RE =
  /(?:PASSWORD|PASSWD|SECRET|TOKEN|PRIVATE|CREDENTIAL|API_KEY|ACCESS_KEY|_KEY$)/i

export type ComposeIssueSeverity = 'error' | 'warning'

export interface ComposeIssue {
  severity: ComposeIssueSeverity
  code: string
  /** Compose service key, when the issue belongs to one service. */
  service?: string
  /** Location in the authored document, e.g. `services.web.ports[0]`. */
  path: string
  /** Human-readable explanation. Never contains unsupported values. */
  message: string
}

export interface ComposeEnvVar {
  name: string
  value: string
}

export interface ComposePort {
  /** Container spec port name (`tcp-8080`), unique within the service. */
  name: string
  target: number
  protocol: 'tcp'
  /** Host port from compose. The platform allocates its own host port. */
  published: number | null
  /** Host IP from compose. Not honoured by the platform. */
  hostIp: string | null
  /** Compose publish mode. */
  mode: 'ingress' | 'host'
}

export interface ComposeVolume {
  /** Managed volume name. */
  name: string
  /** Always a managed volume on the cell. */
  type: 'volume'
  source: 'named' | 'anonymous' | 'bind'
  target: string
  readOnly: boolean
  sizeGb: number
}

export interface ComposeHealthcheck {
  /** Normalized compose test: `CMD` argv or `CMD-SHELL` script. */
  test: string[]
  intervalSecs: number
  timeoutSecs: number
  retries: number
  startPeriodSecs: number
}

export interface ComposeService {
  /** Container name on the platform (normalized service key). */
  name: string
  /** Original compose service key. */
  composeName: string
  image: string
  command?: string[]
  args?: string[]
  env: ComposeEnvVar[]
  /** Env names whose values are write-only on the platform. */
  secretNames: string[]
  ports: ComposePort[]
  volumes: ComposeVolume[]
  dependsOn: { service: string; condition: string }[]
  healthcheck?: ComposeHealthcheck
  restartPolicy: 'always' | 'onFailure'
  replicas: number
  readonlyRootfs: boolean
  networkMode: string | null
  pid: string | null
}

/** Alias matching the issue's vocabulary. */
export type ServiceSpec = ComposeService

export interface ComposeFoldResult {
  /** Top-level compose `name`, normalized to a project slug. */
  name: string | null
  services: ComposeService[]
  issues: ComposeIssue[]
  skipNames: string[]
}

interface Ctx {
  issues: ComposeIssue[]
  service?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isExtension = (key: string) => key.startsWith('x-')

function report(
  ctx: Ctx,
  severity: ComposeIssueSeverity,
  code: string,
  path: string,
  message: string
): void {
  ctx.issues.push({
    severity,
    code,
    ...(ctx.service ? { service: ctx.service } : {}),
    path,
    message,
  })
}

const error = (ctx: Ctx, code: string, path: string, message: string) =>
  report(ctx, 'error', code, path, message)
const warn = (ctx: Ctx, code: string, path: string, message: string) =>
  report(ctx, 'warning', code, path, message)

function scalar(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

/** Reject unknown keys on a compose sub-object instead of dropping them. */
function checkKeys(
  ctx: Ctx,
  path: string,
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>
): void {
  for (const key of Object.keys(raw))
    if (!isExtension(key) && !allowed.has(key))
      error(ctx, 'compose_key_unknown', `${path}.${key}`, `Unknown compose key '${key}'.`)
}

/** Split a shell-form command the way compose does for `command:`/`entrypoint:`. */
export function splitCommand(value: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  let started = false
  for (const ch of value) {
    if (escaped) {
      current += ch
      escaped = false
      started = true
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      started = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (/\s/.test(ch)) {
      if (started) {
        out.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += ch
    started = true
  }
  if (escaped) current += '\\'
  if (started) out.push(current)
  return out
}

/** Compose duration (`500ms`, `10s`, `1m30s`, `2h`) to whole seconds. */
export function composeDuration(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value / 1000
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  const units: Record<string, number> = { ns: 1e-9, us: 1e-6, ms: 1e-3, s: 1, m: 60, h: 3600 }
  const re = /([0-9]+(?:\.[0-9]+)?)(ns|us|ms|s|m|h)/g
  let total = 0
  let consumed = 0
  for (const match of text.matchAll(re)) {
    if (match.index !== consumed) return null
    total += Number(match[1]) * (units[match[2]!] ?? 0)
    consumed += match[0].length
  }
  if (consumed !== text.length) return null
  return total
}

function positiveInt(value: unknown, min: number, max: number): number | null {
  const numeric =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (!Number.isInteger(numeric) || numeric < min || numeric > max) return null
  return numeric
}

function slug(value: string, max: number): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '')
  return normalized
}

class Entries {
  private readonly used = new Set<string>()
  private readonly nextSuffix = new Map<string, number>()

  constructor(private readonly suffix: (n: number) => string) {}

  take(base: string): string {
    const clean = base || 'item'
    if (!this.used.has(clean)) {
      this.used.add(clean)
      return clean
    }
    let n = this.nextSuffix.get(clean) ?? 2
    for (;;) {
      const candidate = `${clean}${this.suffix(n)}`
      n += 1
      if (!this.used.has(candidate)) {
        this.used.add(candidate)
        this.nextSuffix.set(clean, n)
        return candidate
      }
    }
  }
}

function parseEnv(ctx: Ctx, path: string, raw: unknown): ComposeEnvVar[] {
  // Dedupe through a Map: delete+set moves a repeated name to the end, which
  // is exactly the old findIndex+splice+push ordering, but every operation is
  // O(1). The unique count never shrinks while parsing, so the moment it
  // would cross OF_MAX_CONTAINER_ENV the final count is known to violate the
  // cap and the remaining entries can be skipped — a 512 KiB body can no
  // longer force quadratic scan work before the limit applies.
  const values = new Map<string, string>()
  /** Returns false once the cap is exceeded and parsing must stop. */
  const push = (name: string, value: string): boolean => {
    if (!CONTAINER_ENV_NAME_RE.test(name)) {
      error(ctx, 'compose_env_name_invalid', path, `Environment name is not a valid variable name.`)
      return true
    }
    if (Buffer.byteLength(value) > OF_MAX_CONTAINER_ENV_VALUE_BYTES) {
      error(ctx, 'compose_env_value_too_large', path, `Environment value is too large.`)
      return true
    }
    if (values.has(name)) {
      warn(
        ctx,
        'compose_env_duplicate',
        path,
        `Environment name '${name}' is set twice; the last value wins.`
      )
      values.delete(name)
    } else if (values.size >= OF_MAX_CONTAINER_ENV) {
      error(
        ctx,
        'compose_env_too_many',
        path,
        `At most ${OF_MAX_CONTAINER_ENV} environment entries are supported.`
      )
      return false
    }
    values.set(name, value)
    return true
  }
  const out = () => [...values].map(([name, value]) => ({ name, value }))
  if (raw === undefined || raw === null) return out()
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const text = scalar(entry)
      if (text === null) {
        error(ctx, 'compose_env_entry_invalid', path, 'Environment entry must be a string.')
        continue
      }
      const eq = text.indexOf('=')
      if (eq < 0) {
        error(
          ctx,
          'compose_env_passthrough_unsupported',
          path,
          `Environment entry '${text}' reads the host environment; host values are not available during import.`
        )
        continue
      }
      if (!push(text.slice(0, eq), text.slice(eq + 1))) break
    }
    return out()
  }
  if (isRecord(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      const text = scalar(value)
      if (text === null) {
        error(ctx, 'compose_env_entry_invalid', path, `Environment '${name}' must be a string.`)
        continue
      }
      if (!push(name, text)) break
    }
    return out()
  }
  error(ctx, 'compose_env_invalid', path, 'environment must be a list or a mapping.')
  return out()
}

interface PortParts {
  hostIp: string | null
  published: number | null
  target: number
}

function parseShortPort(value: string): PortParts | null | 'udp' {
  let text = value.trim()
  if (!text) return null
  if (/\/udp$/i.test(text)) return 'udp'
  text = text.replace(/\/tcp$/i, '')
  // Bracketed IPv6 host addresses contain colons; replace them with a marker
  // so the surrounding colon split stays unambiguous.
  const brackets: string[] = []
  text = text.replace(/\[([^\]]*)\]/g, (_match, address: string) => {
    brackets.push(address)
    return `\uE000${brackets.length - 1}\uE000`
  })
  const parts = text.split(':')
  const restore = (part: string) =>
    part.replace(/\uE000(\d+)\uE000/g, (_m, index: string) => brackets[Number(index)] ?? '')
  if (parts.length > 3) return null
  const targetText = restore(parts[parts.length - 1]!)
  const hostIp = parts.length === 3 ? restore(parts[0]!) : null
  const publishedText = parts.length >= 2 ? restore(parts[1]!) : null
  if (/[-/]/.test(targetText) || (publishedText !== null && /[-/]/.test(publishedText))) return null
  const target = positiveInt(targetText, 1, 65_535)
  if (target === null) return null
  const published = publishedText === null ? null : positiveInt(publishedText, 1, 65_535)
  if (publishedText !== null && published === null) return null
  return { hostIp: hostIp && hostIp.length > 0 ? hostIp : null, published, target }
}

interface ParsedService {
  service: ComposeService
  profiles: string[]
}

function parseService(
  ctx: Ctx,
  composeName: string,
  raw: unknown,
  global: { namedVolumes: Set<string> }
): ParsedService | null {
  ctx.service = composeName
  if (!isRecord(raw)) {
    error(ctx, 'compose_service_invalid', `services.${composeName}`, 'Service must be a mapping.')
    return null
  }
  const name = slug(composeName, 63)
  if (!name) {
    error(
      ctx,
      'compose_service_name_invalid',
      `services.${composeName}`,
      'Service name cannot be normalized to a container name.'
    )
    return null
  }
  if (name !== composeName)
    warn(
      ctx,
      'compose_service_name_normalized',
      `services.${composeName}`,
      `Service name is normalized to '${name}' for the platform.`
    )

  const profilesRaw = raw.profiles
  const profiles: string[] = []
  if (profilesRaw !== undefined) {
    if (!Array.isArray(profilesRaw) || profilesRaw.some((p) => typeof p !== 'string')) {
      error(
        ctx,
        'compose_profiles_invalid',
        `services.${composeName}.profiles`,
        'profiles must be a list of names.'
      )
    } else {
      profiles.push(...profilesRaw)
    }
  }

  const imageRaw = raw.image
  const image = scalar(imageRaw)
  if (raw.build !== undefined) {
    error(
      ctx,
      'compose_build_unsupported',
      `services.${composeName}.build`,
      'build is not supported by compose import; import a prebuilt image instead (value redacted).'
    )
  }
  if (!image || image.trim() === '')
    error(
      ctx,
      'compose_image_missing',
      `services.${composeName}.image`,
      'Service needs an image (build is not supported).'
    )

  const command = parseArgv(ctx, `services.${composeName}.command`, raw.command, 'command')
  const entrypoint = parseArgv(
    ctx,
    `services.${composeName}.entrypoint`,
    raw.entrypoint,
    'entrypoint'
  )

  const env = parseEnv(ctx, `services.${composeName}.environment`, raw.environment)
  if (raw.env_file !== undefined)
    error(
      ctx,
      'compose_env_file_unsupported',
      `services.${composeName}.env_file`,
      'env_file is not supported: the plane cannot read files from the compose host (value redacted).'
    )
  const secretNames = env.filter((e) => SECRET_NAME_RE.test(e.name)).map((e) => e.name)

  const ports = parsePorts(ctx, `services.${composeName}`, raw.ports, raw.expose)
  const volumes = parseVolumes(ctx, `services.${composeName}`, raw.volumes, global.namedVolumes)

  const dependsOn = parseDependsOn(ctx, `services.${composeName}.depends_on`, raw.depends_on)
  const healthcheck = parseHealthcheck(ctx, `services.${composeName}.healthcheck`, raw.healthcheck)

  validateDeploy(ctx, `services.${composeName}.deploy`, raw.deploy)
  const restartPolicy = parseRestart(ctx, `services.${composeName}`, raw.restart, raw.deploy)
  const replicas = parseReplicas(ctx, `services.${composeName}`, raw.deploy, raw.scale)
  if (replicas !== null && volumes.length > 0 && replicas !== 1)
    error(
      ctx,
      'compose_replicas_with_volumes',
      `services.${composeName}`,
      'A service with volumes must run exactly one replica.'
    )

  let readonlyRootfs = false
  if (raw.read_only !== undefined) {
    if (typeof raw.read_only !== 'boolean')
      error(
        ctx,
        'compose_read_only_invalid',
        `services.${composeName}.read_only`,
        'read_only must be a boolean.'
      )
    else readonlyRootfs = raw.read_only
  }

  if (raw.privileged === true)
    error(
      ctx,
      'compose_privileged_rejected',
      `services.${composeName}.privileged`,
      'privileged containers are not allowed.'
    )
  else if (raw.privileged !== undefined && typeof raw.privileged !== 'boolean')
    error(
      ctx,
      'compose_privileged_invalid',
      `services.${composeName}.privileged`,
      'privileged must be a boolean.'
    )

  if (raw.cap_add !== undefined) {
    if (!Array.isArray(raw.cap_add) || raw.cap_add.some((c) => typeof c !== 'string'))
      error(
        ctx,
        'compose_cap_add_invalid',
        `services.${composeName}.cap_add`,
        'cap_add must be a list of capability names.'
      )
    else {
      for (const entry of raw.cap_add as string[]) {
        const cap = entry.toUpperCase().replace(/^CAP_/, '')
        if (!COMPOSE_DEFAULT_CAPS.has(cap))
          error(
            ctx,
            'compose_cap_add_rejected',
            `services.${composeName}.cap_add`,
            `Capability '${cap}' is outside the default set the platform grants.`
          )
      }
    }
  }
  if (raw.cap_drop !== undefined)
    error(
      ctx,
      'compose_cap_drop_unsupported',
      `services.${composeName}.cap_drop`,
      'cap_drop cannot be expressed by the container spec; the platform uses a fixed capability set.'
    )
  if (raw.devices !== undefined && (!Array.isArray(raw.devices) || raw.devices.length > 0))
    error(
      ctx,
      'compose_devices_rejected',
      `services.${composeName}.devices`,
      'device passthrough is not allowed (value redacted).'
    )

  const networkMode = parseMode(
    ctx,
    `services.${composeName}.network_mode`,
    raw.network_mode,
    'network_mode'
  )
  const pid = parseMode(ctx, `services.${composeName}.pid`, raw.pid, 'pid')
  if (raw.ipc !== undefined && lower(raw.ipc) === 'host')
    error(
      ctx,
      'compose_ipc_host_rejected',
      `services.${composeName}.ipc`,
      'ipc: host is not allowed.'
    )
  else if (raw.ipc !== undefined && !['none', 'shareable', 'private'].includes(lower(raw.ipc))) {
    const value = lower(raw.ipc)
    if (value.startsWith('service:'))
      warn(
        ctx,
        'compose_ipc_approximated',
        `services.${composeName}.ipc`,
        'ipc service sharing is approximated by the shared environment network.'
      )
    else
      error(
        ctx,
        'compose_ipc_unsupported',
        `services.${composeName}.ipc`,
        'ipc mode is not supported.'
      )
  } else if (raw.ipc !== undefined)
    warn(
      ctx,
      'compose_ipc_ignored',
      `services.${composeName}.ipc`,
      'ipc mode is fixed by the platform.'
    )
  if (raw.userns_mode !== undefined) {
    if (lower(raw.userns_mode) === 'host')
      error(
        ctx,
        'compose_userns_host_rejected',
        `services.${composeName}.userns_mode`,
        'userns_mode: host is not allowed.'
      )
    else if (lower(raw.userns_mode) !== 'none')
      error(
        ctx,
        'compose_userns_unsupported',
        `services.${composeName}.userns_mode`,
        'userns_mode is not supported.'
      )
    else
      warn(
        ctx,
        'compose_userns_none',
        `services.${composeName}.userns_mode`,
        'userns_mode: none matches the platform default.'
      )
  }

  if (raw.secrets !== undefined && (!Array.isArray(raw.secrets) || raw.secrets.length > 0))
    error(
      ctx,
      'compose_secrets_unsupported',
      `services.${composeName}.secrets`,
      'compose secrets are not supported: they come from host files the plane cannot read (values redacted).'
    )
  if (raw.configs !== undefined && (!Array.isArray(raw.configs) || raw.configs.length > 0))
    error(
      ctx,
      'compose_configs_unsupported',
      `services.${composeName}.configs`,
      'compose configs are not supported: they come from host files the plane cannot read (values redacted).'
    )

  for (const [key, reason, severity] of knownServiceKeyIssues(raw)) {
    if (severity === 'error')
      error(ctx, 'compose_key_unsupported', `services.${composeName}.${key}`, reason)
    else warn(ctx, 'compose_key_ignored', `services.${composeName}.${key}`, reason)
  }
  for (const key of Object.keys(raw))
    if (!isExtension(key) && !SUPPORTED_OR_HANDLED.has(key))
      error(
        ctx,
        'compose_key_unknown',
        `services.${composeName}.${key}`,
        `Unknown compose service key '${key}'.`
      )

  if (!ports.length)
    error(
      ctx,
      'compose_service_no_ports',
      `services.${composeName}`,
      'Service needs at least one expose or ports entry so the platform can represent it.'
    )
  if (ports.length > OF_MAX_CONTAINER_PORTS)
    error(
      ctx,
      'compose_ports_too_many',
      `services.${composeName}.ports`,
      `At most ${OF_MAX_CONTAINER_PORTS} ports are supported.`
    )

  if (healthcheck?.enabled && ports.length > 0)
    warn(
      ctx,
      'compose_healthcheck_tcp_approximation',
      `services.${composeName}.healthcheck`,
      'Command health checks are approximated by a TCP probe on the first port.'
    )

  const service: ComposeService = {
    name,
    composeName,
    image: image ?? '',
    ...(entrypoint ? { command: entrypoint } : {}),
    ...(command ? { args: command } : {}),
    env,
    secretNames,
    ports,
    volumes,
    dependsOn,
    ...(healthcheck?.enabled ? { healthcheck: healthcheck.spec } : {}),
    restartPolicy: restartPolicy ?? 'always',
    replicas: replicas ?? 1,
    readonlyRootfs,
    networkMode,
    pid,
  }
  return { service, profiles }
}

function lower(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function parseArgv(ctx: Ctx, path: string, raw: unknown, label: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const parts = splitCommand(raw)
    if (!parts.length) return undefined
    warn(
      ctx,
      'compose_argv_shell_split',
      path,
      `Shell-form ${label} is split into an argument list.`
    )
    return parts
  }
  if (Array.isArray(raw)) {
    const out: string[] = []
    for (const item of raw) {
      const text = scalar(item)
      if (text === null) {
        error(ctx, 'compose_argv_invalid', path, `${label} entries must be strings.`)
        continue
      }
      out.push(text)
    }
    return out.length ? out : undefined
  }
  error(ctx, 'compose_argv_invalid', path, `${label} must be a string or a list.`)
  return undefined
}

function parsePorts(ctx: Ctx, prefix: string, raw: unknown, exposeRaw: unknown): ComposePort[] {
  const out: ComposePort[] = []
  const names = new Entries((n) => `-${n}`)
  const targets = new Set<string>()
  const add = (
    target: number,
    published: number | null,
    hostIp: string | null,
    mode: 'ingress' | 'host',
    path: string,
    duplicate: 'error' | 'skip' = 'error'
  ) => {
    const key = `${target}/tcp`
    if (targets.has(key)) {
      if (duplicate === 'skip') return
      error(ctx, 'compose_port_duplicate', path, `Container port ${target}/tcp is declared twice.`)
      return
    }
    targets.add(key)
    out.push({
      name: names.take(`tcp-${target}`),
      target,
      protocol: 'tcp',
      published,
      hostIp,
      mode,
    })
  }
  if (raw !== undefined && raw !== null) {
    if (!Array.isArray(raw))
      error(ctx, 'compose_ports_invalid', `${prefix}.ports`, 'ports must be a list.')
    else {
      raw.forEach((entry, index) => {
        const path = `${prefix}.ports[${index}]`
        if (typeof entry === 'string' || typeof entry === 'number') {
          const parsed = parseShortPort(String(entry))
          if (parsed === 'udp') {
            error(ctx, 'compose_udp_port_rejected', path, 'UDP ports are not supported.')
            return
          }
          if (!parsed) {
            error(
              ctx,
              'compose_port_invalid',
              path,
              'Port must be a single port in short or long syntax (ranges are not supported).'
            )
            return
          }
          if (parsed.hostIp)
            warn(
              ctx,
              'compose_port_host_ip_ignored',
              path,
              'The host IP in this port binding is not honoured; the platform allocates the address.'
            )
          if (parsed.published !== null)
            warn(
              ctx,
              'compose_port_published_ignored',
              path,
              'The published host port is not honoured; expose it later through public TCP access.'
            )
          add(parsed.target, parsed.published, parsed.hostIp, 'ingress', path)
          return
        }
        if (isRecord(entry)) {
          checkKeys(
            ctx,
            path,
            entry,
            new Set(['target', 'published', 'host_ip', 'protocol', 'mode', 'name', 'app_protocol'])
          )
          if (entry.name !== undefined)
            warn(
              ctx,
              'compose_port_name_ignored',
              path,
              'Port names are generated by the platform; the compose port name is ignored.'
            )
          if (entry.app_protocol !== undefined)
            error(
              ctx,
              'compose_port_app_protocol_unsupported',
              path,
              'ports.app_protocol is not represented by the platform.'
            )
          const target = positiveInt(entry.target, 1, 65_535)
          if (target === null) {
            error(ctx, 'compose_port_invalid', path, 'ports.target must be a single port.')
            return
          }
          if (lower(entry.protocol) === 'udp') {
            error(ctx, 'compose_udp_port_rejected', path, 'UDP ports are not supported.')
            return
          }
          if (entry.protocol !== undefined && lower(entry.protocol) !== 'tcp') {
            error(ctx, 'compose_port_protocol_invalid', path, 'Only tcp ports are supported.')
            return
          }
          const published =
            entry.published === undefined ? null : positiveInt(entry.published, 1, 65_535)
          if (entry.published !== undefined && published === null) {
            error(ctx, 'compose_port_invalid', path, 'ports.published must be a single port.')
            return
          }
          const hostIp = scalar(entry.host_ip)
          const mode = lower(entry.mode)
          if (mode !== '' && mode !== 'ingress' && mode !== 'host') {
            error(ctx, 'compose_port_mode_invalid', path, 'ports.mode must be ingress or host.')
            return
          }
          if (hostIp)
            warn(
              ctx,
              'compose_port_host_ip_ignored',
              path,
              'The host IP in this port binding is not honoured; the platform allocates the address.'
            )
          if (mode === 'host')
            warn(
              ctx,
              'compose_port_mode_host',
              path,
              'Host publish mode is approximated by ingress routing.'
            )
          if (published !== null)
            warn(
              ctx,
              'compose_port_published_ignored',
              path,
              'The published host port is not honoured; expose it later through public TCP access.'
            )
          add(target, published, hostIp ?? null, mode === 'host' ? 'host' : 'ingress', path)
          return
        }
        error(ctx, 'compose_port_invalid', path, 'Port entry must be a string or a mapping.')
      })
    }
  }

  if (exposeRaw !== undefined && exposeRaw !== null) {
    if (!Array.isArray(exposeRaw))
      error(ctx, 'compose_expose_invalid', `${prefix}.expose`, 'expose must be a list.')
    else {
      exposeRaw.forEach((entry, index) => {
        const path = `${prefix}.expose[${index}]`
        const text = scalar(entry)
        if (text === null) {
          error(ctx, 'compose_expose_invalid', path, 'expose entries must be strings.')
          return
        }
        const base = text.replace(/\/tcp$/i, '')
        if (/\/udp$/i.test(text)) {
          error(ctx, 'compose_udp_port_rejected', path, 'UDP ports are not supported.')
          return
        }
        const target = positiveInt(base, 1, 65_535)
        if (target === null) {
          error(ctx, 'compose_expose_invalid', path, 'expose must name a single port.')
          return
        }
        add(target, null, null, 'ingress', path, 'skip')
      })
    }
  }
  if (out.length)
    warn(
      ctx,
      'compose_ports_raw_tcp',
      `${prefix}.ports`,
      'Compose ports become raw TCP ports. Add an HTTP domain from the app page to serve HTTP.'
    )
  return out
}

function parseVolumes(
  ctx: Ctx,
  prefix: string,
  raw: unknown,
  _namedVolumes: Set<string>
): ComposeVolume[] {
  const out: ComposeVolume[] = []
  // Mount targets are tracked in a Set so the duplicate check stays O(1),
  // and the count cap is enforced the moment it is crossed: out never
  // shrinks while parsing, so the final length is already known to violate
  // OF_MAX_CONTAINER_VOLUMES and the remaining entries can be skipped
  // instead of doing quadratic scan work first.
  const targets = new Set<string>()
  const names = new Entries((n) => `-${n}`)
  if (raw === undefined || raw === null) return out
  if (!Array.isArray(raw)) {
    error(ctx, 'compose_volumes_invalid', `${prefix}.volumes`, 'volumes must be a list.')
    return out
  }
  let volumesOverflowing = false
  for (const [index, entry] of raw.entries()) {
    if (volumesOverflowing) break
    const path = `${prefix}.volumes[${index}]`
    let source = ''
    let target = ''
    let readOnly = false
    let longType = 'volume'

    if (typeof entry === 'string') {
      const parts = entry.split(':')
      if (parts.length === 1) {
        target = parts[0]!
      } else if (parts.length >= 2) {
        source = parts[0]!
        target = parts[1]!
        // Short syntax: a source that names a filesystem path is a bind
        // mount; anything else is a named volume.
        if (/^(?:\.{0,2}\/|\.{1,2}$|~|[A-Za-z]:[\\/])/.test(source)) longType = 'bind'
        for (const mode of parts
          .slice(2)
          .flatMap((part) => part.split(','))
          .filter(Boolean)) {
          if (mode === 'ro') readOnly = true
          else if (
            mode === 'rw' ||
            mode === 'nocopy' ||
            mode === 'cached' ||
            mode === 'delegated' ||
            mode === 'consistent' ||
            mode === 'z' ||
            mode === 'Z'
          )
            warn(
              ctx,
              'compose_volume_mode_ignored',
              path,
              `Volume mode '${mode}' is not represented by the platform.`
            )
          else error(ctx, 'compose_volume_mode_invalid', path, `Unknown volume mode '${mode}'.`)
        }
      }
    } else if (isRecord(entry)) {
      checkKeys(
        ctx,
        path,
        entry,
        new Set(['type', 'source', 'target', 'read_only', 'volume', 'bind', 'tmpfs', 'consistency'])
      )
      if (entry.consistency !== undefined)
        warn(
          ctx,
          'compose_volume_consistency_ignored',
          path,
          'Volume consistency is not represented by the platform.'
        )
      longType = lower(entry.type) || 'volume'
      target = scalar(entry.target) ?? ''
      source = scalar(entry.source) ?? ''
      if (typeof entry.read_only === 'boolean') readOnly = entry.read_only
      if (isRecord(entry.volume) && entry.volume.nocopy === true)
        warn(
          ctx,
          'compose_volume_nocopy_ignored',
          path,
          'volume.nocopy is not represented by the platform.'
        )
      if (isRecord(entry.bind)) {
        if (entry.bind.propagation !== undefined)
          warn(
            ctx,
            'compose_bind_propagation_ignored',
            path,
            'Bind propagation is not represented by the platform.'
          )
        if (entry.bind.selinux !== undefined)
          warn(
            ctx,
            'compose_bind_selinux_ignored',
            path,
            'SELinux bind labels are not represented by the platform.'
          )
      }
    } else {
      error(ctx, 'compose_volume_invalid', path, 'Volume entry must be a string or a mapping.')
      continue
    }

    if (!target) {
      error(ctx, 'compose_volume_target_missing', path, 'Volume needs a container target path.')
      continue
    }
    if (!validContainerMountPath(target)) {
      error(
        ctx,
        'compose_volume_target_invalid',
        path,
        'Volume target is not a valid container mount path.'
      )
      continue
    }
    if (longType === 'bind') {
      if (!source) {
        error(ctx, 'compose_bind_source_missing', path, 'Bind mount needs a host source path.')
        continue
      }
      if (!bindInsideAllowedRoot(source)) {
        error(
          ctx,
          'compose_bind_outside_allowed_root',
          path,
          `Host bind mounts are only imported below ${COMPOSE_ALLOWED_BIND_ROOT}; this path is outside it (value redacted).`
        )
        continue
      }
      source = basename(source)
      warn(
        ctx,
        'compose_bind_imported_as_volume',
        path,
        'The host bind path is imported as an empty managed volume; existing host files are not copied.'
      )
    } else if (longType !== 'volume') {
      error(
        ctx,
        'compose_volume_type_unsupported',
        path,
        `Volume type '${longType}' is not supported; only named and anonymous volumes are imported.`
      )
      continue
    }

    const isBind = longType === 'bind'
    const sourceType: ComposeVolume['source'] = !source ? 'anonymous' : isBind ? 'bind' : 'named'
    const volumeName = names.take(slug(source || 'data', 31) || 'data')
    if (targets.has(target)) {
      error(
        ctx,
        'compose_volume_duplicate_target',
        path,
        'Two volumes mount at the same container path.'
      )
      continue
    }
    targets.add(target)
    out.push({
      name: volumeName,
      type: 'volume',
      source: sourceType,
      target,
      readOnly,
      sizeGb: COMPOSE_DEFAULT_VOLUME_GB,
    })
    if (out.length > OF_MAX_CONTAINER_VOLUMES) {
      error(
        ctx,
        'compose_volumes_too_many',
        `${prefix}.volumes`,
        `At most ${OF_MAX_CONTAINER_VOLUMES} volumes are supported.`
      )
      volumesOverflowing = true
    }
  }
  if (out.length)
    warn(
      ctx,
      'compose_volume_size_default',
      `${prefix}.volumes`,
      `Managed volumes start at ${COMPOSE_DEFAULT_VOLUME_GB} GB; resize them from the volume page.`
    )
  return out
}

/** Lexically keep binds below the configured root; reject `..` escapes. */
export function bindInsideAllowedRoot(source: string): boolean {
  const normalized = source.replace(/\\/g, '/')
  if (!normalized.startsWith('/')) return false
  const parts: string[] = []
  for (const part of normalized.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!parts.length) return false
      parts.pop()
      continue
    }
    parts.push(part)
  }
  const resolved = `/${parts.join('/')}`
  return (
    resolved === COMPOSE_ALLOWED_BIND_ROOT || resolved.startsWith(`${COMPOSE_ALLOWED_BIND_ROOT}/`)
  )
}

function basename(value: string): string {
  const parts = value.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

function parseDependsOn(
  ctx: Ctx,
  path: string,
  raw: unknown
): { service: string; condition: string }[] {
  if (raw === undefined || raw === null) return []
  const out: { service: string; condition: string }[] = []
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const name = scalar(entry)
      if (!name)
        error(ctx, 'compose_depends_on_invalid', path, 'depends_on entries must be service names.')
      else out.push({ service: name, condition: 'service_started' })
    }
    return out
  }
  if (isRecord(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      if (!isRecord(value)) {
        error(ctx, 'compose_depends_on_invalid', path, `depends_on.${name} must be a mapping.`)
        continue
      }
      checkKeys(ctx, `${path}.${name}`, value, new Set(['condition', 'required', 'restart']))
      if (value.restart === true)
        warn(
          ctx,
          'compose_depends_on_restart_ignored',
          `${path}.${name}`,
          'depends_on.restart is managed by the platform reconcile loop.'
        )
      const condition = typeof value.condition === 'string' ? value.condition : 'service_started'
      if (
        !['service_started', 'service_healthy', 'service_completed_successfully'].includes(
          condition
        )
      )
        error(
          ctx,
          'compose_depends_on_condition',
          path,
          `Unknown depends_on condition '${condition}'.`
        )
      if (value.required === false)
        warn(
          ctx,
          'compose_depends_on_optional',
          path,
          'required: false is treated as a required dependency.'
        )
      out.push({ service: name, condition })
    }
    return out
  }
  error(ctx, 'compose_depends_on_invalid', path, 'depends_on must be a list or a mapping.')
  return out
}

interface HealthcheckParse {
  enabled: boolean
  spec: ComposeHealthcheck
}

function parseHealthcheck(ctx: Ctx, path: string, raw: unknown): HealthcheckParse | null {
  if (raw === undefined || raw === null) return null
  if (!isRecord(raw)) {
    error(ctx, 'compose_healthcheck_invalid', path, 'healthcheck must be a mapping.')
    return null
  }
  checkKeys(
    ctx,
    path,
    raw,
    new Set(['test', 'interval', 'timeout', 'retries', 'start_period', 'start_interval', 'disable'])
  )
  if (raw.disable === true) return { enabled: false, spec: emptyHealth() }
  let test: string[]
  if (typeof raw.test === 'string') test = ['CMD-SHELL', raw.test]
  else if (Array.isArray(raw.test)) {
    const parts: string[] = []
    for (const item of raw.test) {
      const text = scalar(item)
      if (text === null) {
        error(
          ctx,
          'compose_healthcheck_test_invalid',
          path,
          'healthcheck.test entries must be strings.'
        )
        return null
      }
      parts.push(text)
    }
    test = parts
  } else {
    error(
      ctx,
      'compose_healthcheck_test_invalid',
      path,
      'healthcheck.test must be a string or a list.'
    )
    return null
  }
  if (!test.length) {
    error(ctx, 'compose_healthcheck_test_invalid', path, 'healthcheck.test cannot be empty.')
    return null
  }
  const first = test[0]!.toUpperCase()
  if (first === 'NONE') return { enabled: false, spec: emptyHealth() }
  if (first === 'CMD' || first === 'CMD-SHELL') test = [first, ...test.slice(1)]
  else test = ['CMD', ...test]

  const duration = (value: unknown, fallback: number, field: string): number => {
    if (value === undefined) return fallback
    const seconds = composeDuration(value)
    if (seconds === null) {
      error(
        ctx,
        'compose_healthcheck_duration_invalid',
        path,
        `healthcheck.${field} is not a valid duration.`
      )
      return fallback
    }
    return Math.max(0, Math.ceil(seconds))
  }
  if (raw.start_interval !== undefined)
    warn(
      ctx,
      'compose_healthcheck_start_interval_ignored',
      path,
      'healthcheck.start_interval is not represented by the platform.'
    )
  const retries = raw.retries === undefined ? 3 : positiveInt(raw.retries, 0, 10)
  if (retries === null) {
    error(
      ctx,
      'compose_healthcheck_retries_invalid',
      path,
      'healthcheck.retries must be between 0 and 10.'
    )
  }
  return {
    enabled: true,
    spec: {
      test,
      intervalSecs: duration(raw.interval, 10, 'interval'),
      timeoutSecs: duration(raw.timeout, 5, 'timeout'),
      retries: retries ?? 3,
      startPeriodSecs: duration(raw.start_period, 10, 'start_period'),
    },
  }
}

function emptyHealth(): ComposeHealthcheck {
  return { test: [], intervalSecs: 10, timeoutSecs: 5, retries: 3, startPeriodSecs: 10 }
}

function parseRestart(
  ctx: Ctx,
  prefix: string,
  raw: unknown,
  deploy: unknown
): 'always' | 'onFailure' | null {
  let value = raw
  if (value === undefined && isRecord(deploy) && isRecord(deploy.restart_policy))
    value = deploy.restart_policy.condition
  if (value === undefined || value === null) return 'always'
  const text = lower(value)
  if (text === 'always' || text === 'any') return 'always'
  if (text === 'unless-stopped') {
    warn(
      ctx,
      'compose_restart_approximated',
      `${prefix}.restart`,
      'unless-stopped is approximated by always.'
    )
    return 'always'
  }
  if (text === 'on-failure' || text.startsWith('on-failure:')) {
    if (text.includes(':'))
      warn(
        ctx,
        'compose_restart_retries_ignored',
        `${prefix}.restart`,
        'The on-failure retry limit is not represented by the platform.'
      )
    return 'onFailure'
  }
  if (text === 'no' || text === 'none') {
    warn(
      ctx,
      'compose_restart_no_approximated',
      `${prefix}.restart`,
      'The platform always restarts a container, so restart: no is approximated by always.'
    )
    return 'always'
  }
  error(ctx, 'compose_restart_invalid', `${prefix}.restart`, 'Unknown restart policy.')
  return null
}

function parseReplicas(ctx: Ctx, prefix: string, deploy: unknown, scale: unknown): number | null {
  let value: unknown
  if (isRecord(deploy) && deploy.replicas !== undefined) value = deploy.replicas
  else if (scale !== undefined) value = scale
  if (value === undefined) return null
  const replicas = positiveInt(value, 1, OF_MAX_CONTAINER_REPLICAS)
  if (replicas === null) {
    error(
      ctx,
      'compose_replicas_invalid',
      `${prefix}.deploy.replicas`,
      `replicas must be between 1 and ${OF_MAX_CONTAINER_REPLICAS}.`
    )
    return null
  }
  return replicas
}

function parseMode(ctx: Ctx, path: string, raw: unknown, label: string): string | null {
  if (raw === undefined || raw === null) return null
  const value = lower(raw)
  if (!value) {
    error(ctx, 'compose_mode_invalid', path, `${label} must be a string.`)
    return null
  }
  if (label === 'network_mode') {
    if (value === 'host') {
      error(ctx, 'compose_network_host_rejected', path, 'network_mode: host is not allowed.')
      return null
    }
    if (value === 'none') {
      warn(
        ctx,
        'compose_network_none',
        path,
        'network_mode: none is approximated by the environment network.'
      )
      return 'none'
    }
    if (value.startsWith('service:')) {
      warn(
        ctx,
        'compose_network_service',
        path,
        'Sharing a network namespace with a sibling is approximated by the shared environment network.'
      )
      return value
    }
    error(
      ctx,
      'compose_network_mode_unsupported',
      path,
      `network_mode '${value}' is not supported.`
    )
    return null
  }
  if (value === 'host') {
    error(ctx, 'compose_pid_host_rejected', path, 'pid: host is not allowed.')
    return null
  }
  if (value === 'none' || value.startsWith('service:')) {
    if (value.startsWith('service:'))
      warn(
        ctx,
        'compose_pid_service',
        path,
        'Sharing a PID namespace with a sibling is approximated by the shared environment network.'
      )
    return value
  }
  error(ctx, 'compose_pid_unsupported', path, `pid '${value}' is not supported.`)
  return null
}

/** Service keys handled above; everything else is checked below. */
const SUPPORTED_OR_HANDLED = new Set([
  'image',
  'build',
  'command',
  'entrypoint',
  'environment',
  'env_file',
  'ports',
  'expose',
  'volumes',
  'depends_on',
  'healthcheck',
  'restart',
  'deploy',
  'scale',
  'read_only',
  'privileged',
  'cap_add',
  'cap_drop',
  'devices',
  'network_mode',
  'pid',
  'ipc',
  'userns_mode',
  'secrets',
  'configs',
  'profiles',
])

const SERVICE_KEY_ISSUES: Record<string, { reason: string; severity: 'error' | 'warning' }> = {
  container_name: {
    reason: 'The service key is used as the container name; container_name is ignored.',
    severity: 'warning',
  },
  hostname: {
    reason: 'Internal DNS uses the service name; hostname is ignored.',
    severity: 'warning',
  },
  labels: { reason: 'Labels are not represented by the container spec.', severity: 'warning' },
  logging: { reason: 'Logging drivers are fixed by the platform.', severity: 'warning' },
  stop_grace_period: {
    reason: 'Stop grace periods are fixed by the platform.',
    severity: 'warning',
  },
  stop_signal: { reason: 'Stop signals are fixed by the platform.', severity: 'warning' },
  tty: { reason: 'TTY allocation is not represented by the container spec.', severity: 'warning' },
  stdin_open: {
    reason: 'Stdin attachment is not represented by the container spec.',
    severity: 'warning',
  },
  init: {
    reason: 'init processes are not represented by the container spec.',
    severity: 'warning',
  },
  pull_policy: { reason: 'Images are resolved to a digest at deploy time.', severity: 'warning' },
  networks: {
    reason:
      'Services join the environment network; per-service compose networks are not represented.',
    severity: 'warning',
  },
  platform: {
    reason: 'The platform selects the cell architecture; platform is ignored.',
    severity: 'warning',
  },
  mem_limit: {
    reason: 'Use the container instance size instead of mem_limit.',
    severity: 'warning',
  },
  cpus: { reason: 'Use the container instance size instead of cpus.', severity: 'warning' },
  cpu_shares: {
    reason: 'Use the container instance size instead of cpu_shares.',
    severity: 'warning',
  },
  oom_score_adj: {
    reason: 'oom_score_adj is not represented by the container spec.',
    severity: 'warning',
  },
  user: { reason: 'user is not represented by the container spec.', severity: 'error' },
  working_dir: {
    reason: 'working_dir is not represented by the container spec.',
    severity: 'error',
  },
  group_add: { reason: 'group_add is not represented by the container spec.', severity: 'error' },
  security_opt: {
    reason: 'security_opt is not represented by the container spec.',
    severity: 'error',
  },
  sysctls: { reason: 'sysctls are not represented by the container spec.', severity: 'error' },
  ulimits: { reason: 'ulimits are not represented by the container spec.', severity: 'error' },
  runtime: { reason: 'The container runtime is fixed by the cell.', severity: 'error' },
  extra_hosts: {
    reason: 'extra_hosts is not represented by the container spec.',
    severity: 'error',
  },
  dns: { reason: 'DNS configuration is fixed by the cell.', severity: 'error' },
  dns_search: { reason: 'DNS configuration is fixed by the cell.', severity: 'error' },
  links: {
    reason: 'links is obsolete compose networking and is not supported.',
    severity: 'error',
  },
  external_links: { reason: 'external_links is not supported.', severity: 'error' },
  volumes_from: {
    reason: 'volumes_from is not supported; declare a named volume instead.',
    severity: 'error',
  },
  tmpfs: {
    reason: 'tmpfs mounts are not supported; imported volumes are persistent.',
    severity: 'error',
  },
  shm_size: { reason: 'shm_size is not represented by the container spec.', severity: 'error' },
  mac_address: { reason: 'MAC addresses are assigned by the platform.', severity: 'error' },
  isolation: { reason: 'isolation is not represented by the container spec.', severity: 'error' },
  cgroup: { reason: 'cgroup settings are fixed by the cell.', severity: 'error' },
  cgroup_parent: { reason: 'cgroup settings are fixed by the cell.', severity: 'error' },
  storage_opt: {
    reason: 'storage_opt is not represented by the container spec.',
    severity: 'error',
  },
  domainname: { reason: 'domainname is not represented by the container spec.', severity: 'error' },
  credential_spec: {
    reason: 'credential_spec is not represented by the container spec.',
    severity: 'error',
  },
}

function knownServiceKeyIssues(
  raw: Record<string, unknown>
): [string, string, 'error' | 'warning'][] {
  return Object.keys(raw)
    .filter((key) => !SUPPORTED_OR_HANDLED.has(key) && !isExtension(key))
    .flatMap((key) => {
      const known = SERVICE_KEY_ISSUES[key]
      return known
        ? [[key, known.reason, known.severity] as [string, string, 'error' | 'warning']]
        : []
    })
}

const UNSUPPORTED_DEPLOY_KEYS: Record<string, string> = {
  mode: 'Global mode is not supported; use service replicas instead.',
  placement: 'Placement constraints are not represented by the container spec.',
  resources: 'Resource limits are set with the container instance size, not deploy.resources.',
  update_config: 'Update ordering is managed by the platform.',
  rollback_config: 'Rollback is managed by the platform deployment history.',
  endpoint_mode: 'Endpoint mode is managed by the platform network.',
  labels: 'Deploy labels are not represented by the container spec.',
}

function validateDeploy(ctx: Ctx, path: string, raw: unknown): void {
  if (raw === undefined || raw === null) return
  if (!isRecord(raw)) {
    error(ctx, 'compose_deploy_invalid', path, 'deploy must be a mapping.')
    return
  }
  for (const [key, reason] of Object.entries(UNSUPPORTED_DEPLOY_KEYS))
    if (raw[key] !== undefined) error(ctx, 'compose_deploy_unsupported', `${path}.${key}`, reason)
  checkKeys(
    ctx,
    path,
    raw,
    new Set([
      'replicas',
      'restart_policy',
      'mode',
      'placement',
      'resources',
      'update_config',
      'rollback_config',
      'endpoint_mode',
      'labels',
    ])
  )
  if (isRecord(raw.restart_policy) && raw.restart_policy.max_attempts !== undefined)
    warn(
      ctx,
      'compose_restart_retries_ignored',
      `${path}.restart_policy`,
      'The on-failure retry limit is not represented by the platform.'
    )
}

function validateTopLevel(ctx: Ctx, raw: Record<string, unknown>): Set<string> {
  const namedVolumes = new Set<string>()
  const allowed = new Set([
    'version',
    'name',
    'services',
    'volumes',
    'networks',
    'secrets',
    'configs',
    'include',
  ])
  for (const key of Object.keys(raw))
    if (!isExtension(key) && !allowed.has(key))
      error(ctx, 'compose_top_level_unknown', key, `Unknown compose key '${key}'.`)

  if (raw.version !== undefined) {
    if (typeof raw.version !== 'string' && typeof raw.version !== 'number')
      warn(ctx, 'compose_version_ignored', 'version', 'The compose version field is ignored.')
  }
  if (raw.include !== undefined)
    error(
      ctx,
      'compose_include_unsupported',
      'include',
      'compose include is not supported; inline the services in one file.'
    )
  if (raw.volumes !== undefined) {
    if (!isRecord(raw.volumes))
      error(ctx, 'compose_volumes_invalid', 'volumes', 'Top-level volumes must be a mapping.')
    else {
      for (const [name, value] of Object.entries(raw.volumes)) {
        namedVolumes.add(name)
        if (value === null || value === undefined) continue
        if (!isRecord(value)) {
          error(
            ctx,
            'compose_volume_definition_invalid',
            `volumes.${name}`,
            'Volume definition must be a mapping.'
          )
          continue
        }
        checkKeys(
          ctx,
          `volumes.${name}`,
          value,
          new Set(['external', 'name', 'driver', 'driver_opts', 'labels'])
        )
        if (value.labels !== undefined)
          warn(
            ctx,
            'compose_volume_labels_ignored',
            `volumes.${name}`,
            'Volume labels are not represented by the platform.'
          )
        if (value.external === true)
          warn(
            ctx,
            'compose_volume_external',
            `volumes.${name}`,
            'External volumes become new managed volumes; existing data is not attached.'
          )
        if (value.driver !== undefined || value.driver_opts !== undefined)
          warn(
            ctx,
            'compose_volume_driver_ignored',
            `volumes.${name}`,
            'Volume drivers are fixed by the cell.'
          )
        if (value.name !== undefined)
          warn(
            ctx,
            'compose_volume_name_ignored',
            `volumes.${name}`,
            'Managed volume names are derived from the compose name.'
          )
      }
    }
  }
  if (raw.networks !== undefined)
    warn(
      ctx,
      'compose_networks_ignored',
      'networks',
      'Compose networks are not represented; all services join the environment network.'
    )
  if (raw.secrets !== undefined)
    warn(
      ctx,
      'compose_secrets_defined',
      'secrets',
      'Compose secrets are declared but cannot be imported from host files.'
    )
  if (raw.configs !== undefined)
    warn(
      ctx,
      'compose_configs_defined',
      'configs',
      'Compose configs are declared but cannot be imported from host files.'
    )
  return namedVolumes
}

function checkDependencies(ctx: Ctx, services: ComposeService[]): void {
  const byCompose = new Map(services.map((s) => [s.composeName, s]))
  const byName = new Map(services.map((s) => [s.name, s]))
  for (const service of services) {
    for (const dependency of service.dependsOn) {
      if (!byCompose.has(dependency.service))
        error(
          ctx,
          'compose_depends_on_missing',
          `services.${service.composeName}.depends_on`,
          `depends_on names unknown service '${dependency.service}'.`
        )
    }
    if (service.networkMode?.startsWith('service:')) {
      const target = service.networkMode.slice('service:'.length)
      if (!byName.has(target) && !byCompose.has(target))
        error(
          ctx,
          'compose_network_mode_missing',
          `services.${service.composeName}.network_mode`,
          'network_mode names an unknown service.'
        )
    }
    if (service.pid?.startsWith('service:')) {
      const target = service.pid.slice('service:'.length)
      if (!byName.has(target) && !byCompose.has(target))
        error(
          ctx,
          'compose_pid_missing',
          `services.${service.composeName}.pid`,
          'pid names an unknown service.'
        )
    }
  }
  // Cycles would make a deterministic deploy order impossible.
  const visiting = new Set<string>()
  const done = new Set<string>()
  const walk = (name: string): boolean => {
    if (done.has(name)) return false
    if (visiting.has(name)) return true
    visiting.add(name)
    const service = byCompose.get(name)
    for (const dependency of service?.dependsOn ?? []) if (walk(dependency.service)) return true
    visiting.delete(name)
    done.add(name)
    return false
  }
  for (const service of services)
    if (walk(service.composeName))
      error(
        ctx,
        'compose_depends_on_cycle',
        `services.${service.composeName}.depends_on`,
        'depends_on contains a cycle.'
      )
}

/** Fold authored compose YAML/JSON into normalized services plus issues. */
export function foldCompose(raw: unknown): ComposeFoldResult {
  const ctx: Ctx = { issues: [] }
  let document: unknown = raw
  if (typeof raw === 'string') {
    try {
      document = parseYaml(raw)
    } catch {
      error(ctx, 'compose_yaml_invalid', '$', 'Compose file is not valid YAML.')
      return { name: null, services: [], issues: ctx.issues, skipNames: [] }
    }
  }
  if (!isRecord(document)) {
    error(
      ctx,
      'compose_document_invalid',
      '$',
      'Compose file must contain a mapping at the top level.'
    )
    return { name: null, services: [], issues: ctx.issues, skipNames: [] }
  }
  const namedVolumes = validateTopLevel(ctx, document)
  let projectName: string | null = null
  if (document.name !== undefined) {
    if (typeof document.name !== 'string' || !slug(document.name, 63)) {
      warn(
        ctx,
        'compose_name_invalid',
        'name',
        'Top-level name is not a valid project slug and is ignored.'
      )
    } else projectName = slug(document.name, 63)
  }
  const servicesRaw = document.services
  if (!isRecord(servicesRaw) || Object.keys(servicesRaw).length === 0) {
    error(
      ctx,
      'compose_services_missing',
      'services',
      'Compose file must define at least one service.'
    )
    return { name: projectName, services: [], issues: ctx.issues, skipNames: [] }
  }
  const services: ComposeService[] = []
  const skipNames: string[] = []
  const seenNames = new Set<string>()
  for (const [name, serviceRaw] of Object.entries(servicesRaw)) {
    ctx.service = name
    const parsed = parseService(ctx, name, serviceRaw, { namedVolumes })
    if (!parsed) continue
    if (parsed.profiles.length > 0) {
      skipNames.push(name)
      // A service that compose would not start by default must not block the
      // import with issues about keys the user never asked to deploy.
      for (let index = ctx.issues.length - 1; index >= 0; index--) {
        if (ctx.issues[index]?.service === name) ctx.issues.splice(index, 1)
      }
      warn(
        ctx,
        'compose_profile_skipped',
        `services.${name}.profiles`,
        'Service belongs to a compose profile and is skipped; remove the profile to import it.'
      )
      continue
    }
    if (seenNames.has(parsed.service.name)) {
      error(
        ctx,
        'compose_service_name_duplicate',
        `services.${name}`,
        `Normalized name '${parsed.service.name}' is already used by another service.`
      )
      continue
    }
    seenNames.add(parsed.service.name)
    services.push(parsed.service)
  }
  ctx.service = undefined
  checkDependencies(ctx, services)

  return { name: projectName, services, issues: ctx.issues, skipNames }
}

/** Service projection safe to return to the console: secret values removed. */
export function publicComposeService(service: ServiceSpec) {
  const secret = new Set(service.secretNames)
  return {
    name: service.name,
    composeName: service.composeName,
    image: service.image,
    ...(service.command ? { command: service.command } : {}),
    ...(service.args ? { args: service.args } : {}),
    env: service.env.filter((entry) => !secret.has(entry.name)),
    secrets: service.secretNames.map((name) => ({ name })),
    ports: service.ports.map((port) => ({
      name: port.name,
      containerPort: port.target,
      protocol: port.protocol,
      published: port.published,
      hostIp: port.hostIp,
    })),
    volumes: service.volumes.map((volume) => ({
      name: volume.name,
      mountPath: volume.target,
      readOnly: volume.readOnly,
      sizeGb: volume.sizeGb,
      source: volume.source,
    })),
    dependsOn: service.dependsOn,
    ...(service.healthcheck ? { healthcheck: service.healthcheck } : {}),
    restartPolicy: service.restartPolicy,
    replicas: service.replicas,
    readonlyRootfs: service.readonlyRootfs,
    networkMode: service.networkMode,
    pid: service.pid,
  }
}

/** Build the create body used by the deploy path. Not for API responses. */
export function composeServiceCreateInput(
  service: ServiceSpec,
  target: { project: string; environment: string; instance?: CreateContainerInput['instance'] }
): CreateContainerInput {
  const secret = new Set(service.secretNames)
  const portNames = new Set(service.ports.map((p) => p.name))
  const healthPort = service.ports[0]?.name
  return {
    name: service.name,
    project: target.project,
    environment: target.environment,
    image: service.image,
    instance: target.instance ?? 'basic',
    ...(service.command ? { command: service.command } : {}),
    ...(service.args ? { args: service.args } : {}),
    env: service.env.filter((entry) => !secret.has(entry.name)),
    secrets: service.env
      .filter((entry) => secret.has(entry.name))
      .map((entry) => ({ name: entry.name, value: entry.value })),
    ports: service.ports.map((port) => ({
      name: port.name,
      containerPort: port.target,
      protocol: port.protocol,
    })),
    volumes: service.volumes.map((volume) => ({
      name: volume.name,
      mountPath: volume.target,
      sizeGb: volume.sizeGb,
      ...(volume.readOnly ? { readOnly: true } : {}),
    })),
    replicas: service.replicas,
    restartPolicy: service.restartPolicy,
    ...(service.readonlyRootfs ? { readonlyRootfs: true } : {}),
    ...(service.healthcheck && healthPort && portNames.has(healthPort)
      ? {
          healthCheck: {
            kind: 'tcp' as const,
            portName: healthPort,
            intervalSecs: Math.max(1, service.healthcheck.intervalSecs),
            timeoutSecs: Math.max(1, service.healthcheck.timeoutSecs),
            retries: Math.max(1, service.healthcheck.retries),
            startPeriodSecs: service.healthcheck.startPeriodSecs,
          },
        }
      : {}),
  }
}

/** Stable ordering for a deploy: dependencies first, then authored order. */
export function orderServices(services: readonly ServiceSpec[]): ServiceSpec[] {
  const byCompose = new Map(services.map((service) => [service.composeName, service]))
  const byName = new Map(services.map((service) => [service.name, service]))
  const ordered: ServiceSpec[] = []
  const done = new Set<string>()
  const visiting = new Set<string>()
  const visit = (service: ServiceSpec) => {
    if (done.has(service.composeName) || visiting.has(service.composeName)) return
    visiting.add(service.composeName)
    for (const dependency of service.dependsOn) {
      const target = byCompose.get(dependency.service) ?? byName.get(dependency.service)
      if (target) visit(target)
    }
    visiting.delete(service.composeName)
    done.add(service.composeName)
    ordered.push(service)
  }
  for (const service of services) visit(service)
  return ordered
}

/** Normalize a project name; the deploy route uses the same helper. */
export function composeProjectSlug(value: string): string | null {
  const result = slug(value, 63)
  return result || null
}

export interface ComposeFieldDiff {
  field: string
  from: unknown
  to: unknown
}

interface CurrentComposeTarget {
  spec: {
    image?: string
    imageRef?: string
    command?: string[]
    args?: string[]
    env: { name: string; value: string }[]
    ports: { name: string; containerPort: number; protocol: string }[]
    volumes: { name: string; mountPath: string; readOnly: boolean; sizeGb: number }[]
    replicas: number
    restartPolicy: string
    readonlyRootfs?: boolean
    healthCheck?: {
      kind: string
      portName: string
      intervalSecs: number
      timeoutSecs: number
      retries: number
      startPeriodSecs: number
    }
  } | null
  secretKeys: readonly string[]
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Field-level diff of a folded service against the deployed container spec.
 * Secret values are never part of the result: only their names are compared. */
export function diffComposeService(
  service: ServiceSpec,
  current: CurrentComposeTarget
): ComposeFieldDiff[] {
  const changes: ComposeFieldDiff[] = []
  const add = (field: string, from: unknown, to: unknown) => {
    if (!sameJson(from, to)) changes.push({ field, from, to })
  }
  const spec = current.spec
  if (!spec) return [{ field: 'service', from: null, to: 'create' }]

  const secret = new Set(service.secretNames)
  const desiredEnv = service.env
    .filter((entry) => !secret.has(entry.name))
    .map((entry) => ({ ...entry }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const deployedEnv = [...spec.env]
    .map((entry) => ({ name: entry.name, value: entry.value }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const desiredPorts = service.ports
    .map((port) => ({ name: port.name, containerPort: port.target, protocol: port.protocol }))
    .sort((a, b) => a.containerPort - b.containerPort)
  const deployedPorts = [...spec.ports]
    .map((port) => ({
      name: port.name,
      containerPort: port.containerPort,
      protocol: port.protocol,
    }))
    .sort((a, b) => a.containerPort - b.containerPort)
  const desiredVolumes = [...service.volumes]
    .map((volume) => ({
      name: volume.name,
      mountPath: volume.target,
      readOnly: volume.readOnly,
      sizeGb: volume.sizeGb,
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const deployedVolumes = [...spec.volumes]
    .map((volume) => ({
      name: volume.name,
      mountPath: volume.mountPath,
      readOnly: volume.readOnly,
      sizeGb: volume.sizeGb,
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const desiredHealth = service.healthcheck
    ? {
        kind: 'tcp',
        portName: service.ports[0]?.name ?? null,
        intervalSecs: Math.max(1, service.healthcheck.intervalSecs),
        timeoutSecs: Math.max(1, service.healthcheck.timeoutSecs),
        retries: Math.max(1, service.healthcheck.retries),
        startPeriodSecs: service.healthcheck.startPeriodSecs,
      }
    : null
  const deployedHealth = spec.healthCheck
    ? {
        kind: spec.healthCheck.kind,
        portName: spec.healthCheck.portName,
        intervalSecs: spec.healthCheck.intervalSecs,
        timeoutSecs: spec.healthCheck.timeoutSecs,
        retries: spec.healthCheck.retries,
        startPeriodSecs: spec.healthCheck.startPeriodSecs,
      }
    : null

  add('image', spec.imageRef ?? spec.image ?? null, service.image)
  add('command', spec.command ?? null, service.command ?? null)
  add('args', spec.args ?? null, service.args ?? null)
  add('env', deployedEnv, desiredEnv)
  add('secrets', [...current.secretKeys].sort(), [...service.secretNames].sort())
  add('ports', deployedPorts, desiredPorts)
  add('volumes', deployedVolumes, desiredVolumes)
  add('healthCheck', deployedHealth, desiredHealth)
  add('replicas', spec.replicas, service.replicas)
  add('restartPolicy', spec.restartPolicy, service.restartPolicy)
  add('readonlyRootfs', spec.readonlyRootfs === true, service.readonlyRootfs)
  return changes
}
