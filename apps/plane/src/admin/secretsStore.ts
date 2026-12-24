import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  type AdminDeps,
  parse,
  readJson,
  requireMasterToken,
  rows,
  teamId,
  withAdvisoryLocks,
} from './context.js'
import { secretContexts } from '../secretContexts.js'
import { cellCapabilityMissingError } from '../capabilityMissing.js'

const identifier = z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/)

export const putSecretsStoreSecretInput = z.object({ value: z.string().max(64 * 1024) }).strict()

export function registerSecretsStore(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/teams/:teamId/secrets-store'

  const assertCell = async (c: Context): Promise<void> => {
    const cell = c.req.param('cellId')!
    const team = c.req.param('teamId')!
    const [worker] = await rows(
      deps,
      'select 1 from plane_workers where cluster_id=$1 and team_id=$2 limit 1',
      [cell, team]
    )
    if (!worker) throw new OfControlError(404, 'Team has no worker on this cell')
    const caps = await deps.store.cellCapabilities(cell)
    if (caps?.secretsStore !== true) {
      throw cellCapabilityMissingError(
        cell,
        ['secretsStore'],
        caps,
        'Cell does not support Secrets Store'
      )
    }
  }

  app.get(base, async (c) => {
    requireMasterToken(c, deps)
    parse(teamId, c.req.param('teamId'))
    const list = await rows(
      deps,
      `select s.store_id, s.secret_name, s.updated_at, array(
         select distinct w.id from plane_workers w join plane_versions v
           on v.worker_id=w.id and v.version_id=w.active_version_id
           cross join lateral jsonb_array_elements(coalesce(v.row->'bindings','[]'::jsonb)) b
          where w.team_id=s.team_id and b->>'type'='SECRETS_STORE'
            and b->>'storeId'=s.store_id and b->>'secretName'=s.secret_name order by w.id
       ) as workers from plane_secrets_store s where s.team_id=$1 order by s.store_id,s.secret_name`,
      [c.req.param('teamId')]
    )
    return c.json({ data: { secrets: list } })
  })

  app.get(`${base}/:storeId/:secretName/references`, async (c) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    const store = parse(identifier, c.req.param('storeId'))
    const secret = parse(identifier, c.req.param('secretName'))
    const [entry] = await rows(
      deps,
      `
      select s.config_etag as etag, coalesce((
        select jsonb_agg(to_jsonb(ref) order by ref."cellId", ref.name) from (
          select w.id as "workerId", w.name, w.cluster_id as "cellId", w.status,
            coalesce(bool_or(v.version_id=w.active_version_id),false) as selected,
            count(*)::int as "versionCount"
          from plane_workers w join plane_versions v on v.worker_id=w.id
          where w.team_id=s.team_id and (v.row->'bindings') @> jsonb_build_array(
            jsonb_build_object('type','SECRETS_STORE','storeId',s.store_id,'secretName',s.secret_name))
          group by w.id
        ) ref
      ), '[]'::jsonb) as workers
      from plane_secrets_store s where s.team_id=$1 and s.store_id=$2 and s.secret_name=$3`,
      [team, store, secret]
    )
    if (!entry) throw new OfControlError(404, 'Secret not found')
    return c.json({ data: entry })
  })

  app.put(`${base}/:storeId/:secretName`, async (c) => {
    requireMasterToken(c, deps)
    await assertCell(c)
    const team = c.req.param('teamId')
    parse(teamId, team)
    const store = parse(identifier, c.req.param('storeId'))
    const secret = parse(identifier, c.req.param('secretName'))
    const body = parse(putSecretsStoreSecretInput, await readJson(c))
    const expected = c.req.header('if-match')
    const createOnly = c.req.header('if-none-match') === '*'
    const etag = await withAdvisoryLocks(
      deps,
      [`secrets-store:${team}:${store}:${secret}`],
      async (client) => {
        const [existing] = await rows(
          client,
          'select config_etag from plane_secrets_store where team_id=$1 and store_id=$2 and secret_name=$3',
          [team, store, secret]
        )
        if (createOnly && existing) throw new OfControlError(412, 'Secret already exists')
        if (expected !== undefined && (!existing || expected !== '"' + existing.config_etag + '"'))
          throw new OfControlError(412, 'Secret changed. Reload before rotating.')
        const result = await client.query(
          `insert into plane_secrets_store (team_id, store_id, secret_name, value, updated_at)
         values ($1,$2,$3,$4,now())
         on conflict (team_id, store_id, secret_name) do update set
           value=excluded.value, updated_at=now(), config_etag=gen_random_uuid()
         returning config_etag`,
          [
            team,
            store,
            secret,
            deps.secrets.encrypt(body.value, secretContexts.secretsStoreValue(team, store, secret)),
          ]
        )
        return result.rows[0].config_etag as string
      }
    )
    return c.json({ data: { storeId: store, secretName: secret, etag } })
  })

  app.delete(`${base}/:storeId/:secretName`, async (c) => {
    requireMasterToken(c, deps)
    await assertCell(c)
    const team = c.req.param('teamId')
    parse(teamId, team)
    const store = parse(identifier, c.req.param('storeId'))
    const secret = parse(identifier, c.req.param('secretName'))
    await withAdvisoryLocks(
      deps,
      [`secrets-store:${team}:${store}:${secret}`],
      async (lockClient) => {
        const expected = c.req.header('if-match')
        if (expected !== undefined) {
          const [current] = await rows(
            lockClient,
            'select config_etag from plane_secrets_store where team_id=$1 and store_id=$2 and secret_name=$3',
            [team, store, secret]
          )
          if (!current || expected !== '"' + current.config_etag + '"')
            throw new OfControlError(412, 'Secret changed. Reload before deleting.')
        }
        const [referenced] = await rows(
          lockClient,
          `select 1
           from plane_workers w
           join plane_versions v on v.worker_id=w.id,
                jsonb_array_elements(
                  case when jsonb_typeof(v.row->'bindings')='array'
                    then v.row->'bindings' else '[]'::jsonb end
                ) binding
          where w.team_id=$1 and binding->>'type'='SECRETS_STORE'
            and binding->>'storeId'=$2 and binding->>'secretName'=$3
          limit 1`,
          [team, store, secret]
        )
        if (referenced) {
          throw new OfControlError(409, 'Secrets Store secret is referenced by a version')
        }
        const deleted = await lockClient.query(
          'delete from plane_secrets_store where team_id=$1 and store_id=$2 and secret_name=$3',
          [team, store, secret]
        )
        if (deleted.rowCount === 0) throw new OfControlError(404, 'Secret not found')
      }
    )
    return c.json({ data: { deleted: true } })
  })
}
