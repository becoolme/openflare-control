import { randomBytes, randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError, validOfBucketName } from 'openflare-control'
import { auditHint } from '../audit.js'
import { secretContexts } from '../secretContexts.js'
import {
  type AdminDeps,
  generatedId,
  iso,
  parse,
  readJson,
  requireMasterToken,
  requireTeam,
  rows,
  teamId,
} from './context.js'

const maxTokenLifetimeMs = 3650 * 86_400_000

export const createR2S3TokenInput = z
  .object({
    label: z.string().trim().min(1).max(80),
    /** Omit for a team-wide token; set to pin the credential to one bucket. */
    bucketName: z.string().min(3).max(63).optional(),
    expiresAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict()

export const R2S3Token = z.looseObject({
  id: z.string(),
  label: z.string(),
  accessKeyId: z.string(),
  bucketId: z.string().nullable(),
  bucketName: z.string().nullable(),
  createdAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
})

export const createdR2S3Token = z.looseObject({
  ...R2S3Token.shape,
  secretAccessKey: z.string(),
})

type TokenRow = Record<string, unknown>

function mapToken(row: TokenRow) {
  return {
    id: String(row.id ?? ''),
    label: String(row.label ?? ''),
    accessKeyId: String(row.access_key_id ?? ''),
    bucketId: row.bucket_id == null ? null : String(row.bucket_id),
    bucketName: row.bucket_name == null ? null : String(row.bucket_name),
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    revokedAt: iso(row.revoked_at),
    lastUsedAt: iso(row.last_used_at),
  }
}

const selectTokenSql = `select t.id,t.label,t.access_key_id,t.bucket_id,b.bucket_name,
       t.created_at,t.expires_at,t.revoked_at,t.last_used_at
  from plane_r2_s3_tokens t
  left join plane_r2_buckets b on b.bucket_id=t.bucket_id`

export function registerR2S3Tokens(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/teams/:teamId/r2/tokens', async (c) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    await requireTeam(deps, team)
    const list = await rows(
      deps,
      `${selectTokenSql} where t.team_id=$1 order by t.created_at desc,t.id desc limit 201`,
      [team]
    )
    const truncated = list.length > 200
    const tokens = (truncated ? list.slice(0, 200) : list).map(mapToken)
    return c.json({ data: { tokens, truncated } })
  })

  app.post('/api/v1/teams/:teamId/r2/tokens', async (c) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    const body = parse(createR2S3TokenInput, await readJson(c))
    await requireTeam(deps, team)
    if (body.expiresAt !== undefined) {
      const expiresMs = Date.parse(body.expiresAt)
      if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
        throw new OfControlError(400, 'Expiry must be in the future')
      }
      if (expiresMs > Date.now() + maxTokenLifetimeMs) {
        throw new OfControlError(400, 'Expiry must be at most 10 years in the future')
      }
    }
    let bucketId: string | null = null
    if (body.bucketName !== undefined) {
      if (!validOfBucketName(body.bucketName)) {
        throw new OfControlError(400, 'Invalid bucket name')
      }
      const [bucket] = await rows(
        deps,
        'select bucket_id from plane_r2_buckets where bucket_name=$1 and team_id=$2',
        [body.bucketName, team]
      )
      if (!bucket) throw new OfControlError(404, 'R2 bucket not found')
      bucketId = String(bucket.bucket_id)
    }
    const id = generatedId(randomUUID())
    const accessKeyId = 'OF' + randomBytes(10).toString('hex').toUpperCase()
    const secretAccessKey = randomBytes(32).toString('hex')
    await deps.pool.query(
      `insert into plane_r2_s3_tokens
         (id,team_id,label,access_key_id,secret_enc,bucket_id,created_by,expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        id,
        team,
        body.label,
        accessKeyId,
        deps.secrets.encrypt(secretAccessKey, secretContexts.r2S3TokenSecret(id)),
        bucketId,
        c.get('consoleSession')?.kind === 'admin' &&
        (c.get('consoleSession') as { login?: string }).login !== 'admin'
          ? String((c.get('consoleSession') as { login?: string }).login)
          : 'master',
        body.expiresAt ?? null,
      ]
    )
    const [record] = await rows(deps, `${selectTokenSql} where t.id=$1`, [id])
    if (!record) throw new OfControlError(500, 'R2 S3 token insert did not round-trip')
    auditHint(c, {
      action: 'r2.s3_token.create',
      teamId: team,
      resourceKind: 'r2_s3_token',
      resourceId: id,
      details: {
        label: body.label,
        accessKeyId,
        bucketName: body.bucketName ?? null,
        expiresAt: body.expiresAt ?? null,
      },
    })
    return c.json({ data: { token: { ...mapToken(record), secretAccessKey } } }, 201)
  })

  app.delete('/api/v1/teams/:teamId/r2/tokens/:tokenId', async (c) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    const tokenId = parse(z.string().regex(/^[a-z0-9]{26}$/), c.req.param('tokenId'))
    await requireTeam(deps, team)
    const [record] = await rows(
      deps,
      `update plane_r2_s3_tokens set revoked_at=coalesce(revoked_at,now())
        where id=$1 and team_id=$2
        returning id,label,access_key_id,bucket_id,created_at,expires_at,revoked_at,last_used_at`,
      [tokenId, team]
    )
    if (!record) throw new OfControlError(404, 'R2 S3 token not found')
    const [joined] = await rows(deps, `${selectTokenSql} where t.id=$1`, [tokenId])
    auditHint(c, {
      action: 'r2.s3_token.revoke',
      teamId: team,
      resourceKind: 'r2_s3_token',
      resourceId: tokenId,
      details: { label: String(record.label ?? '') },
    })
    return c.json({ data: { token: mapToken(joined ?? record) } })
  })
}
