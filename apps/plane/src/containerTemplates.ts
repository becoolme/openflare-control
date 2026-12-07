/**
 * Standalone container templates (containers-templates-design).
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
import { OfControlError } from 'openflare-control'
import { z } from 'zod'
import { containerName, type CreateContainerInput, type ContainerSpec } from './containerSpec.js'

export type ContainerTemplateId = 'postgres' | 'redis' | 'mysql' | 'mariadb' | 'mongodb'

export interface ContainerTemplateVersion {
  readonly major: string
  readonly image: string
  readonly default?: boolean
  readonly note?: string
}

export interface ContainerTemplate {
  readonly id: ContainerTemplateId
  readonly name: string
  readonly description: string
  readonly license: string
  /** Repository the image must stay on (Docker Hub official image). */
  readonly repository: string
  readonly versions: readonly ContainerTemplateVersion[]
  readonly port: { readonly name: string; readonly containerPort: number }
  readonly defaultVolumeGb: number
  readonly defaultInstance: string
  /** Env var holding the generated password. */
  readonly passwordSecret: string
}

export const CONTAINER_TEMPLATES: readonly ContainerTemplate[] = [
  {
    id: 'postgres',
    name: 'PostgreSQL',
    description: 'PostgreSQL relational database (official image).',
    license: 'PostgreSQL License',
    repository: 'postgres',
    versions: [
      { major: '18', image: 'postgres:18', default: true },
      {
        major: '19',
        image: 'postgres:19',
        note: 'New major: some extensions (pgvector, PostGIS) may still lag.',
      },
    ],
    port: { name: 'pg', containerPort: 5432 },
    defaultVolumeGb: 10,
    defaultInstance: 'basic',
    passwordSecret: 'POSTGRES_PASSWORD',
  },
  {
    id: 'redis',
    name: 'Redis',
    description: 'Redis in-memory data store with AOF persistence (official image).',
    license: 'AGPLv3 / RSALv2 / SSPLv1',
    repository: 'redis',
    versions: [{ major: '8', image: 'redis:8', default: true }],
    port: { name: 'redis', containerPort: 6379 },
    defaultVolumeGb: 5,
    defaultInstance: 'basic',
    passwordSecret: 'REDIS_PASSWORD',
  },
  {
    id: 'mysql',
    name: 'MySQL',
    description:
      'MySQL relational database (official image). The generated password belongs to root, reachable from inside the cell network.',
    license: 'GPLv2',
    repository: 'mysql',
    versions: [
      { major: '8.4', image: 'mysql:8.4', default: true, note: 'LTS line.' },
      { major: '9', image: 'mysql:9', note: 'Innovation line: short support window.' },
    ],
    port: { name: 'mysql', containerPort: 3306 },
    defaultVolumeGb: 10,
    defaultInstance: 'basic',
    passwordSecret: 'MYSQL_ROOT_PASSWORD',
  },
  {
    id: 'mariadb',
    name: 'MariaDB',
    description:
      'MariaDB relational database (official image). The generated password belongs to root, reachable from inside the cell network.',
    license: 'GPLv2',
    repository: 'mariadb',
    versions: [
      {
        major: '11.8',
        image: 'mariadb:11.8',
        default: true,
        note: 'LTS line (supported until 2033).',
      },
      { major: '11.4', image: 'mariadb:11.4', note: 'LTS line (supported until 2029).' },
    ],
    port: { name: 'mysql', containerPort: 3306 },
    defaultVolumeGb: 10,
    defaultInstance: 'basic',
    passwordSecret: 'MARIADB_ROOT_PASSWORD',
  },
  {
    id: 'mongodb',
    name: 'MongoDB',
    description:
      'MongoDB document database (official image, standalone node). The generated password belongs to the root user.',
    license: 'SSPLv1',
    repository: 'mongo',
    versions: [
      { major: '8', image: 'mongo:8', default: true },
      { major: '7', image: 'mongo:7', note: 'Previous major line.' },
    ],
    port: { name: 'mongo', containerPort: 27017 },
    defaultVolumeGb: 10,
    defaultInstance: 'basic',
    passwordSecret: 'MONGO_INITDB_ROOT_PASSWORD',
  },
]

export function containerTemplate(id: string): ContainerTemplate | undefined {
  return CONTAINER_TEMPLATES.find((t) => t.id === id)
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
        id: z.enum(['postgres', 'redis', 'mysql', 'mariadb', 'mongodb']),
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
  password: string = generateTemplatePassword()
): ExpandedTemplate {
  const t = containerTemplate(input.template.id)!
  const version = t.versions.find((v) => v.major === input.template.major)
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
  if (t.id === 'redis' && opts.database !== undefined)
    throw new OfControlError(400, 'Invalid request: templateInput.database does not apply to Redis')
  if (t.id !== 'redis' && opts.persistence === false)
    throw new OfControlError(400, `Invalid request: ${t.name} always keeps its data volume`)
  const persistent = opts.persistence !== false
  const volumeGb = opts.volumeGb ?? t.defaultVolumeGb
  const port = { ...t.port, protocol: 'tcp' as const }
  const healthCheck = {
    kind: 'tcp' as const,
    portName: t.port.name,
    intervalSecs: 10,
    timeoutSecs: 5,
    retries: 3,
    // MySQL/MariaDB/PostgreSQL initialise a cluster on first boot, which
    // takes a while on small instances; MongoDB and Redis are fast.
    startPeriodSecs: t.id === 'postgres' || t.id === 'mysql' || t.id === 'mariadb' ? 30 : 10,
  }
  const common = {
    name: input.name,
    ...(input.project ? { project: input.project } : {}),
    ...(input.environment ? { environment: input.environment } : {}),
    image: `${t.repository}:${tag}`,
    ports: [port],
    instance: input.instance ?? t.defaultInstance,
    replicas: 1,
    healthCheck,
    restartPolicy: 'always' as const,
    secrets: [{ name: t.passwordSecret, value: password }],
  }
  const database = opts.database ?? 'app'
  let body: CreateContainerInput
  switch (t.id) {
    case 'postgres':
      body = {
        ...common,
        env: [
          { name: 'POSTGRES_USER', value: 'postgres' },
          { name: 'POSTGRES_DB', value: database },
        ],
        // PG 18+ images keep PGDATA under /var/lib/postgresql/<major>/docker;
        // mounting the parent keeps majors apart on the same volume.
        volumes: [{ name: 'data', mountPath: '/var/lib/postgresql', sizeGb: volumeGb }],
      }
      break
    case 'redis':
      body = {
        ...common,
        // The official image does not read a password from env; `exec`
        // keeps redis-server as PID 1 so it receives signals.
        command: [
          'sh',
          '-c',
          persistent
            ? 'exec redis-server --appendonly yes --requirepass "$REDIS_PASSWORD"'
            : 'exec redis-server --save "" --appendonly no --requirepass "$REDIS_PASSWORD"',
        ],
        volumes: persistent ? [{ name: 'data', mountPath: '/data', sizeGb: volumeGb }] : [],
      }
      break
    case 'mysql':
    case 'mariadb': {
      // Both images accept the MYSQL_* names; MariaDB additionally documents
      // MARIADB_* aliases, which are the spelling that will outlive the
      // compatibility ones. Root stays reachable because the database is a
      // network service inside the cell; exposure beyond the environment is
      // governed by the network policy, not by localhost binding.
      const prefix = t.id === 'mysql' ? 'MYSQL' : 'MARIADB'
      body = {
        ...common,
        env: [
          { name: `${prefix}_DATABASE`, value: database },
          { name: `${prefix}_ROOT_HOST`, value: '%' },
        ],
        volumes: [{ name: 'data', mountPath: '/var/lib/mysql', sizeGb: volumeGb }],
      }
      break
    }
    case 'mongodb':
      body = {
        ...common,
        env: [
          { name: 'MONGO_INITDB_ROOT_USERNAME', value: 'root' },
          { name: 'MONGO_INITDB_DATABASE', value: database },
        ],
        volumes: [{ name: 'data', mountPath: '/data/db', sizeGb: volumeGb }],
      }
      break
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

/** Connection strings for a template container; `password` defaults to a mask. */
export function templateConnection(
  templateId: string,
  name: string,
  spec: Pick<ContainerSpec, 'env' | 'ports'>,
  publicEndpoint: { address: string; hostPort: number } | null,
  password = '***'
): TemplateConnection | null {
  const t = containerTemplate(templateId)
  if (!t) return null
  const port = spec.ports.find((p) => p.name === t.port.name)?.containerPort ?? t.port.containerPort
  const host = `${name}.internal`
  const hostOf = (address: string) => (address.includes(':') ? `[${address}]` : address)
  const target = publicEndpoint
    ? { h: hostOf(publicEndpoint.address), p: publicEndpoint.hostPort }
    : { h: host, p: port }
  if (t.id === 'postgres') {
    const db = spec.env.find((e) => e.name === 'POSTGRES_DB')?.value ?? 'postgres'
    const user = spec.env.find((e) => e.name === 'POSTGRES_USER')?.value ?? 'postgres'
    const internal = `postgres://${user}:${password}@${host}:${port}/${db}`
    const pub = publicEndpoint
      ? `postgres://${user}:${password}@${hostOf(publicEndpoint.address)}:${publicEndpoint.hostPort}/${db}?sslmode=prefer`
      : null
    return { internal, public: pub, cli: `psql "${pub ?? internal}"` }
  }
  if (t.id === 'mysql' || t.id === 'mariadb') {
    const prefix = t.id === 'mysql' ? 'MYSQL' : 'MARIADB'
    const db = spec.env.find((e) => e.name === `${prefix}_DATABASE`)?.value ?? 'app'
    const internal = `mysql://root:${password}@${host}:${port}/${db}`
    const pub = publicEndpoint
      ? `mysql://root:${password}@${hostOf(publicEndpoint.address)}:${publicEndpoint.hostPort}/${db}`
      : null
    const client = t.id === 'mysql' ? 'mysql' : 'mariadb'
    return {
      internal,
      public: pub,
      cli: `${client} -h ${target.h} -P ${target.p} -u root -p'${password}' ${db}`,
    }
  }
  if (t.id === 'mongodb') {
    const db = spec.env.find((e) => e.name === 'MONGO_INITDB_DATABASE')?.value ?? 'app'
    const internal = `mongodb://root:${password}@${host}:${port}/${db}?authSource=admin&directConnection=true`
    const pub = publicEndpoint
      ? `mongodb://root:${password}@${hostOf(publicEndpoint.address)}:${publicEndpoint.hostPort}/${db}?authSource=admin&directConnection=true`
      : null
    return { internal, public: pub, cli: `mongosh "${pub ?? internal}"` }
  }
  const internal = `redis://:${password}@${host}:${port}`
  const pub = publicEndpoint
    ? `redis://:${password}@${hostOf(publicEndpoint.address)}:${publicEndpoint.hostPort}`
    : null
  return {
    internal,
    public: pub,
    cli: `redis-cli -h ${target.h} -p ${target.p} -a '${password}'`,
  }
}

/** Public catalog entry (GET container-templates). */
export function templateCatalogEntry(t: ContainerTemplate) {
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    license: t.license,
    versions: t.versions.map((v) => ({
      major: v.major,
      image: v.image,
      default: v.default === true,
      ...(v.note ? { note: v.note } : {}),
    })),
    defaults: {
      volumeGb: t.defaultVolumeGb,
      instance: t.defaultInstance,
      ...(t.id === 'redis' ? { persistence: true } : { database: 'app' }),
    },
    port: { ...t.port, protocol: 'tcp' as const },
  }
}
