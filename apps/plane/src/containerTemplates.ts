/**
 * Standalone container templates (containers-templates-design).
 *
 * Templates are data files under `templates/<id>/template.yaml`. The catalog
 * below is generated from them and validated in CI; see `templates/README.md`.
 *
 * A template is expanded ONCE, server-side, into a plain create body; the
 * resulting container is an ordinary standalone container (same deploy,
 * rollback, logs and metering paths). Only `template_id` / `template_major`
 * are remembered, to guard against major-version swaps on a data volume.
 *
 * Images are written as major-version tags (`postgres:18`, `redis:8`) and
 * resolved to a digest at deploy time like any other image, so a new
 * container gets the latest minor of its major while a deployed one never
 * drifts. `latest` is never used.
 */
import { randomInt } from 'node:crypto'
import { OPENFLARE_VERSION, OfControlError } from 'openflare-control'
import { z } from 'zod'
import { containerName, type CreateContainerInput, type ContainerSpec } from './containerSpec.js'
import {
  GENERATED_CONTAINER_TEMPLATE_IDS,
  GENERATED_CONTAINER_TEMPLATES,
  type GeneratedContainerTemplateId,
} from './containerTemplates.generated.js'
import {
  POSTGRES_SERVER_CERT_SECRET,
  POSTGRES_SERVER_KEY_SECRET,
  hasPostgresTlsSecretFiles,
  postgresCommandUsesTlsSecretFiles,
} from './postgresTls.js'

export type ContainerTemplateId = GeneratedContainerTemplateId

export type TemplateInputKind = 'version' | 'database' | 'volume' | 'password' | 'persistence'
export type TemplateOutputKind = 'host' | 'port' | 'value' | 'password' | 'url' | 'command'

export interface TemplateInput {
  readonly kind: TemplateInputKind
  readonly description?: string
  readonly required?: boolean
  readonly default?: string | number | boolean
  readonly min?: number
  readonly max?: number
  readonly pattern?: string
  readonly env?: string
  readonly bits?: number
  readonly supported?: boolean
}

export interface TemplateOutput {
  readonly kind: TemplateOutputKind
  readonly value?: string
  readonly env?: string
  readonly internal?: string
  readonly public?: string
  readonly unverifiedPublic?: string
}

export interface TemplateOutputs {
  readonly host: TemplateOutput
  readonly port: TemplateOutput
  readonly user?: TemplateOutput
  readonly password: TemplateOutput
  readonly url: TemplateOutput
  readonly cli: TemplateOutput
  readonly environment?: Readonly<Record<string, string>>
}

export interface TemplateHealth {
  readonly intervalSecs: number
  readonly timeoutSecs: number
  readonly retries: number
  readonly startPeriodSecs: number
}

export interface ContainerTemplateVersion {
  readonly major: string
  readonly image: string
  readonly default?: boolean
  readonly note?: string
  /** Retired lines stay documented for existing deployments; new installs follow `replacement`. */
  readonly retired?: {
    readonly replacement: string
    readonly notice: string
  }
}

export interface ContainerTemplate {
  readonly apiVersion: string
  readonly id: ContainerTemplateId
  readonly order: number
  readonly name: string
  readonly description: string
  readonly license: string
  readonly engine: string
  /** Repository the image must stay on (Docker Hub official image). */
  readonly repository: string
  /** Minimum platform version that may show or install the template. */
  readonly minEngine: string
  readonly port: { readonly name: string; readonly containerPort: number }
  readonly defaultVolumeGb: number
  readonly defaultInstance: string
  readonly password: { readonly env: string; readonly bits?: number }
  /** Env var holding the generated password. */
  readonly passwordSecret: string
  readonly health: TemplateHealth
  readonly inputs: Partial<
    Record<'version' | 'database' | 'volumeGb' | 'password' | 'persistence', TemplateInput>
  > &
    Record<'version' | 'volumeGb' | 'password', TemplateInput>
  readonly outputs: TemplateOutputs
  readonly env?: readonly {
    readonly name: string
    readonly value?: string
    readonly input?: 'database'
  }[]
  readonly volume?: { readonly name: string; readonly mountPath: string }
  readonly command?: {
    readonly persistent?: readonly string[]
    readonly ephemeral?: readonly string[]
  }
  readonly smoke: {
    readonly health: string
    readonly check: string
    readonly timeoutSecs?: number
  }
  readonly versions: readonly ContainerTemplateVersion[]
}

function materialize(template: (typeof GENERATED_CONTAINER_TEMPLATES)[number]): ContainerTemplate {
  return { ...template, passwordSecret: template.password.env }
}

export const CONTAINER_TEMPLATES: readonly ContainerTemplate[] =
  GENERATED_CONTAINER_TEMPLATES.map(materialize)

export function containerTemplate(id: string): ContainerTemplate | undefined {
  return CONTAINER_TEMPLATES.find((t) => t.id === id)
}

/** Release version of the running plane, used for `minEngine` gating. */
export function platformVersion(): string {
  return (process.env.OPENFLARE_PLATFORM_VERSION ?? OPENFLARE_VERSION).replace(/^v/, '')
}

function parseVersion(value: string): [number, number, number] | null {
  const match = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(value)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** Compare two `major.minor.patch` engine versions; invalid values sort last. */
export function compareEngineVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return left ? -1 : right ? 1 : 0
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1
  return 0
}

export function templateSupportsEngine(
  template: ContainerTemplate,
  engineVersion: string = platformVersion()
): boolean {
  return compareEngineVersions(template.minEngine, engineVersion) <= 0
}

/** Catalog entries visible on this plane; older planes hide newer templates. */
export function visibleContainerTemplates(
  engineVersion: string = platformVersion()
): readonly ContainerTemplate[] {
  return CONTAINER_TEMPLATES.filter((template) => templateSupportsEngine(template, engineVersion))
}

/**
 * Resolve a requested version line, following retirement replacements. A
 * retired line is never used for a new install.
 */
export function resolveTemplateVersion(
  template: ContainerTemplate,
  major: string
): ContainerTemplateVersion | undefined {
  let version = template.versions.find((entry) => entry.major === major)
  const seen = new Set<string>()
  while (version?.retired) {
    if (seen.has(version.major)) return undefined
    seen.add(version.major)
    version = template.versions.find((entry) => entry.major === version!.retired!.replacement)
  }
  return version
}

/** Retirement notice for a deployment already running a retired line. */
export function templateRetirement(
  templateId: string | ContainerTemplate,
  major: string
): ContainerTemplateVersion['retired'] | null {
  const template = typeof templateId === 'string' ? containerTemplate(templateId) : templateId
  return template?.versions.find((version) => version.major === major)?.retired ?? null
}

const projectSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
const instanceName = z.string().min(1).max(32)

export const createFromTemplateInput = z
  .object({
    name: containerName,
    project: projectSlug.optional(),
    environment: projectSlug.optional(),
    template: z
      .object({
        id: z.enum(GENERATED_CONTAINER_TEMPLATE_IDS),
        major: z.string().regex(/^[0-9]{1,3}(\.[0-9]{1,3})?$/),
        /** Exact tag within the major (`18.7`, `18.7-bookworm`); default: the major tag. */
        tag: z
          .string()
          .regex(/^[0-9][0-9A-Za-z._-]{0,63}$/)
          .optional(),
      })
      .strict(),
    templateInput: z
      .object({
        /** Database name created at first init (default `app`); Redis ignores it. */
        database: z
          .string()
          .regex(/^[a-z_][a-z0-9_]{0,62}$/)
          .optional(),
        volumeGb: z.number().int().min(1).max(100).optional(),
        /** Redis: false disables AOF and the data volume (cache only). */
        persistence: z.boolean().optional(),
      })
      .strict()
      .optional(),
    instance: instanceName.optional(),
  })
  .strict()
export type CreateFromTemplateInput = z.infer<typeof createFromTemplateInput>

const PASSWORD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const MYSQL_FAMILY_SYSTEM_DATABASES = new Set([
  'information_schema',
  'mysql',
  'performance_schema',
  'sys',
])

/** 32 URL-safe characters (~190 bits), safe inside connection strings. */
export function generateTemplatePassword(): string {
  let out = ''
  for (let i = 0; i < 32; i++) out += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)]
  return out
}

/** Does `tag` belong to `major` (`18`, `18.7`, `18-alpine`, but not `180`)? */
export function tagInMajor(tag: string, major: string): boolean {
  return tag === major || tag.startsWith(`${major}.`) || tag.startsWith(`${major}-`)
}

export interface ExpandedTemplate {
  readonly body: CreateContainerInput
  readonly templateId: ContainerTemplateId
  readonly major: string
  readonly password: { readonly name: string; readonly value: string }
}

/** Expand a template request into a plain create body plus the generated password. */
export function expandTemplate(
  input: CreateFromTemplateInput,
  password: string = generateTemplatePassword(),
  engineVersion: string = platformVersion()
): ExpandedTemplate {
  const t = containerTemplate(input.template.id)!
  if (!templateSupportsEngine(t, engineVersion))
    throw new OfControlError(
      400,
      `Invalid request: ${t.name} requires OpenFlare ${t.minEngine} or newer`
    )
  const version = resolveTemplateVersion(t, input.template.major)
  if (!version)
    throw new OfControlError(
      400,
      `Invalid request: ${t.name} has no version line '${input.template.major}' (available: ${t.versions
        .map((v) => v.major)
        .join(', ')})`
    )
  const tag = input.template.tag ?? version.major
  if (!tagInMajor(tag, version.major))
    throw new OfControlError(
      400,
      `Invalid request: tag '${tag}' is not in the ${t.name} ${version.major} line`
    )
  const opts = input.templateInput ?? {}
  const databaseInput = t.inputs.database
  if (!databaseInput && opts.database !== undefined)
    throw new OfControlError(
      400,
      `Invalid request: templateInput.database does not apply to ${t.name}`
    )
  const persistenceInput = t.inputs.persistence
  if (opts.persistence !== undefined && persistenceInput?.supported !== true)
    throw new OfControlError(400, `Invalid request: ${t.name} always keeps its data volume`)
  const persistent = persistenceInput?.supported === true ? opts.persistence !== false : true
  const volumeGb = opts.volumeGb ?? t.defaultVolumeGb
  const database = opts.database ?? String(databaseInput?.default ?? 'app')
  if (
    (t.engine === 'mysql' || t.engine === 'mariadb') &&
    MYSQL_FAMILY_SYSTEM_DATABASES.has(database)
  )
    throw new OfControlError(
      400,
      `Invalid request: templateInput.database '${database}' is a ${t.name} system database`
    )
  const port = { ...t.port, protocol: 'tcp' as const }
  const healthCheck = {
    kind: 'tcp' as const,
    portName: t.port.name,
    intervalSecs: t.health.intervalSecs,
    timeoutSecs: t.health.timeoutSecs,
    retries: t.health.retries,
    startPeriodSecs: t.health.startPeriodSecs,
  }
  const env = (t.env ?? []).map((entry) => ({
    name: entry.name,
    value: entry.value ?? (entry.input === 'database' ? database : ''),
  }))
  const command = t.command
    ? [...((persistent ? t.command.persistent : t.command.ephemeral) ?? [])]
    : undefined
  const volumes = t.volume
    ? persistent
      ? [{ name: t.volume.name, mountPath: t.volume.mountPath, sizeGb: volumeGb }]
      : []
    : undefined
  const body: CreateContainerInput = {
    name: input.name,
    ...(input.project ? { project: input.project } : {}),
    ...(input.environment ? { environment: input.environment } : {}),
    image: `${t.repository}:${tag}`,
    ports: [port],
    instance: input.instance ?? t.defaultInstance,
    replicas: 1,
    healthCheck,
    restartPolicy: 'always' as const,
    secrets: [
      { name: t.passwordSecret, value: password },
      ...(t.id === 'postgres'
        ? [
            {
              name: POSTGRES_SERVER_CERT_SECRET,
              value: 'issued by the control plane at create time',
              asFile: true,
            },
            {
              name: POSTGRES_SERVER_KEY_SECRET,
              value: 'issued by the control plane at create time',
              asFile: true,
            },
          ]
        : []),
    ],
    ...(env.length ? { env } : {}),
    ...(volumes ? { volumes } : {}),
    ...(command ? { command } : {}),
  }
  return {
    body,
    templateId: t.id,
    major: version.major,
    password: { name: t.passwordSecret, value: password },
  }
}

/** Repository part of an image reference, normalized for Docker Hub official images. */
function repositoryOf(image: string): { repository: string; tag: string | null } {
  const at = image.indexOf('@')
  const ref = at === -1 ? image : image.slice(0, at)
  const slash = ref.lastIndexOf('/')
  const colon = ref.lastIndexOf(':')
  const hasTag = colon > slash
  let repository = hasTag ? ref.slice(0, colon) : ref
  for (const prefix of ['docker.io/library/', 'index.docker.io/library/', 'library/'])
    if (repository.startsWith(prefix)) repository = repository.slice(prefix.length)
  return { repository, tag: hasTag ? ref.slice(colon + 1) : null }
}

/**
 * Template containers with data must stay on their repository and major:
 * a PostgreSQL data directory is not readable by another major, and a swap
 * would either crash or initialise an empty cluster next to the old one.
 */
export function assertTemplateImage(templateId: string, major: string, image: string): void {
  const t = containerTemplate(templateId)
  if (!t) return
  const { repository, tag } = repositoryOf(image)
  if (repository !== t.repository || tag === null || !tagInMajor(tag, major))
    throw new OfControlError(
      409,
      `${t.name} ${major} containers must keep a '${t.repository}:${major}[.x]' image; ` +
        'migrate across majors by creating a new container and dumping/restoring the data',
      'OF_TEMPLATE_MAJOR_UPGRADE'
    )
}

export interface TemplateConnection {
  readonly internal: string
  readonly public: string | null
  readonly cli: string
}

interface MysqlFamilyCredentialNames {
  readonly legacyRootSecret: string
  readonly applicationSecret: string
  readonly userEnv: string
  readonly randomRootEnv: string
  readonly rootHostEnv: string
}

const MYSQL_FAMILY_CREDENTIALS: Readonly<Record<string, MysqlFamilyCredentialNames>> = {
  mysql: {
    legacyRootSecret: 'MYSQL_ROOT_PASSWORD',
    applicationSecret: 'MYSQL_PASSWORD',
    userEnv: 'MYSQL_USER',
    randomRootEnv: 'MYSQL_RANDOM_ROOT_PASSWORD',
    rootHostEnv: 'MYSQL_ROOT_HOST',
  },
  mariadb: {
    legacyRootSecret: 'MARIADB_ROOT_PASSWORD',
    applicationSecret: 'MARIADB_PASSWORD',
    userEnv: 'MARIADB_USER',
    randomRootEnv: 'MARIADB_RANDOM_ROOT_PASSWORD',
    rootHostEnv: 'MARIADB_ROOT_HOST',
  },
}

/**
 * MySQL-family templates created before the application-user hardening carry
 * only the root secret, and their data volumes hold a root account that
 * accepts logins from any host. Secret names are authoritative when the
 * plane has them. Without secret names, only the legacy template's explicit
 * any-host root marker counts: freshly expanded specs carry the application
 * user env, and no other spec shape proves the volume predates hardening.
 */
function legacyMysqlFamilyRootCredential(
  templateId: string,
  spec: Pick<ContainerSpec, 'env'>,
  secretNames: readonly string[]
): boolean {
  const credentials = MYSQL_FAMILY_CREDENTIALS[templateId]
  if (!credentials) return false
  const hasApplicationSecret = secretNames.includes(credentials.applicationSecret)
  if (secretNames.includes(credentials.legacyRootSecret) && !hasApplicationSecret) return true
  if (hasApplicationSecret) return false
  if (secretNames.length > 0) return false
  return spec.env.some((entry) => entry.name === credentials.rootHostEnv && entry.value === '%')
}

export interface MysqlFamilyCredentialMigration {
  readonly templateId: string
  readonly legacySecret: string
  readonly applicationSecret: string
  readonly env: ContainerSpec['env']
  readonly command: string[]
}

/**
 * Rewrite for a pre-hardening MySQL/MariaDB template spec: the current
 * template env/start command, applied on the next redeploy. The start
 * command remediates the existing data volume in place before serving
 * traffic. Returns null for current specs, for non-MySQL-family templates,
 * and for specs that already carry the application secret next to the
 * legacy one (operator-managed credentials, left untouched).
 */
export function mysqlFamilyCredentialMigration(
  templateId: string,
  spec: Pick<ContainerSpec, 'env' | 'command'>,
  secretNames: readonly string[]
): MysqlFamilyCredentialMigration | null {
  const credentials = MYSQL_FAMILY_CREDENTIALS[templateId]
  const template = containerTemplate(templateId)
  const command = template?.command?.persistent
  if (!credentials || !command?.length) return null
  if (!secretNames.includes(credentials.legacyRootSecret)) return null
  if (secretNames.includes(credentials.applicationSecret)) return null
  const env = spec.env.filter(
    (entry) =>
      entry.name !== credentials.userEnv &&
      entry.name !== credentials.randomRootEnv &&
      entry.name !== credentials.rootHostEnv
  )
  env.push(
    { name: credentials.userEnv, value: 'app' },
    { name: credentials.randomRootEnv, value: 'yes' },
    { name: credentials.rootHostEnv, value: 'localhost' }
  )
  return {
    templateId,
    legacySecret: credentials.legacyRootSecret,
    applicationSecret: credentials.applicationSecret,
    env,
    command: [...command],
  }
}

/**
 * Whether a PostgreSQL spec still carries the template-generated start
 * command (or, for containers created before the template had one, no
 * command at all). A command the owner replaced wholesale is left alone:
 * its shape no longer says anything about the roles in the data volume.
 */
function isPostgresTemplateCommand(command: readonly string[] | undefined): boolean {
  if (!command?.length) return true
  const text = command.join('\n')
  return (
    text.includes('.openflare-application-role') || text.includes('docker-entrypoint.sh postgres')
  )
}

export interface TemplateSpecMigration {
  readonly spec: ContainerSpec
  readonly migrated: boolean
}

/**
 * Bring a stored PostgreSQL template spec up to the current template
 * command. Containers created before the application-role hardening carry
 * either no command or an older template command; replacing it lets the
 * entrypoint that ships with the current template migrate the existing
 * data volume on the next start instead of leaving the container on the
 * legacy setup forever. Specs with a replaced command and every other
 * template are returned unchanged.
 */
export function migrateTemplateSpec(
  templateId: string | null | undefined,
  spec: ContainerSpec
): TemplateSpecMigration {
  const unchanged: TemplateSpecMigration = { spec, migrated: false }
  if (templateId !== 'postgres') return unchanged
  const template = containerTemplate('postgres')
  const current = template?.command?.persistent
  if (!template || !current || !isPostgresTemplateCommand(spec.command)) return unchanged
  if (
    spec.command?.length === current.length &&
    spec.command.every((part, index) => part === current[index])
  )
    return unchanged
  const database = template.inputs.database?.default ?? 'app'
  const env = spec.env.filter(
    (entry) => entry.name !== 'POSTGRES_USER' && entry.name !== 'POSTGRES_DB'
  )
  const declaredDatabase = spec.env.find((entry) => entry.name === 'POSTGRES_DB')?.value
  const next: ContainerSpec = {
    ...spec,
    command: [...current],
    env: [
      ...env,
      { name: 'POSTGRES_USER', value: 'postgres' },
      { name: 'POSTGRES_DB', value: declaredDatabase || String(database) },
    ],
  }
  return { spec: next, migrated: true }
}

function connectionUser(
  templateId: string,
  declaredUser: string,
  spec: Pick<ContainerSpec, 'env' | 'command'>,
  secretNames: readonly string[]
): string {
  if (
    templateId === 'postgres' &&
    declaredUser === 'app' &&
    !isPostgresTemplateCommand(spec.command)
  )
    return 'postgres'
  if (declaredUser === 'app' && legacyMysqlFamilyRootCredential(templateId, spec, secretNames))
    return 'root'
  return declaredUser
}

/** Secret key that holds the template password for this stored spec. */
export function templatePasswordEnv(
  templateId: string,
  spec: Pick<ContainerSpec, 'env'>,
  secretNames: readonly string[] = []
): string | null {
  const template = containerTemplate(templateId)
  if (!template) return null
  const credentials = MYSQL_FAMILY_CREDENTIALS[templateId]
  if (credentials && legacyMysqlFamilyRootCredential(templateId, spec, secretNames))
    return credentials.legacyRootSecret
  return template.passwordSecret
}

/** Connection strings for a template container; `password` defaults to a mask. */
export function templateConnection(
  templateId: string,
  name: string,
  spec: Pick<ContainerSpec, 'env' | 'ports' | 'command'>,
  publicEndpoint: { address: string; hostPort: number } | null,
  password = '***',
  allowUnverified = false,
  secretNames: readonly string[] = []
): TemplateConnection | null {
  const t = containerTemplate(templateId)
  if (!t) return null
  const port = spec.ports.find((p) => p.name === t.port.name)?.containerPort ?? t.port.containerPort
  const host = `${name}.internal`
  const hostOf = (address: string) => (address.includes(':') ? `[${address}]` : address)
  const databaseInput = t.inputs.database
  const database = databaseInput?.env
    ? (spec.env.find((entry) => entry.name === databaseInput.env)?.value ??
      String(databaseInput.default ?? 'app'))
    : undefined
  const declaredUser = t.outputs.user?.value ?? ''
  // PostgreSQL containers created before the template generated a server
  // certificate start without TLS, so a `sslmode=require` URL could never
  // connect to them; they get no public form until redeployed from the
  // current template.
  const hasServerTls = (spec.command ?? []).some((part) => part.includes('-c ssl=on'))
  const vars: Record<string, string> = {
    host,
    port: String(port),
    user: connectionUser(templateId, declaredUser, spec, secretNames),
    password,
    database: database ?? '',
  }
  if (publicEndpoint) {
    vars.publicAddress = publicEndpoint.address
    vars.publicHost = hostOf(publicEndpoint.address)
    vars.publicPort = String(publicEndpoint.hostPort)
  }
  const render = (template: string) =>
    template.replaceAll(/\$\{([A-Za-z]+)\}/g, (_, key: string) => vars[key] ?? '')
  const internal = render(t.outputs.url.internal ?? '')
  // Templates that cannot offer a verified-TLS public path (Redis, MongoDB,
  // MariaDB) omit the public form entirely; rendering it anyway would hand out
  // credentials over a cleartext endpoint. MySQL only carries an
  // `unverifiedPublic` form, rendered when the port owner opted in. Returning
  // null keeps credentials and client hints on the internal form instead of
  // rendering an empty string.
  const { url, cli: command } = t.outputs
  const legacyPlaintext = templateId === 'postgres' && !hasServerTls
  // TLS alone is not enough for the verified form: PostgreSQL containers
  // created before the platform CA still start with a self-signed certificate
  // from the data volume. They keep the explicit unverified opt-in, while new
  // containers carrying the two platform-issued secret files use verify-full.
  const managedServerTls =
    templateId === 'postgres' &&
    hasPostgresTlsSecretFiles(secretNames) &&
    postgresCommandUsesTlsSecretFiles(spec.command)
  const form = legacyPlaintext
    ? null
    : managedServerTls && url.public
      ? 'public'
      : allowUnverified
        ? 'unverifiedPublic'
        : null
  const pattern = form && url[form]
  const publicUrl = publicEndpoint && pattern ? render(pattern) : null
  vars.internalUrl = internal
  if (publicUrl) vars.publicUrl = publicUrl
  const cli = render((publicUrl && form ? command[form] : undefined) ?? command.internal ?? '')
  return { internal, public: publicUrl, cli }
}

/** Public catalog entry (GET container-templates). */
export function templateCatalogEntry(t: ContainerTemplate) {
  const databaseInput = t.inputs.database
  const persistenceInput = t.inputs.persistence
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    license: t.license,
    minEngine: t.minEngine,
    versions: t.versions.map((v) => ({
      major: v.major,
      image: v.image,
      default: v.default === true,
      ...(v.note ? { note: v.note } : {}),
      ...(v.retired ? { retired: { ...v.retired } } : {}),
    })),
    defaults: {
      volumeGb: t.defaultVolumeGb,
      instance: t.defaultInstance,
      ...(databaseInput ? { database: databaseInput.default } : {}),
      ...(persistenceInput?.supported ? { persistence: persistenceInput.default ?? true } : {}),
    },
    port: { ...t.port, protocol: 'tcp' as const },
    inputs: t.inputs,
    outputs: t.outputs,
  }
}
