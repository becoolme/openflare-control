/**
 * Opaque per-extension configuration values (#2350). Values are encrypted
 * at rest and are write-only over the product API: owner/admin principals can
 * replace or delete a value and read its metadata, but no management response
 * contains the plaintext. Optimistic concurrency uses the stored revision;
 * revision 0 means "create only".
 */
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { auditHint, recordAudit, resolveAuditActor } from '../audit.js'
import { secretContexts } from '../secretContexts.js'
import {
  type AdminDeps,
  iso,
  parse,
  readBody,
  requireMasterToken,
  rows,
  s,
  sha256,
  type Row,
} from './context.js'

export const EXTENSION_CONFIG_MAX_BYTES = 64 * 1024

export const extensionConfigId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
export const extensionConfigKey = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
export const extensionConfigMutationQuery = z
  .object({
    revision: z
      .string()
      .regex(/^(0|[1-9][0-9]{0,9})$/)
      .refine((value) => Number(value) <= 2_147_483_647),
  })
  .strict()

const contentType = z
  .string()
  .min(3)
  .max(255)
  .regex(
    /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:\s*;\s*[A-Za-z0-9!#$&^_.+-]+=(?:[A-Za-z0-9!#$&^_.+-]+|"[^"\r\n]*"))*$/
  )

export const extensionConfigMetadata = z.looseObject({
  extensionId: z.string(),
  key: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().min(0).max(EXTENSION_CONFIG_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  revision: z.number().int().positive(),
  updatedBy: z.string(),
  updatedAt: z.string(),
})
export const extensionConfigView = z.looseObject({ config: extensionConfigMetadata })

const notFound = () =>
  new OfControlError(404, 'Extension configuration not found', 'OF_EXTENSION_CONFIG_NOT_FOUND')
const conflict = () =>
  new OfControlError(
    409,
    'Extension configuration changed. Reload its metadata before writing.',
    'OF_EXTENSION_CONFIG_CONFLICT'
  )

function mapConfig(row: Row) {
  return {
    extensionId: s(row.extension_id),
    key: s(row.key),
    contentType: s(row.content_type),
    sizeBytes: Number(row.size_bytes),
    sha256: s(row.sha256),
    revision: Number(row.revision),
    updatedBy: s(row.updated_by),
    updatedAt: iso(row.updated_at)!,
  }
}

function actorId(c: Parameters<typeof resolveAuditActor>[0]): string {
  const actor = resolveAuditActor(c)
  return actor.id ? `${actor.kind}:${actor.id}` : actor.kind
}

function mutationRevision(c: Context): number {
  const query = parse(extensionConfigMutationQuery, c.req.query())
  return Number(query.revision)
}

function requestContentType(c: Context): string {
  const header = c.req.header('content-type')?.trim()
  if (!header) return 'application/octet-stream'
  return parse(contentType, header)
}

function auditDetails(
  key: string,
  sizeBytes: number,
  digest: string,
  contentTypeValue: string,
  revision: number
) {
  return {
    key,
    sizeBytes,
    sha256: digest,
    contentType: contentTypeValue,
    revision,
  }
}

export function registerExtensionConfigs(app: Hono, deps: AdminDeps): void {
  app.use('/api/v1/system/extensions/*', async (c, next) => {
    requireMasterToken(
      c,
      deps,
      'OF_EXTENSION_CONFIG_MASTER_ONLY',
      'Extension configuration requires an owner or admin principal'
    )
    await next()
  })

  app.get('/api/v1/system/extensions/:id/config/:key', async (c) => {
    const extensionId = parse(extensionConfigId, c.req.param('id'))
    const key = parse(extensionConfigKey, c.req.param('key'))
    const [row] = await rows(
      deps,
      `select extension_id,key,size_bytes,sha256,content_type,revision,updated_by,updated_at
         from plane_extension_configs where extension_id=$1 and key=$2`,
      [extensionId, key]
    )
    if (!row) throw notFound()
    return c.json({ data: { config: mapConfig(row) } })
  })

  app.put('/api/v1/system/extensions/:id/config/:key', async (c) => {
    const extensionId = parse(extensionConfigId, c.req.param('id'))
    const key = parse(extensionConfigKey, c.req.param('key'))
    const revision = mutationRevision(c)
    const contentTypeValue = requestContentType(c)
    const plaintext = await readBody(c, EXTENSION_CONFIG_MAX_BYTES)
    const digest = sha256(plaintext)
    const sealed = deps.secrets.encryptBytes(
      plaintext,
      secretContexts.extensionConfigValue(extensionId, key)
    )
    const updatedBy = actorId(c)
    const client = await deps.pool.connect()
    let committed = false
    try {
      await client.query('begin')
      let row: Row | undefined
      if (revision === 0) {
        ;[row] = await rows(
          client,
          `insert into plane_extension_configs
             (extension_id,key,value,size_bytes,sha256,content_type,revision,updated_by)
           values ($1,$2,$3,$4,$5,$6,1,$7)
           on conflict do nothing
           returning extension_id,key,size_bytes,sha256,content_type,revision,updated_by,updated_at`,
          [extensionId, key, sealed, plaintext.length, digest, contentTypeValue, updatedBy]
        )
        if (!row) throw conflict()
      } else {
        const [current] = await rows(
          client,
          `select revision from plane_extension_configs
            where extension_id=$1 and key=$2 for update`,
          [extensionId, key]
        )
        if (!current) throw notFound()
        if (Number(current.revision) !== revision) throw conflict()
        ;[row] = await rows(
          client,
          `update plane_extension_configs
              set value=$3, size_bytes=$4, sha256=$5, content_type=$6, revision=revision+1, updated_by=$7, updated_at=now()
            where extension_id=$1 and key=$2
            returning extension_id,key,size_bytes,sha256,content_type,revision,updated_by,updated_at`,
          [extensionId, key, sealed, plaintext.length, digest, contentTypeValue, updatedBy]
        )
      }
      if (!row) throw new Error('extension configuration write returned no row')
      await recordAudit(
        c,
        {
          action: 'extension_config.set',
          resourceKind: 'extension_config',
          resourceId: `${extensionId}/${key}`,
          details: auditDetails(
            key,
            plaintext.length,
            digest,
            contentTypeValue,
            Number(row.revision)
          ),
        },
        client
      )
      await client.query('commit')
      committed = true
      auditHint(c, { resourceId: `${extensionId}/${key}` })
      return c.json({ data: { config: mapConfig(row) } })
    } finally {
      if (!committed) await client.query('rollback').catch(() => {})
      client.release()
    }
  })

  app.delete('/api/v1/system/extensions/:id/config/:key', async (c) => {
    const extensionId = parse(extensionConfigId, c.req.param('id'))
    const key = parse(extensionConfigKey, c.req.param('key'))
    const revision = mutationRevision(c)
    const client = await deps.pool.connect()
    let committed = false
    try {
      await client.query('begin')
      const [current] = await rows(
        client,
        `select revision,size_bytes,sha256,content_type from plane_extension_configs
          where extension_id=$1 and key=$2 for update`,
        [extensionId, key]
      )
      if (!current) throw notFound()
      if (Number(current.revision) !== revision) throw conflict()
      await client.query('delete from plane_extension_configs where extension_id=$1 and key=$2', [
        extensionId,
        key,
      ])
      await recordAudit(
        c,
        {
          action: 'extension_config.delete',
          resourceKind: 'extension_config',
          resourceId: `${extensionId}/${key}`,
          details: auditDetails(
            key,
            Number(current.size_bytes),
            s(current.sha256),
            s(current.content_type),
            revision
          ),
        },
        client
      )
      await client.query('commit')
      committed = true
      auditHint(c, { resourceId: `${extensionId}/${key}` })
      return c.json({ data: { deleted: true } })
    } finally {
      if (!committed) await client.query('rollback').catch(() => {})
      client.release()
    }
  })
}
