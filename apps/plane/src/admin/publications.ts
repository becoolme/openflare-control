import type { Hono } from 'hono'
import { z } from 'zod'
import { VrtControlError } from 'openflare-control'
import { publishCell } from '../publish.js'
import { type AdminDeps, parse, readJsonOrEmpty, rows } from './context.js'

export function registerPublications(app: Hono, deps: AdminDeps): void {
  app.post('/api/v1/cells/:cellId/publish', async (c) => {
    const cell = c.req.param('cellId')
    if (!deps.signing) throw new VrtControlError(501, 'Signing is not configured')
    const body = parse(
      z
        .object({
          cause: z.string().min(1).max(64).optional(),
          workerId: z.string().max(128).optional(),
          versionId: z.string().max(128).optional(),
        })
        .strict(),
      await readJsonOrEmpty(c)
    )
    const revision = await publishCell(deps.store, {
      cellId: cell,
      signing: deps.signing,
      cause: body.cause ?? 'API',
      workerId: body.workerId ?? null,
      versionId: body.versionId,
    })
    return c.json({ data: { revision } }, 201)
  })

  app.get('/api/v1/cells/:cellId/publications', async (c) => {
    const raw = Number(c.req.query('limit') ?? '50')
    const limit = Number.isSafeInteger(raw) ? Math.min(Math.max(raw, 1), 200) : 50
    const owner = parse(z.string().min(1).max(128).optional(), c.req.query('workerId'))
    const before = parse(
      z.coerce.number().int().positive().safe().optional(),
      c.req.query('before')
    )
    // T9 renewal re-signs the cell every TTL fraction; those rows are
    // infrastructure noise in user-facing history, not deployments. Hidden
    // unless explicitly requested — convergence tracking keys on the user's
    // own mutation revisions, which stay visible either way.
    const includeSystem = c.req.query('includeSystem') === 'true'
    const list = await rows(
      deps,
      `select revision, ack_status as "ackStatus", issued_at as "issuedAt",
      expires_at as "expiresAt", cause, published_by_id as "publishedById", published_by_source as "publishedBySource",
      worker_id as "workerId", version_id as "versionId",
      payload_digest as "payloadDigest", ack_reason as "ackReason", ack_tenant_failures as failures
      from plane_publications where cell_id=$1 and ($2::text is null or worker_id=$2)
      and ($3::bigint is null or revision<$3)
      and ($5::boolean or published_by_source is distinct from 'SYSTEM_RENEWAL')
      order by revision desc limit $4`,
      [c.req.param('cellId'), owner ?? null, before ?? null, limit + 1, includeSystem]
    )
    const publications = list.slice(0, limit).map(({ failures, ...row }) => ({
      ...row,
      revision: Number(row.revision),
      ackTenantFailures: (Array.isArray(failures) ? failures : []).map((f) => ({
        tenant: f.tenant,
        code: f.code,
        detail: typeof f.detail === 'string' ? f.detail.slice(0, 2048) : f.detail,
      })),
    }))
    return c.json({
      data: {
        publications,
        nextCursor: list.length > limit ? publications.at(-1)?.revision : null,
      },
    })
  })

  app.get('/api/v1/cells/:cellId/publications/:revision', async (c) => {
    const revision = Number(c.req.param('revision'))
    if (!Number.isSafeInteger(revision) || revision < 0) {
      throw new VrtControlError(400, 'Invalid revision')
    }
    const pub = await deps.store.findPublication(c.req.param('cellId'), revision)
    if (!pub) throw new VrtControlError(404, 'Publication not found')
    return c.json({ data: { publication: pub } })
  })
}
