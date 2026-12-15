import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { validOfBucketName, OfControlError } from 'openflare-control'
import type { SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'

const bucket = z.string().min(3).max(63).refine(validOfBucketName)
const prefix = z
  .string()
  .min(1)
  .max(512)
  .regex(/^(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*\/)+$/)
  .optional()
export const mountCredentials = z
  .object({
    accessKeyId: z.string().trim().min(1).max(256),
    secretAccessKey: z.string().min(1).max(1024),
  })
  .strict()
const base = z.object({ bucket, prefix, credentials: mountCredentials })
export const r2Backend = z.discriminatedUnion('type', [
  base
    .extend({
      type: z.literal('cloudflare-r2'),
      accountId: z.string().regex(/^[0-9a-f]{32}$/),
      jurisdiction: z.enum(['default', 'eu', 'fedramp', 'us']).default('default'),
    })
    .strict(),
  base
    .extend({
      type: z.literal('s3'),
      region: z
        .string()
        .max(40)
        .regex(/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/),
    })
    .strict(),
])
type Backend = z.infer<typeof r2Backend>
export function mountTarget(input: Backend, id: string) {
  const { credentials: _, ...location } = input
  return { ...location, prefix: input.prefix ?? 'openflare/' + id + '/' }
}
export function mountNamespace(input: Backend) {
  if (input.type === 'cloudflare-r2')
    return ['r2', input.accountId, input.jurisdiction, input.bucket].join('/')
  const partition = input.region.startsWith('cn-')
    ? 'aws-cn'
    : input.region.startsWith('us-gov-')
      ? 'aws-us-gov'
      : 'aws'
  return [partition, input.bucket].join('/')
}
export async function queueMountProbe(
  db: PoolClient,
  cell: string,
  team: string,
  id: string,
  writeTest = false
) {
  const probe = randomUUID()
  const probeKey = 'ofp_probe_' + probe.replaceAll('-', '').slice(0, 26)
  // A mount has one probe incarnation. A superseded probe can only report on
  // a probe key this row no longer references, so leaving it PENDING wastes a
  // FIFO dispatch slot on the cell and, without an expiry, the row never gets
  // pruned. Retire earlier probes for the same bucket before queueing this one.
  await db.query(
    `update plane_cell_ops
        set status='EXPIRED', error='superseded by a newer mount probe',
            finished_at=coalesce(finished_at, clock_timestamp())
      where cell_id=$1 and resource_key=$2 and kind='R2_PROXY_PROBE' and status='PENDING'`,
    [cell, id]
  )
  await db.query(
    `insert into plane_cell_ops(id,cell_id,resource_key,kind,payload,expires_at)
     values($1,$2,$3,'R2_PROXY_PROBE',$4,now()+interval '10 minutes')`,
    [
      probe,
      cell,
      id,
      { tenantId: team, bucketId: probeKey, ...(writeTest ? { writeTest: true } : {}) },
    ]
  )
  await db.query(
    "update plane_r2_mounts set probe_id=$2,probe_key=$3,last_probe='pending',state=case when initialized then 'ready' else 'pending' end,checked_at=null where bucket_id=$1",
    [id, probe, probeKey]
  )
  return probe
}
export async function resolveMount(
  pool: Pool,
  cipher: SecretsCipher,
  cell: string,
  team: string,
  id: string
) {
  const {
    rows: [m],
  } = await pool.query(
    `select bucket_id,target,case when probe_key=$1 then coalesce(next_credentials,credentials) else credentials end as credentials,
      case when probe_key=$1 and next_credentials is not null then true else false end as uses_next_credentials,
      case when probe_key=$1 then coalesce(probe_id,version) else version end as version from plane_r2_mounts
      where (temporary_until is null or temporary_until>now()) and (probe_key=$1 or (bucket_id=$1 and initialized and detach_op is null)) and cell_id=$2 and team_id=$3 and state<>'detached'`,
    [id, cell, team]
  )
  if (!m) throw new OfControlError(404, 'R2 mount not found')
  const t = m.target as ReturnType<typeof mountTarget>
  const endpoint =
    t.type === 's3'
      ? 'https://s3.' + t.region + '.amazonaws.com' + (t.region.startsWith('cn-') ? '.cn' : '')
      : 'https://' +
        t.accountId +
        (t.jurisdiction === 'default' ? '' : '.' + t.jurisdiction) +
        '.r2.cloudflarestorage.com'
  return {
    type: t.type,
    endpoint,
    region: t.type === 's3' ? t.region : 'auto',
    bucket: t.bucket,
    prefix: t.prefix,
    version: String(m.version),
    ...mountCredentials.parse(
      JSON.parse(
        cipher.decrypt(
          m.credentials,
          m.uses_next_credentials
            ? secretContexts.r2MountNextCredentials(String(m.bucket_id))
            : secretContexts.r2MountCredentials(String(m.bucket_id))
        )
      )
    ),
  }
}
