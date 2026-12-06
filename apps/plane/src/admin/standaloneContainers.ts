/**
 * Standalone containers management API (containers-unified-design §5.3).
 *
 * A standalone container lives in one project environment. Every change to
 * what the cell runs — image, ports, env vars, secrets, instance, restart —
 * becomes a new immutable deployment row and is published in the same cell
 * transaction as the mutation (`mutateCellAndPublish`). The publication
 * target is the container id, so a container the cell would exclude fails
 * the request instead of silently not running.
 */
import type { Context, Hono } from 'hono'
import { randomBytes } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { VrtControlError, type VrtCellCapabilities } from 'openflare-control'
import { listLogs, logQuery } from './logs.js'
import {
  type AdminDeps,
  type Row,
  claimHostname,
  defaultHostnameFor,
  iso,
  isUniqueViolation,
  normalizeHostname,
  parse,
  readJson,
  readJsonOrEmpty,
  requireTeam,
  rows,
  s,
  validateCustomHostname,
  withAdvisoryLocks,
  workerId,
} from './context.js'
import { mutateCellAndPublish } from '../publish.js'
import type { Series } from '../metrics/types.js'
import {
  CONTAINER_VOLUME_RETENTION_MS,
  type ContainerSpec,
  assertContainerSpec,
  createContainerInput,
  domainEntry,
  envName,
  envValue,
  patchContainerInput,
  publicSpec,
  specFromCreate,
  specFromPatch,
} from '../containerSpec.js'
import { createImageDigestResolver, type ResolveImageDigest } from '../imageResolver.js'
import { loadRegistryCredential } from './registryCredentials.js'
import { containerRuntimeOf, type ContainerRuntimeView } from '../containerStatus.js'
import {
  DEFAULT_ENVIRONMENT,
  assertEnvironmentNameFree,
  ensureEnvironment,
  extraResourceCounters,
  graphContributors,
  projectAudit,
  projectLockKey,
} from './projects.js'

type Db = AdminDeps | PoolClient

const DAY_MS = 86_400_000
const MAX_METRICS_SPAN_MS = 365 * DAY_MS

const metricsQuery = z.object({
  instance: z.string().min(1).max(128).optional(),
  from: z.coerce.number().int().nonnegative().safe().optional(),
  to: z.coerce.number().int().nonnegative().safe().optional(),
  step: z.coerce.number().int().min(1000).safe().optional(),
})

const CONTAINER_METRICS = [
  'memory_bytes',
  'memory_max_bytes',
  'net_rx_bytes',
  'net_tx_bytes',
  'blk_read_bytes',
  'blk_write_bytes',
] as const

const newContainerId = () => 'ctr_' + randomBytes(10).toString('hex')
const newDeploymentId = () => 'dep_' + randomBytes(10).toString('hex')
const newVolumeId = () => 'vol_' + randomBytes(10).toString('hex')

const notFound = () => new VrtControlError(404, 'Container not found', 'VRT_CONTAINER_NOT_FOUND')

export function actorOf(c: Context): string {
  const member = c.get('member') as { login?: string } | undefined
  if (member?.login) return member.login
  const apiKey = c.get('apiKey') as { id?: string } | undefined
  if (apiKey?.id) return `apikey:${apiKey.id}`
  return 'admin'
}

export async function writeAudit(
  db: Db,
  c: Context,
  event: {
    teamId: string
    action: string
    targetKind: string
    targetId: string
    detail?: Record<string, unknown>
  }
): Promise<void> {
  await rows(
    db,
    `insert into plane_audit_events (team_id, actor, action, target_kind, target_id, detail)
     values ($1,$2,$3,$4,$5,$6)`,
    [
      event.teamId,
      actorOf(c),
      event.action,
      event.targetKind,
      event.targetId,
      JSON.stringify(event.detail ?? {}),
    ]
  )
}

/** Refuse before writing anything when the cell never ACKed the feature. The
 * publication path re-checks (store.standaloneState), but tests and planes
 * without signing never publish, so the API enforces it directly. */
async function assertCapability(db: Db, cell: string): Promise<void> {
  const [row] = await rows(db, 'select capabilities from plane_cells where cluster_id=$1', [cell])
  if ((row?.capabilities as VrtCellCapabilities | null)?.standaloneContainers !== true)
    throw new VrtControlError(
      409,
      'Cell lacks capability: standaloneContainers',
      'standalone_containers_unsupported'
    )
}

async function loadContainer(
  db: Db,
  team: string,
  cell: string,
  name: string,
  lock = false
): Promise<Row> {
  const [row] = await rows(
    db,
    `select c.*, d.spec, e.name as environment_name, p.name as project_name, e.environment_id
       from plane_containers c
       left join plane_container_deployments d on d.deployment_id=c.active_deployment_id
       join plane_project_environments e on e.environment_id=c.environment_id
       join plane_projects p on p.project_id=e.project_id
      where c.team_id=$1 and c.cluster_id=$2 and c.name=$3 and c.deleted_at is null
      ${lock ? 'for update of c' : ''}`,
    [team, cell, name]
  )
  if (!row) throw notFound()
  return row
}

async function secretKeys(db: Db, containerId: string): Promise<Row[]> {
  return rows(
    db,
    'select key, as_file from plane_container_secrets where container_id=$1 order by key',
    [containerId]
  )
}

async function hostnamesOf(db: Db, containerIds: string[]): Promise<Map<string, Row[]>> {
  const out = new Map<string, Row[]>()
  if (containerIds.length === 0) return out
  const list = await rows(
    db,
    `select container_id, hostname, container_port, status, kind,
            verification_token, verification_expires_at
       from plane_hostnames where container_id = any($1::text[]) order by hostname`,
    [containerIds]
  )
  for (const r of list) {
    const id = s(r.container_id)
    out.set(id, [...(out.get(id) ?? []), r])
  }
  return out
}

const mapHostname = (r: Row) => ({
  hostname: s(r.hostname),
  portName: s(r.container_port),
  status: s(r.status),
  kind: s(r.kind),
  ...(r.verification_token && r.status === 'PENDING'
    ? {
        verification: {
          name: `_openflare.${s(r.hostname)}`,
          value: s(r.verification_token),
          expiresAt: iso(r.verification_expires_at),
        },
      }
    : {}),
})

function mapContainer(
  r: Row,
  hostnames: Row[],
  secrets: Row[],
  runtime: ContainerRuntimeView | null
) {
  return {
    containerId: s(r.container_id),
    name: s(r.name),
    teamId: s(r.team_id),
    cellId: s(r.cluster_id),
    projectName: s(r.project_name),
    environmentName: s(r.environment_name),
    environmentId: s(r.environment_id),
    status: s(r.status),
    activeDeploymentId: r.active_deployment_id == null ? null : s(r.active_deployment_id),
    spec: r.spec ? publicSpec(r.spec as ContainerSpec) : null,
    hostnames: hostnames.map(mapHostname),
    secrets: secrets.map((x) => s(x.key)),
    /** Runner-reported state; null until the cell first reports it. */
    runtime,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  }
}

const mapDeployment = (r: Row, activeId: string | null) => ({
  deploymentId: s(r.deployment_id),
  cause: s(r.cause),
  createdBy: r.created_by == null ? null : s(r.created_by),
  createdAt: iso(r.created_at),
  active: s(r.deployment_id) === activeId,
  spec: publicSpec(r.spec as ContainerSpec),
})

async function viewOf(db: Db, team: string, cell: string, name: string) {
  const row = await loadContainer(db, team, cell, name)
  const id = s(row.container_id)
  const [hosts, secrets, runtime] = await Promise.all([
    hostnamesOf(db, [id]),
    secretKeys(db, id),
    containerRuntimeOf(db, [id]),
  ])
  return mapContainer(row, hosts.get(id) ?? [], secrets, runtime.get(id) ?? null)
}

async function insertDeployment(
  client: PoolClient,
  containerId: string,
  spec: ContainerSpec,
  cause: string,
  actor: string
): Promise<Row> {
  const [dep] = await rows(
    client,
    `insert into plane_container_deployments (deployment_id, container_id, spec, cause, created_by)
     values ($1,$2,$3,$4,$5) returning *`,
    [newDeploymentId(), containerId, JSON.stringify(spec), cause, actor]
  )
  await client.query(
    'update plane_containers set active_deployment_id=$2, updated_at=now() where container_id=$1',
    [containerId, dep!.deployment_id]
  )
  return dep!
}

/** Ports a routed hostname points at may not disappear from the spec. */
async function assertRoutedPortsKept(
  client: PoolClient,
  containerId: string,
  spec: ContainerSpec
): Promise<void> {
  const names = new Set(spec.ports.map((p) => p.name))
  const used = await rows(
    client,
    'select hostname, container_port from plane_hostnames where container_id=$1',
    [containerId]
  )
  const orphan = used.find((h) => !names.has(s(h.container_port)))
  if (orphan)
    throw new VrtControlError(
      409,
      `Port '${s(orphan.container_port)}' is routed by ${s(orphan.hostname)}; remove the domain first`,
      'VRT_CONTAINER_PORT_IN_USE'
    )
}

async function issueChallenge(client: PoolClient, hostnameId: string) {
  const [challenge] = (
    await client.query(
      `update plane_hostnames set
         verification_token=case when verification_expires_at > now() then verification_token else $2 end,
         verification_expires_at=case when verification_expires_at > now() then verification_expires_at else now()+interval '24 hours' end
       where id=$1 and verified_at is null and kind='CUSTOM'
       returning hostname, verification_token, verification_expires_at`,
      [hostnameId, randomBytes(24).toString('base64url')]
    )
  ).rows as Row[]
  return challenge
    ? {
        name: `_openflare.${s(challenge.hostname)}`,
        value: s(challenge.verification_token),
        expiresAt: iso(challenge.verification_expires_at),
      }
    : null
}

const containerLock = (team: string, cell: string, name: string) => async (client: PoolClient) => {
  await client.query('select pg_advisory_xact_lock(hashtext($1))', [
    `plane-container:${team}:${cell}:${name}`,
  ])
}

export function registerStandaloneContainers(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/teams/:teamId/containers'
  const resolveDigest: ResolveImageDigest = deps.resolveImageDigest ?? createImageDigestResolver()
  /** Resolve with the team's own credential (422 when the ref is foreign or
   * unknown, or the image is outside its scope). */
  const resolveImage = async (team: string, image: string, credentialRef?: string | null) =>
    resolveDigest(
      image,
      credentialRef
        ? {
            credentialRef,
            credential: await loadRegistryCredential(deps, deps, team, credentialRef),
          }
        : undefined
    )
  const customHost = (hostname: string) =>
    validateCustomHostname(hostname, {
      workerBaseDomain: deps.defaultWorkerDomain,
      reservedWorkerLabels: deps.reservedWorkerLabels,
      previewDomain: deps.previewDomain,
    })

  /**
   * Run a mutation of one existing container: per-container xact lock, row
   * lock, capability check, publication targeted at the container.
   */
  async function mutateContainer<T>(
    c: Context,
    cause: string,
    fn: (client: PoolClient, row: Row, revision: number | null) => Promise<T>,
    opts: { allocateRevisionFirst?: boolean } = {}
  ): Promise<{ result: T; revision: number | null }> {
    const {
      cellId: cell,
      teamId: team,
      name,
    } = c.req.param() as { cellId: string; teamId: string; name: string }
    const [pre] = await rows(
      deps,
      `select container_id from plane_containers
        where team_id=$1 and cluster_id=$2 and name=$3 and deleted_at is null`,
      [team, cell, name]
    )
    if (!pre) throw notFound()
    return mutateCellAndPublish(
      deps,
      {
        cellId: cell,
        cause,
        target: opts.allocateRevisionFirst
          ? { requestTeamId: team }
          : { workerId: s(pre.container_id), requestTeamId: team },
        beforeCellLock: containerLock(team, cell, name),
        allocateRevisionFirst: opts.allocateRevisionFirst,
      },
      async (client, _tx, revision) => {
        await assertCapability(client, cell)
        const row = await loadContainer(client, team, cell, name, true)
        return fn(client, row, revision)
      }
    )
  }

  /** New deployment from a spec transform; validates against current secrets. */
  async function redeploy(
    c: Context,
    cause: string,
    next: (
      spec: ContainerSpec,
      client: PoolClient,
      row: Row
    ) => Promise<ContainerSpec> | ContainerSpec,
    audit: { action: string; detail?: (spec: ContainerSpec) => Record<string, unknown> }
  ) {
    const team = c.req.param('teamId')!
    return mutateContainer(c, cause, async (client, row) => {
      const id = s(row.container_id)
      const spec = await next(row.spec as ContainerSpec, client, row)
      const secrets = await secretKeys(client, id)
      assertContainerSpec(
        spec,
        secrets.map((x) => s(x.key))
      )
      await assertRoutedPortsKept(client, id, spec)
      const dep = await insertDeployment(client, id, spec, cause, actorOf(c))
      await writeAudit(client, c, {
        teamId: team,
        action: audit.action,
        targetKind: 'container',
        targetId: id,
        detail: { deploymentId: s(dep.deployment_id), ...(audit.detail?.(spec) ?? {}) },
      })
      return dep
    })
  }

  // ---------------------------------------------------------------- create
  app.post(base, async (c) => {
    const { cellId: cell, teamId: team } = c.req.param()
    const body = parse(createContainerInput, await readJson(c))
    await requireTeam(deps, team)
    await assertCapability(deps, cell)
    const image = await resolveImage(team, body.image, body.imageCredentialRef)
    const spec = specFromCreate(body, image)
    const secrets = body.secrets ?? []
    const secretNames = secrets.map((x) => x.name)
    if (new Set(secretNames).size !== secretNames.length)
      throw new VrtControlError(400, 'Invalid request: duplicate secret')
    assertContainerSpec(spec, secretNames)
    const portNames = new Set(spec.ports.map((p) => p.name))
    const domains = (body.domains ?? []).map((d) => {
      if (!portNames.has(d.portName))
        throw new VrtControlError(400, `Invalid request: domains.portName '${d.portName}'`)
      return { hostname: customHost(d.hostname), portName: d.portName }
    })
    let managed: string | null = null
    if (body.autoDomain === true) {
      managed = defaultHostnameFor(deps, body.name)
      if (!managed)
        throw new VrtControlError(
          400,
          'autoDomain requires a configured default domain and a non-reserved name'
        )
    }
    const containerId = newContainerId()
    const project = body.project ?? body.name
    const environment = body.environment ?? DEFAULT_ENVIRONMENT
    const mutation = await withAdvisoryLocks(deps, [projectLockKey(team)], (lockClient) =>
      mutateCellAndPublish(
        deps,
        {
          cellId: cell,
          cause: 'CONTAINER_DEPLOY',
          target: { workerId: containerId, requestTeamId: team },
          client: lockClient,
          beforeCellLock: containerLock(team, cell, body.name),
        },
        async (client) => {
          await assertCapability(client, cell)
          const [worker] = await rows(
            client,
            `select 1 from plane_workers where id=$1 and cluster_id=$2 and status<>'DELETED'`,
            [workerId(team, body.name), cell]
          )
          if (worker)
            throw new VrtControlError(
              409,
              `A worker named '${body.name}' already exists on this cell`,
              'VRT_CONTAINER_EXISTS'
            )
          const env = await ensureEnvironment(client, team, project, environment)
          await assertEnvironmentNameFree(client, env.environmentId, body.name)
          try {
            await client.query('savepoint ctr_insert')
            await client.query(
              `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
               values ($1,$2,$3,$4,$5)`,
              [containerId, team, cell, env.environmentId, body.name]
            )
            await client.query('release savepoint ctr_insert')
          } catch (error) {
            if (!isUniqueViolation(error)) throw error
            await client.query('rollback to savepoint ctr_insert')
            throw new VrtControlError(
              409,
              `Container '${body.name}' already exists`,
              'VRT_CONTAINER_EXISTS'
            )
          }
          for (const v of spec.volumes)
            await client.query(
              `insert into plane_container_volumes (volume_id, container_id, team_id, cluster_id, name, size_gb)
               values ($1,$2,$3,$4,$5,$6)`,
              [newVolumeId(), containerId, team, cell, v.name, v.sizeGb]
            )
          for (const sec of secrets)
            await client.query(
              `insert into plane_container_secrets (container_id, key, value, as_file)
               values ($1,$2,$3,$4)`,
              [containerId, sec.name, deps.secrets.encrypt(sec.value), sec.asFile === true]
            )
          const deployment = await insertDeployment(client, containerId, spec, 'CREATE', actorOf(c))
          if (managed)
            await claimHostname(client, {
              containerId,
              containerPort: spec.ports[0]!.name,
              hostname: managed,
              kind: 'MANAGED',
              status: 'VERIFIED',
            })
          for (const d of domains) {
            const claim = await claimHostname(client, {
              containerId,
              containerPort: d.portName,
              hostname: d.hostname,
              kind: 'CUSTOM',
              status: 'PENDING',
            })
            await issueChallenge(client, claim.id)
          }
          await writeAudit(client, c, {
            teamId: team,
            action: 'container.create',
            targetKind: 'container',
            targetId: containerId,
            detail: {
              name: body.name,
              project: env.projectName,
              environment: env.name,
              deploymentId: s(deployment.deployment_id),
              image: spec.image,
              secrets: secretNames,
              domains: [...(managed ? [managed] : []), ...domains.map((d) => d.hostname)],
            },
          })
          return deployment
        }
      )
    )
    const container = await viewOf(deps, team, cell, body.name)
    return c.json(
      {
        data: {
          container,
          deployment: mapDeployment(mutation.result, container.activeDeploymentId),
          revision: mutation.revision,
        },
      },
      201
    )
  })

  // ----------------------------------------------------------------- read
  app.get(base, async (c) => {
    const { cellId: cell, teamId: team } = c.req.param()
    const list = await rows(
      deps,
      `select c.*, d.spec, e.name as environment_name, p.name as project_name
         from plane_containers c
         left join plane_container_deployments d on d.deployment_id=c.active_deployment_id
         join plane_project_environments e on e.environment_id=c.environment_id
         join plane_projects p on p.project_id=e.project_id
        where c.team_id=$1 and c.cluster_id=$2 and c.deleted_at is null
        order by c.name`,
      [team, cell]
    )
    const ids = list.map((r) => s(r.container_id))
    const [hosts, runtime] = await Promise.all([
      hostnamesOf(deps, ids),
      containerRuntimeOf(deps, ids),
    ])
    const secrets = ids.length
      ? await rows(
          deps,
          'select container_id, key from plane_container_secrets where container_id = any($1::text[]) order by key',
          [ids]
        )
      : []
    return c.json({
      data: {
        containers: list.map((r) =>
          mapContainer(
            r,
            hosts.get(s(r.container_id)) ?? [],
            secrets.filter((x) => x.container_id === r.container_id),
            runtime.get(s(r.container_id)) ?? null
          )
        ),
      },
    })
  })

  app.get(`${base}/:name`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    return c.json({ data: { container: await viewOf(deps, team, cell, name) } })
  })

  // ---------------------------------------------------------------- update
  async function deployFromPatch(c: Context, cause: string, action: string) {
    const {
      cellId: cell,
      teamId: team,
      name,
    } = c.req.param() as { cellId: string; teamId: string; name: string }
    const patch = parse(patchContainerInput, await readJsonOrEmpty(c))
    const current = await loadContainer(deps, team, cell, name)
    const currentSpec = current.spec as ContainerSpec | null
    const credentialRef =
      patch.imageCredentialRef === undefined
        ? currentSpec?.imageCredentialRef
        : patch.imageCredentialRef
    // A new image or a new credential re-checks ownership and scope against
    // the image the deployment will run.
    const image =
      patch.image === undefined && patch.imageCredentialRef === undefined
        ? undefined
        : await resolveImage(team, patch.image ?? currentSpec?.image ?? '', credentialRef)
    const mutation = await redeploy(c, cause, (spec) => specFromPatch(spec, patch, image), {
      action,
      detail: () => ({ fields: Object.keys(patch) }),
    })
    const container = await viewOf(deps, team, cell, name)
    return {
      container,
      deployment: mapDeployment(mutation.result, container.activeDeploymentId),
      revision: mutation.revision,
    }
  }

  app.patch(`${base}/:name`, async (c) =>
    c.json({ data: await deployFromPatch(c, 'UPDATE', 'container.update') })
  )

  // ----------------------------------------------------------- deployments
  app.post(`${base}/:name/deployments`, async (c) =>
    c.json({ data: await deployFromPatch(c, 'DEPLOY', 'container.deploy') }, 201)
  )

  app.get(`${base}/:name/deployments`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const list = await rows(
      deps,
      `select * from plane_container_deployments where container_id=$1
        order by created_at desc, deployment_id desc limit 100`,
      [row.container_id]
    )
    const active = row.active_deployment_id == null ? null : s(row.active_deployment_id)
    return c.json({ data: { deployments: list.map((d) => mapDeployment(d, active)) } })
  })

  app.post(`${base}/:name/rollback`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const body = parse(
      z.object({ deploymentId: z.string().min(1).max(64) }).strict(),
      await readJson(c)
    )
    const mutation = await redeploy(
      c,
      'ROLLBACK',
      async (_spec, client, row) => {
        const [target] = await rows(
          client,
          'select spec from plane_container_deployments where deployment_id=$1 and container_id=$2',
          [body.deploymentId, row.container_id]
        )
        if (!target)
          throw new VrtControlError(404, 'Deployment not found', 'VRT_DEPLOYMENT_NOT_FOUND')
        return target.spec as ContainerSpec
      },
      { action: 'container.rollback', detail: () => ({ from: body.deploymentId }) }
    )
    const container = await viewOf(deps, team, cell, name)
    return c.json({
      data: {
        container,
        deployment: mapDeployment(mutation.result, container.activeDeploymentId),
        revision: mutation.revision,
      },
    })
  })

  app.post(`${base}/:name/restart`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const mutation = await redeploy(c, 'RESTART', (spec) => spec, { action: 'container.restart' })
    const container = await viewOf(deps, team, cell, name)
    return c.json({
      data: {
        container,
        deployment: mapDeployment(mutation.result, container.activeDeploymentId),
        revision: mutation.revision,
      },
    })
  })

  // Runner spools stdout/stderr per instance; cell-controller ships them into
  // plane_logs under worker id `ctr:<containerId>` (one boot id per instance).
  app.get(`${base}/:name/logs`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    // The owner is pinned to this container; a workerId query param is ignored.
    const q = parse(logQuery, c.req.query())
    const row = await loadContainer(deps, team, cell, name)
    return c.json({ data: await listLogs(deps, cell, `ctr:${s(row.container_id)}`, q) })
  })

  // ------------------------------------------------------------------ vars
  app.get(`${base}/:name/vars`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const env = (row.spec as ContainerSpec | null)?.env ?? []
    return c.json({
      data: {
        vars: [...env]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((e) => ({ key: e.name, value: e.value })),
      },
    })
  })

  app.put(`${base}/:name/vars/:key`, async (c) => {
    const k = parse(envName, c.req.param('key'))
    const body = parse(z.object({ value: envValue }).strict(), await readJson(c))
    const mutation = await redeploy(
      c,
      'CONFIG',
      (spec) => ({
        ...spec,
        env: [...spec.env.filter((e) => e.name !== k), { name: k, value: body.value }],
      }),
      { action: 'container.vars.set', detail: () => ({ key: k }) }
    )
    return c.json({ data: { key: k, value: body.value, revision: mutation.revision } })
  })

  app.delete(`${base}/:name/vars/:key`, async (c) => {
    const k = c.req.param('key')
    const mutation = await redeploy(
      c,
      'CONFIG',
      (spec) => ({ ...spec, env: spec.env.filter((e) => e.name !== k) }),
      { action: 'container.vars.delete', detail: () => ({ key: k }) }
    )
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })

  // --------------------------------------------------------------- secrets
  app.get(`${base}/:name/secrets`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const keys = await secretKeys(deps, s(row.container_id))
    return c.json({ data: { keys: keys.map((x) => s(x.key)) } })
  })

  app.put(`${base}/:name/secrets/:key`, async (c) => {
    const k = parse(envName, c.req.param('key'))
    const body = parse(
      z.object({ value: envValue, asFile: z.boolean().optional() }).strict(),
      await readJson(c)
    )
    const mutation = await redeploy(
      c,
      'SECRETS',
      async (spec, client, row) => {
        await client.query(
          `insert into plane_container_secrets (container_id, key, value, as_file) values ($1,$2,$3,$4)
           on conflict (container_id, key) do update
             set value=excluded.value, as_file=excluded.as_file, updated_at=now()`,
          [row.container_id, k, deps.secrets.encrypt(body.value), body.asFile === true]
        )
        return spec
      },
      { action: 'container.secrets.set', detail: () => ({ keys: [k] }) }
    )
    return c.json({ data: { key: k, revision: mutation.revision } })
  })

  app.delete(`${base}/:name/secrets/:key`, async (c) => {
    const k = c.req.param('key')
    const mutation = await redeploy(
      c,
      'SECRETS',
      async (spec, client, row) => {
        await client.query('delete from plane_container_secrets where container_id=$1 and key=$2', [
          row.container_id,
          k,
        ])
        return spec
      },
      { action: 'container.secrets.delete', detail: () => ({ keys: [k] }) }
    )
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })

  // --------------------------------------------------------------- domains
  app.get(`${base}/:name/domains`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const hosts = await hostnamesOf(deps, [s(row.container_id)])
    return c.json({ data: { domains: (hosts.get(s(row.container_id)) ?? []).map(mapHostname) } })
  })

  app.post(`${base}/:name/domains`, async (c) => {
    const team = c.req.param('teamId')
    const body = parse(domainEntry, await readJson(c))
    const host = customHost(body.hostname)
    const mutation = await mutateContainer(c, 'CONFIG', async (client, row) => {
      const id = s(row.container_id)
      const spec = row.spec as ContainerSpec
      if (!spec.ports.some((p) => p.name === body.portName))
        throw new VrtControlError(400, `Invalid request: portName '${body.portName}'`)
      const claim = await claimHostname(client, {
        containerId: id,
        containerPort: body.portName,
        hostname: host,
        kind: 'CUSTOM',
        status: 'PENDING',
      })
      const verification =
        claim.status === 'VERIFIED' ? null : await issueChallenge(client, claim.id)
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.domain.bind',
        targetKind: 'container',
        targetId: id,
        detail: { hostname: host, portName: body.portName },
      })
      return { status: claim.status, ...(verification ? { verification } : {}) }
    })
    return c.json(
      {
        data: {
          hostname: host,
          portName: body.portName,
          ...mutation.result,
          revision: mutation.revision,
        },
      },
      201
    )
  })

  /** Additive to the contract: TXT verification of a custom domain, same
   * challenge as worker hostnames (`_openflare.<host>`). */
  app.post(`${base}/:name/domains/:hostname/verify`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const host = normalizeHostname(c.req.param('hostname'))
    const row = await loadContainer(deps, team, cell, name)
    const [challenge] = await rows(
      deps,
      `select id, verification_token from plane_hostnames
        where container_id=$1 and hostname=$2 and kind='CUSTOM' and verification_expires_at > now()`,
      [row.container_id, host]
    )
    if (!challenge?.verification_token)
      throw new VrtControlError(409, 'Attach this hostname to request a current TXT record')
    let records: string[][]
    try {
      const txtName = `_openflare.${host}`
      records = deps.resolveHostnameTxt
        ? await deps.resolveHostnameTxt(txtName)
        : await new Resolver({ timeout: 2000, tries: 2 }).resolveTxt(txtName)
    } catch {
      throw new VrtControlError(409, 'TXT record unavailable. Check DNS and retry.')
    }
    if (!records.some((r) => r.join('') === challenge.verification_token))
      throw new VrtControlError(409, 'TXT record does not match')
    const mutation = await mutateContainer(c, 'CONFIG', async (client, locked) => {
      const updated = await client.query(
        `update plane_hostnames set status='VERIFIED', verified_at=now(), last_checked_at=now(),
                verification_error=null, verification_token=null, verification_expires_at=null,
                tls_status=null, tls_error=null, tls_error_kind=null, tls_checked_at=null, cert_expires_at=null
          where id=$1 and container_id=$2 and verification_token=$3 and verification_expires_at > now()`,
        [challenge.id, locked.container_id, challenge.verification_token]
      )
      if (!updated.rowCount)
        throw new VrtControlError(409, 'Verification changed. Refresh the hostname.')
    })
    return c.json({ data: { hostname: host, status: 'VERIFIED', revision: mutation.revision } })
  })

  app.delete(`${base}/:name/domains/:hostname`, async (c) => {
    const team = c.req.param('teamId')
    const host = normalizeHostname(c.req.param('hostname'))
    const mutation = await mutateContainer(c, 'CONFIG', async (client, row) => {
      const deleted = await client.query(
        'delete from plane_hostnames where container_id=$1 and hostname=$2',
        [row.container_id, host]
      )
      if (!deleted.rowCount)
        throw new VrtControlError(404, 'Hostname not found', 'VRT_HOSTNAME_NOT_FOUND')
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.domain.unbind',
        targetKind: 'container',
        targetId: s(row.container_id),
        detail: { hostname: host },
      })
    })
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })

  // --------------------------------------------------------------- volumes
  app.get(`${base}/:name/volumes`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const spec = row.spec as ContainerSpec | null
    const list = await rows(
      deps,
      `select volume_id, name, size_gb, created_at from plane_container_volumes
        where container_id=$1 and deleted_at is null order by name`,
      [row.container_id]
    )
    return c.json({
      data: {
        volumes: list.map((v) => {
          const mount = spec?.volumes.find((m) => m.name === v.name)
          return {
            volumeId: s(v.volume_id),
            name: s(v.name),
            sizeGb: Number(v.size_gb),
            mountPath: mount?.mountPath ?? null,
            readOnly: mount?.readOnly === true,
            createdAt: iso(v.created_at),
          }
        }),
      },
    })
  })

  // --------------------------------------------------------------- metrics
  // Instances are summed unless `instance` narrows to one. `instances` comes
  // from a by-instance query over the same window: the store cannot list
  // label values.
  app.get(`${base}/:name/metrics`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const q = parse(metricsQuery, c.req.query())
    const to = q.to ?? Date.now()
    const from = q.from ?? to - DAY_MS
    if (from >= to) throw new VrtControlError(400, 'Invalid request: from must be before to')
    if (to - from > MAX_METRICS_SPAN_MS) {
      throw new VrtControlError(400, 'Invalid request: time range is limited to 365 days')
    }
    const containerId = s(row.container_id)
    // Cell-scoped like the route: while a container moves between cells both
    // cells report it under the same id, and summing them double-counts.
    const scope = { container_id: containerId, team_id: team, cell: s(row.cluster_id) }
    const window = { from, to, ...(q.step ? { step: q.step } : {}) }
    const stepMs = deps.metrics.stepFor('container', from, to, q.step)

    const byInstance = deps.metrics.query('container', {
      metric: 'memory_bytes',
      match: scope,
      ...window,
      groupBy: ['instance'],
    })
    const instances = [
      ...new Set(byInstance.map((x) => x.labels.instance).filter((i): i is string => !!i)),
    ].sort()

    const match = q.instance ? { ...scope, instance: q.instance } : scope
    const stored = deps.metrics.query('container', {
      metric: ['cpu_seconds', ...CONTAINER_METRICS],
      match,
      ...window,
      groupBy: [],
    })
    const cpu = stored.find((x) => x.metric === 'cpu_seconds')
    const series: Series[] = [
      ...(cpu
        ? [
            {
              metric: 'cpu_cores',
              labels: cpu.labels,
              points: cpu.points.map((p) => ({
                t: p.t,
                v: p.v === null ? null : p.v / (stepMs / 1000),
              })),
            },
          ]
        : []),
      ...CONTAINER_METRICS.flatMap((m) => stored.filter((x) => x.metric === m)),
    ]
    return c.json({
      data: {
        instances: q.instance ? instances.filter((i) => i === q.instance) : instances,
        series,
      },
    })
  })

  // ---------------------------------------------------------------- delete
  app.delete(`${base}/:name`, async (c) => {
    const { teamId: team, name } = c.req.param()
    const purge = c.req.query('purgeVolumes') === '1' || c.req.query('purgeVolumes') === 'true'
    const mutation = await mutateContainer(
      c,
      'CONTAINER_DELETE',
      async (client, row, revision) => {
        const id = s(row.container_id)
        const [ref] = await rows(
          client,
          `select w.name from plane_workers w
             join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
            where w.team_id=$1 and w.cluster_id=$2 and w.status<>'DELETED'
              and jsonb_typeof(v.row->'bindings')='array'
              and exists (select 1 from jsonb_array_elements(v.row->'bindings') b
                           where b->>'type'='SERVICE' and b->>'resourceId'=$3)
            limit 1`,
          [team, row.cluster_id, workerId(team, name)]
        )
        if (ref)
          throw new VrtControlError(
            409,
            `Container is bound by worker '${s(ref.name)}'; remove the service binding first`,
            'VRT_CONTAINER_REFERENCED'
          )
        await client.query(
          `update plane_containers set deleted_at=now(), status='DELETED', updated_at=now()
            where container_id=$1`,
          [id]
        )
        await client.query('delete from plane_hostnames where container_id=$1', [id])
        await client.query('delete from plane_container_secrets where container_id=$1', [id])
        const tombRevision = revision ?? 0
        await client.query(
          `insert into plane_container_deletions (team_id, cluster_id, container_id, revision)
           values ($1,$2,$3,$4)`,
          [team, row.cluster_id, id, tombRevision]
        )
        if (purge) {
          const purged = await rows(
            client,
            `update plane_container_volumes set deleted_at=now(), purged_at=now()
              where container_id=$1 and purged_at is null returning volume_id`,
            [id]
          )
          for (const v of purged)
            await client.query(
              `insert into plane_container_deletions (team_id, cluster_id, container_id, volume_id, revision)
               values ($1,$2,$3,$4,$5)`,
              [team, row.cluster_id, id, v.volume_id, tombRevision]
            )
        } else {
          await client.query(
            `update plane_container_volumes set deleted_at=now(), retain_until=$2
              where container_id=$1 and purged_at is null`,
            [id, new Date(Date.now() + CONTAINER_VOLUME_RETENTION_MS)]
          )
        }
        await writeAudit(client, c, {
          teamId: team,
          action: 'container.delete',
          targetKind: 'container',
          targetId: id,
          detail: { name, purgeVolumes: purge },
        })
        return id
      },
      { allocateRevisionFirst: true }
    )
    // The metrics store is not transactional with Postgres: drop the series
    // once the delete has committed, and never fail a committed delete on it.
    try {
      deps.metrics.deleteSeries('container', { container_id: mutation.result })
    } catch (error) {
      console.warn('container metrics cleanup failed', { container: mutation.result, error })
    }
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })
}

/** Project hooks: counts, graph nodes/edges and the audit writer. Module
 * scope so building several apps (tests) never registers them twice. */
extraResourceCounters.push(async (db, column, id) => {
  const [row] = await rows(
    db,
    column === 'environment_id'
      ? 'select count(*)::int as n from plane_containers where environment_id=$1 and deleted_at is null'
      : `select count(*)::int as n from plane_containers c
           join plane_project_environments e using (environment_id)
          where e.project_id=$1 and c.deleted_at is null`,
    [id]
  )
  return Number(row?.n ?? 0)
})

graphContributors.push(async (db, environmentId) => {
  const ctrs = await rows(
    db,
    `select container_id, name, cluster_id, team_id, active_deployment_id, status
       from plane_containers where environment_id=$1 and deleted_at is null order by name`,
    [environmentId]
  )
  const workers = await rows(
    db,
    `select w.name, w.team_id, coalesce(v.row->'bindings','[]'::jsonb) as bindings
       from plane_workers w
       left join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where w.environment_id=$1`,
    [environmentId]
  )
  const byId = new Map(ctrs.map((x) => [workerId(s(x.team_id), s(x.name)), s(x.name)]))
  const edges = workers.flatMap((w) =>
    ((w.bindings as Array<Record<string, unknown>> | null) ?? [])
      .filter(
        (b) => b.type === 'SERVICE' && typeof b.resourceId === 'string' && byId.has(b.resourceId)
      )
      .map((b) => ({
        from: `worker:${s(w.name)}`,
        to: `container:${byId.get(b.resourceId as string)!}`,
        kind: 'containerService' as const,
        binding: s(b.name),
      }))
  )
  return {
    nodes: ctrs.map((x) => ({
      kind: 'container' as const,
      id: s(x.container_id),
      name: s(x.name),
      cellId: s(x.cluster_id),
      status: s(x.status),
      activeDeploymentId: x.active_deployment_id == null ? null : s(x.active_deployment_id),
    })),
    edges,
  }
})

projectAudit.write = async (db, event, c) => writeAudit(db, c, event)
