/**
 * Team registry credentials for private container images
 * (containers-unified-design §7).
 *
 * A credential is team owned and addressed by its server-minted
 * `credentialRef` (`rc_<24 hex>`), which is what containers put in
 * `imageCredentialRef` and what render-inputs publishes under the cell-global
 * `containerRegistry` map. The password is write-only: it is stored as
 * SecretsCipher ciphertext and never returned by the API.
 */
import { randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  type AdminDeps,
  parse,
  readJson,
  readJsonOrEmpty,
  requireTeam,
  rows,
  teamId,
  withAdvisoryLocks,
} from './context.js'
import { secretContexts } from '../secretContexts.js'
import {
  assertCredentialScope,
  normalizeRegistryHost,
  type RegistryCredential,
} from '../imageResolver.js'
import { writeAudit } from './standaloneContainers.js'

type Db = AdminDeps | PoolClient

const newCredentialRef = () => 'rc_' + randomBytes(12).toString('hex')
export const credentialRefPattern = /^rc_[0-9a-f]{24}$/

const noControl = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    // eslint-disable-next-line no-control-regex
    .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), 'must not contain control characters')
const name = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,62}$/)
const registry = z
  .string()
  .min(1)
  .max(253)
  .transform((v, ctx) => {
    const host = normalizeRegistryHost(v)
    if (!host) {
      ctx.addIssue({ code: 'custom', message: 'registry must be host[:port]' })
      return z.NEVER
    }
    return host
  })
const repositoryPrefix = z
  .string()
  .min(1)
  .max(256)
  .regex(
    /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*\/$/,
    'repositoryPrefix must be a lowercase repository path ending in "/"'
  )

/** Body of `POST /api/v1/teams/{teamId}/registry-credentials`. The password is write-only. */
export const createRegistryCredentialInput = z
  .object({
    name,
    registry,
    username: noControl(256),
    password: noControl(1024),
    repositoryPrefix,
  })
  .strict()
/** Body of `PATCH /api/v1/teams/{teamId}/registry-credentials/{ref}`. The password is write-only. */
export const patchRegistryCredentialInput = z
  .object({
    username: noControl(256).optional(),
    password: noControl(1024).optional(),
    repositoryPrefix: repositoryPrefix.optional(),
  })
  .strict()

function view(row: Record<string, unknown>) {
  return {
    credentialRef: String(row.credential_ref),
    name: String(row.name),
    registry: String(row.registry),
    username: String(row.username),
    repositoryPrefix: String(row.repository_prefix),
    revision: Number(row.revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.used_by !== undefined ? { usedBy: row.used_by } : {}),
  }
}

/** Containers and worker versions (active ones only) naming the credential. */
const USED_BY = `coalesce((
  select jsonb_agg(u order by u->>'kind', u->>'cellId', u->>'name') from (
    select jsonb_build_object('kind','container','cellId',c.cluster_id,'name',c.name) as u
      from plane_containers c join plane_container_deployments d
        on d.deployment_id=c.active_deployment_id
     where c.team_id=r.team_id and c.deleted_at is null
       and d.spec->>'imageCredentialRef'=r.credential_ref
    union
    select jsonb_build_object('kind','worker','cellId',w.cluster_id,'name',w.name)
      from plane_workers w join plane_versions v
        on v.worker_id=w.id and v.version_id=w.active_version_id
      cross join lateral jsonb_array_elements(case when jsonb_typeof(v.row->'containers')='array'
        then v.row->'containers' else '[]'::jsonb end) ctr
     where w.team_id=r.team_id and (ctr->>'imageCredentialRef'=r.credential_ref
        or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(ctr->'namedImages')='array'
          then ctr->'namedImages' else '[]'::jsonb end) ni where ni->>'credentialRef'=r.credential_ref))
  ) refs
), '[]'::jsonb)`

/** Load and decrypt a team's credential, or fail with 422 — a container may
 * only name a credential its own team owns. System credentials are included:
 * a build deployment legitimately names the hidden pull credential even though
 * the member-facing API never lists, edits or deletes it. */
export async function loadRegistryCredential(
  deps: Pick<AdminDeps, 'secrets'>,
  db: Db,
  team: string,
  ref: string
): Promise<RegistryCredential> {
  const [row] = credentialRefPattern.test(ref)
    ? await rows(
        db,
        `select registry, username, password, repository_prefix
           from plane_registry_credentials where credential_ref=$1 and team_id=$2`,
        [ref, team]
      )
    : []
  if (!row)
    throw new OfControlError(
      422,
      `Registry credential '${ref}' not found in this team`,
      'OF_REGISTRY_CREDENTIAL_NOT_FOUND'
    )
  return {
    registry: String(row.registry),
    username: String(row.username),
    password: deps.secrets.decrypt(
      String(row.password),
      secretContexts.registryCredentialPassword(ref)
    ),
    repositoryPrefix: String(row.repository_prefix),
  }
}

/** Assert every image a worker version's containers pull through a
 * credential stays inside that credential's registry/repository scope.
 * Version creation and activation both run this: the credential's scope can
 * narrow between the two, and the signed desired-state must never carry a
 * pull the team credential was not granted for. Unknown or foreign refs are
 * the 422 loadRegistryCredential already raises. */
export async function assertContainerCredentialScopes(
  deps: AdminDeps,
  db: Db,
  team: string,
  containers: readonly {
    schedulingPolicy?: string
    imageName?: string
    imageCredentialRef?: string
    namedImages?: readonly { image: string; credentialRef?: string }[]
  }[]
): Promise<void> {
  const loaded = new Map<string, Promise<RegistryCredential>>()
  const load = (ref: string) => {
    let entry = loaded.get(ref)
    if (!entry) {
      entry = loadRegistryCredential(deps, db, team, ref)
      loaded.set(ref, entry)
    }
    return entry
  }
  for (const container of containers) {
    if (container.imageCredentialRef && typeof container.imageName === 'string') {
      assertCredentialScope(container.imageName, await load(container.imageCredentialRef))
    }
    for (const named of container.namedImages ?? []) {
      if (!named.credentialRef) continue
      assertCredentialScope(named.image, await load(named.credentialRef))
    }
  }
}

/** Re-prove a retained container spec's registry credential against the
 * live credential row. Paths that re-run or re-sign an already-admitted
 * spec (rollback, retained-image patches, starting a stopped container)
 * never pass the admission-time image resolution, so the credential may
 * have narrowed or been deleted since the spec was admitted. Unknown or
 * foreign refs and out-of-scope images raise the same 422s admission
 * raises; a spec without a credential ref needs no recheck. */
export async function assertSpecCredentialScope(
  deps: Pick<AdminDeps, 'secrets'>,
  db: Db,
  team: string,
  spec: { image?: string; imageRef?: string; imageCredentialRef?: string } | null | undefined
): Promise<void> {
  if (!spec || typeof spec.imageCredentialRef !== 'string' || !spec.imageCredentialRef) return
  const credential = await loadRegistryCredential(deps, db, team, spec.imageCredentialRef)
  assertCredentialScope(String(spec.imageRef ?? spec.image ?? ''), credential)
}

export function registerRegistryCredentials(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/teams/:teamId/registry-credentials'
  const lockKey = (team: string) => `registry-credentials:${team}`

  const load = async (db: Db, team: string, ref: string) => {
    const [row] = credentialRefPattern.test(ref)
      ? await rows(
          db,
          `select r.*, ${USED_BY} as used_by from plane_registry_credentials r
            where r.team_id=$1 and r.credential_ref=$2 and r.kind='user'`,
          [team, ref]
        )
      : []
    if (!row)
      throw new OfControlError(
        404,
        'Registry credential not found',
        'OF_REGISTRY_CREDENTIAL_NOT_FOUND'
      )
    return row
  }

  app.get(base, async (c) => {
    const team = parse(teamId, c.req.param('teamId'))
    const list = await rows(
      deps,
      `select r.credential_ref, r.name, r.registry, r.username, r.repository_prefix, r.revision,
              r.created_at, r.updated_at, ${USED_BY} as used_by
         from plane_registry_credentials r
        where r.team_id=$1 and r.kind='user'
        order by r.name`,
      [team]
    )
    return c.json({ data: { credentials: list.map(view) } })
  })

  app.get(`${base}/:ref`, async (c) => {
    const team = parse(teamId, c.req.param('teamId'))
    return c.json({ data: view(await load(deps, team, c.req.param('ref'))) })
  })

  app.post(base, async (c: Context) => {
    const team = parse(teamId, c.req.param('teamId'))
    await requireTeam(deps, team)
    const body = parse(createRegistryCredentialInput, await readJson(c))
    const row = await withAdvisoryLocks(deps, [lockKey(team)], async (client) => {
      const [dup] = await rows(
        client,
        'select 1 from plane_registry_credentials where team_id=$1 and name=$2',
        [team, body.name]
      )
      if (dup)
        throw new OfControlError(
          409,
          `Registry credential '${body.name}' already exists`,
          'OF_REGISTRY_CREDENTIAL_EXISTS'
        )
      const credentialRef = newCredentialRef()
      const [created] = await rows(
        client,
        `insert into plane_registry_credentials
           (credential_ref, team_id, name, registry, username, password, repository_prefix)
         values ($1,$2,$3,$4,$5,$6,$7) returning *`,
        [
          credentialRef,
          team,
          body.name,
          body.registry,
          body.username,
          deps.secrets.encrypt(
            body.password,
            secretContexts.registryCredentialPassword(credentialRef)
          ),
          body.repositoryPrefix,
        ]
      )
      await writeAudit(client, c, {
        teamId: team,
        action: 'registry_credential.create',
        targetKind: 'registry_credential',
        targetId: String(created!.credential_ref),
        detail: { name: body.name, registry: body.registry },
      })
      return created!
    })
    return c.json({ data: view({ ...row, used_by: [] }) }, 201)
  })

  app.patch(`${base}/:ref`, async (c: Context) => {
    const team = parse(teamId, c.req.param('teamId'))
    const ref = c.req.param('ref')!
    const body = parse(patchRegistryCredentialInput, await readJsonOrEmpty(c))
    const row = await withAdvisoryLocks(deps, [lockKey(team)], async (client) => {
      await load(client, team, ref)
      if (Object.keys(body).length === 0) return load(client, team, ref)
      await rows(
        client,
        `update plane_registry_credentials set
           username=coalesce($3, username),
           password=coalesce($4, password),
           repository_prefix=coalesce($5, repository_prefix),
           revision=revision+1, updated_at=now()
         where team_id=$1 and credential_ref=$2`,
        [
          team,
          ref,
          body.username ?? null,
          body.password === undefined
            ? null
            : deps.secrets.encrypt(body.password, secretContexts.registryCredentialPassword(ref)),
          body.repositoryPrefix ?? null,
        ]
      )
      await writeAudit(client, c, {
        teamId: team,
        action: 'registry_credential.update',
        targetKind: 'registry_credential',
        targetId: ref,
        detail: { fields: Object.keys(body) },
      })
      return load(client, team, ref)
    })
    return c.json({ data: view(row) })
  })

  app.delete(`${base}/:ref`, async (c: Context) => {
    const team = parse(teamId, c.req.param('teamId'))
    const ref = c.req.param('ref')!
    await withAdvisoryLocks(deps, [lockKey(team)], async (client) => {
      const row = await load(client, team, ref)
      if (Array.isArray(row.used_by) && row.used_by.length > 0)
        throw new OfControlError(
          409,
          'Registry credential is used by a running container',
          'OF_REGISTRY_CREDENTIAL_IN_USE'
        )
      await rows(
        client,
        'delete from plane_registry_credentials where team_id=$1 and credential_ref=$2',
        [team, ref]
      )
      await writeAudit(client, c, {
        teamId: team,
        action: 'registry_credential.delete',
        targetKind: 'registry_credential',
        targetId: ref,
        detail: { name: String(row.name) },
      })
    })
    return c.json({ data: { deleted: true } })
  })
}
