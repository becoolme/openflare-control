import type { Hono } from 'hono'
import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { VrtControlError } from 'openflare-control'
import { type AdminDeps, iso, parse, rows, s } from './context.js'

const tokenHashParam = z.string().regex(/^[0-9a-f]{64}$/)

/**
 * Admin surface for edge-router credentials. Edge tokens scope exactly one
 * read: GET /api/internal/edge/route-index. Several may coexist so rotation
 * overlaps — mint the successor, deploy it, then revoke the predecessor by
 * hash. Hashes are listable because a sha256 of a 256-bit token is not a
 * credential; the plaintext itself is returned exactly once at mint.
 */
export function registerEdge(app: Hono, deps: AdminDeps): void {
  // Node enrollment discovery: the signing public key is verification-only
  // material (not a secret — cells use it to authenticate snapshots), but it
  // is served under the admin bearer anyway because it is only ever needed
  // by operators provisioning a node, and exposing key rotation state
  // unauthenticated would leak upgrade timing.
  app.get('/api/v1/enrollment-info', (c) => {
    if (!deps.signing) {
      throw new VrtControlError(
        503,
        'plane signing key is not configured',
        'VRT_SIGNING_UNAVAILABLE'
      )
    }
    return c.json({
      data: { signingKeyId: deps.signing.keyId, signingPublicKey: deps.signing.publicKey },
    })
  })

  app.post('/api/v1/edge/tokens', async (c) => {
    const token = randomBytes(32).toString('hex')
    const tokenHash = createHash('sha256').update(token).digest('hex')
    const result = await deps.pool.query(
      'insert into plane_edge_tokens (token_hash) values ($1) returning created_at',
      [tokenHash]
    )
    return c.json(
      {
        data: {
          token,
          tokenHash,
          createdAt: (result.rows[0] as { created_at: Date }).created_at.toISOString(),
        },
      },
      201
    )
  })

  app.get('/api/v1/edge/tokens', async (c) => {
    const list = await rows(
      deps,
      'select token_hash, created_at from plane_edge_tokens order by created_at'
    )
    return c.json({
      data: {
        tokens: list.map((r) => ({ tokenHash: s(r.token_hash), createdAt: iso(r.created_at) })),
      },
    })
  })

  app.delete('/api/v1/edge/tokens/:tokenHash', async (c) => {
    const hash = parse(tokenHashParam, c.req.param('tokenHash'))
    const deleted = await deps.pool.query('delete from plane_edge_tokens where token_hash=$1', [
      hash,
    ])
    if ((deleted.rowCount ?? 0) === 0) {
      throw new VrtControlError(404, 'Edge token not found', 'VRT_EDGE_TOKEN_NOT_FOUND')
    }
    return c.json({ data: { deleted: true } })
  })
}
