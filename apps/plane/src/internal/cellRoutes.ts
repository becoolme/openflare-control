import { resolveMount } from '../r2Mounts.js'
import { Hono, type Context } from 'hono'
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  OfControlError,
  bundleKeyFor,
  computeDesiredScope,
  fenceAttestationForEnvelope,
  latestDesiredEnvelope,
  recordDesiredAck,
  signAndRecordCellPublication,
  ofDesiredAckSchema,
} from 'openflare-control'
import { collectRenderInputs } from '../renderInputs.js'
import { ifNoneMatchMatches } from '../httpCache.js'
import { MAX_BODY, readJson } from '../requestJson.js'

import { registerCellVolumeBackupRoutes } from '../cellVolumeBackups.js'
import { registerCellVolumeRestoreRoutes } from '../cellVolumeRestores.js'

import { registerCellArtifactRoutes } from './cellArtifactRoutes.js'
import { registerCellOpsAckRoutes, registerCellOpsReadRoutes } from './cellOpsRoutes.js'
import { registerCellTelemetryRoutes } from './cellTelemetryRoutes.js'

import type { AppDeps } from '../routes.js'

type ErrorResponder = (c: Context, error: unknown) => Response

// Cell pull auth is per-cell: the bearer token's sha256 must match the hash
// provisioned for the `clusterId` in the URL (POST .../cells/:cellId/token,
// admin-only). A single global token would let any one cell's leaked
// credential read every other cell's desired state — including every worker
// secret via render-inputs. Unknown cells fail the same way as a bad token.
async function auth(c: Context, deps: AppDeps): Promise<string> {
  const header = c.req.header('authorization') ?? ''
  const got = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  const cellId = c.req.param('clusterId')!
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(cellId) || !got) {
    throw new OfControlError(401, 'Invalid cell controller token')
  }
  const { rows } = await deps.pool.query(
    'select token_hash from plane_cell_tokens where cell_id=$1',
    [cellId]
  )
  const expected = (rows[0] as { token_hash?: string } | undefined)?.token_hash ?? ''
  const a = Buffer.from(createHash('sha256').update(got).digest('hex'))
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new OfControlError(401, 'Invalid cell controller token')
  }
  return cellId
}

function desiredEntityTag(cellId: string, revision: string | number): string {
  return `"of-desired-${cellId}-${String(revision)}"`
}

async function latestPublicationRevision(deps: AppDeps, cellId: string): Promise<string | null> {
  const { rows } = await deps.pool.query<{ revision: string | number }>(
    'select revision from plane_publications where cell_id=$1 order by revision desc limit 1',
    [cellId]
  )
  const revision = rows[0]?.revision
  return revision === undefined ? null : String(revision)
}

function parsePromotionResult(
  payload: unknown,
  result: unknown
): { epoch: number; lsn: number | null; writerAddr: string | null } | null {
  if (!result || typeof result !== 'object') return null
  const r = result as Record<string, unknown>
  if (r.success === false) return null
  const epoch = Number(r.epoch)
  if (!Number.isSafeInteger(epoch) || epoch < 1) return null
  let lsn: number | null = null
  if (r.lsn !== undefined && r.lsn !== null) {
    const n = Number(r.lsn)
    if (!Number.isSafeInteger(n) || n < 0) return null
    lsn = n
  }
  const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const raw = p.writerAddr ?? r.writerAddr
  let writerAddr: string | null = null
  if (raw !== undefined && raw !== null) {
    if (
      typeof raw !== 'string' ||
      raw.length === 0 ||
      raw.length > 256 ||
      raw.endsWith('/') ||
      /\s/.test(raw) ||
      !/^https?:\/\//.test(raw)
    ) {
      return null
    }
    writerAddr = raw
  }
  return { epoch, lsn, writerAddr }
}

export function registerInternalCellRoutes(
  app: Hono,
  deps: AppDeps,
  respondError: ErrorResponder
): void {
  app.use('/api/internal/clusters/:clusterId/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    await next()
  })

  app.get('/api/internal/clusters/:clusterId/of/desired', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const ifNoneMatch = c.req.header('if-none-match')
      if (ifNoneMatch) {
        const latestRevision = await latestPublicationRevision(deps, cellId)
        if (latestRevision !== null) {
          const etag = desiredEntityTag(cellId, latestRevision)
          if (ifNoneMatchMatches(ifNoneMatch, etag)) {
            return c.body(null, 304, { ETag: etag })
          }
        }
      }
      // CELL_BOOTSTRAP: capabilities reach the control plane only inside a
      // desired ack, and an ack must bind to an existing publication — so a
      // fresh cell with zero publications could never report what it
      // supports, and capability-gated deploys (e.g. containers) deadlocked
      // on it. Sign the initial publication on the first pull. Every publish
      // path serializes on the same cell row lock, and the existence check
      // runs inside that lock, so concurrent pulls/deploys produce exactly
      // one bootstrap. Any failure falls back to the legacy 404 — the pull
      // path is never worse than before.
      const signing = deps.signing
      const envelope = await latestDesiredEnvelope(deps.store, cellId, {
        bootstrap: signing
          ? async () => {
              try {
                return await deps.store.runCellTransaction(cellId, async (tx) => {
                  if (!(await tx.lockCell())) return 'disabled'
                  if (await tx.latestPublication()) return 'exists'
                  const revision = await tx.allocateRevision()
                  await signAndRecordCellPublication(tx, {
                    revision,
                    cause: 'CELL_BOOTSTRAP',
                    workerId: null,
                    publishedById: null,
                    publishedBySource: 'SYSTEM_RENEWAL',
                    now: new Date(),
                    signing,
                  })
                  return 'published'
                })
              } catch (error) {
                console.warn('[openflare-plane] cell bootstrap publication failed', {
                  cellId,
                  error: error instanceof Error ? error.message : String(error),
                })
                return 'disabled'
              }
            }
          : undefined,
      })
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const envelopeRevision = envelope.revision
      if (
        (typeof envelopeRevision === 'number' && Number.isSafeInteger(envelopeRevision)) ||
        typeof envelopeRevision === 'string'
      ) {
        headers.ETag = desiredEntityTag(cellId, envelopeRevision)
      }
      // Issue #63: deliver the compact fence attestation out-of-band (a
      // response header, so the signed envelope and its digest are unchanged).
      // The cell persists it with the accepted document and echoes it in an ack
      // whose fence is ahead of the acked revision.
      if (deps.signing) {
        const attestation = fenceAttestationForEnvelope(
          envelope,
          computeDesiredScope(cellId),
          deps.signing
        )
        if (attestation) {
          headers['x-of-fence-attestation'] = attestation.attestation
          headers['x-of-fence-revision'] = String(attestation.revision)
        }
      }
      return c.body(JSON.stringify(envelope), 200, headers)
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.post('/api/internal/clusters/:clusterId/of/desired/ack', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const parsed = ofDesiredAckSchema.safeParse(await readJson(c, MAX_BODY))
      if (!parsed.success) throw new OfControlError(400, 'Invalid ack payload')
      // The echoed cell id is untrusted; a mismatch is a cross-cell attempt.
      if (parsed.data.cellId !== undefined && parsed.data.cellId !== cellId) {
        throw new OfControlError(
          403,
          'ack cellId does not match the authenticated cell',
          'OF_CELL_MISMATCH'
        )
      }
      const updated = await recordDesiredAck(
        deps.store,
        cellId,
        {
          revision: parsed.data.revision,
          payloadDigest: parsed.data.payloadDigest,
          envelopeDigest: parsed.data.envelopeDigest,
          fenceRevision: parsed.data.fenceRevision,
          status: parsed.data.status,
          reason: parsed.data.reason,
          capabilities: parsed.data.capabilities,
          tenantFailures: parsed.data.tenantFailures,
          podsApplied: parsed.data.podsApplied,
          fenceProof: parsed.data.fenceProof,
        },
        { signing: deps.signing ? { publicKey: deps.signing.publicKey } : undefined }
      )
      return c.json({
        data: {
          revision: updated.revision,
          ackStatus: updated.ackStatus,
          ackedAt: updated.ackedAt?.toISOString() ?? null,
        },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.get('/api/internal/clusters/:clusterId/of/r2-mounts/:id', async (c) => {
    try {
      const cell = await auth(c, deps)
      const mount = await resolveMount(
        deps.pool,
        deps.secrets,
        cell,
        c.req.query('team') ?? '',
        c.req.param('id')
      )
      c.header('Cache-Control', 'no-store')
      return c.json(mount)
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.get('/api/internal/clusters/:clusterId/of/render-inputs', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const inputs = await collectRenderInputs(deps.pool, cellId, deps.secrets)
      return c.body(JSON.stringify(inputs), 200, { 'Content-Type': 'application/json' })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.get('/api/internal/clusters/:clusterId/of/bundles/:digest', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const digest = c.req.param('digest')
      if (!/^[0-9a-f]{64}$/.test(digest)) throw new OfControlError(404, 'Not found')
      // A cell may only fetch digests its own publications reference — but
      // the check must cover EVERY retained publication, not a recent slice:
      // a digest that fell outside the old 200-row window 404'd a bundle a
      // still-referenced envelope legitimately points at. This jsonb probe is
      // the SQL twin of `bundleDigestsInEnvelope` (packages/control/
      // publicationDigests.ts) — keep the two paths in sync if the envelope
      // shape moves.
      // Guard every SRF input with jsonb_typeof: a malformed/legacy row must
      // read as "no reference" (404), never as a SQL error that turns into a
      // 500. This preserves `bundleDigestsInEnvelope`'s defensive traversal.
      const { rowCount } = await deps.pool.query(
        `select 1
           from plane_publications p
          where p.cell_id = $1
            and exists (
              select 1
                from jsonb_array_elements(
                  case
                    when jsonb_typeof(p.envelope -> 'payload' -> 'tenants') = 'array'
                      then p.envelope -> 'payload' -> 'tenants'
                    else '[]'::jsonb
                  end
                ) as tenant
               where exists (
                 select 1
                   from jsonb_array_elements(
                     case
                       when jsonb_typeof(tenant -> 'workers') = 'array'
                         then tenant -> 'workers'
                       else '[]'::jsonb
                     end
                   ) as worker
                  where worker -> 'activeVersion' ->> 'artifactDigest' = $2
               )
            )
          limit 1`,
        [cellId, digest]
      )
      if ((rowCount ?? 0) === 0) throw new OfControlError(404, 'Not found')
      const object = await deps.bundleStore.get(bundleKeyFor(digest))
      if (!object) throw new OfControlError(404, 'Not found')
      const maxBytes = deps.maxBundleBytes ?? 128 * 1024 * 1024
      if (object.bytes !== null && object.bytes > maxBytes) {
        throw new OfControlError(413, 'Bundle exceeds the configured size limit')
      }
      const bytes = new Uint8Array(await new Response(object.stream).arrayBuffer())
      if (bytes.byteLength > maxBytes) {
        throw new OfControlError(413, 'Bundle exceeds the configured size limit')
      }
      return c.body(bytes, 200, { 'Content-Type': 'application/octet-stream' })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.get('/api/internal/clusters/:clusterId/of/assets/manifests/:digest', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const digest = c.req.param('digest')!
      if (!/^[0-9a-f]{64}$/.test(digest)) throw new OfControlError(404, 'Not found')
      const store = deps.assetStore
      if (!store) throw new OfControlError(501, 'Asset store is not configured')
      const { rows } = await deps.pool.query(
        `select tenant->>'tenantId' as team_id
           from plane_publications p,
                jsonb_array_elements(
                  case when jsonb_typeof(p.envelope->'payload'->'tenants')='array'
                    then p.envelope->'payload'->'tenants' else '[]'::jsonb end
                ) tenant,
                jsonb_array_elements(
                  case when jsonb_typeof(tenant->'workers')='array'
                    then tenant->'workers' else '[]'::jsonb end
                ) worker,
                jsonb_array_elements(
                  case when jsonb_typeof(worker->'bindings')='array'
                    then worker->'bindings' else '[]'::jsonb end
                ) binding
          where p.cell_id=$1 and binding->>'type'='assets'
            and binding->>'manifestDigest'=$2
          limit 1`,
        [cellId, digest]
      )
      const team = (rows[0] as { team_id?: string } | undefined)?.team_id
      if (!team) throw new OfControlError(404, 'Not found')
      const bytes = await store.getManifest(team, digest)
      if (!bytes) throw new OfControlError(404, 'Not found')
      return c.body(new Uint8Array(bytes).buffer, 200, { 'Content-Type': 'application/json' })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.get('/api/internal/clusters/:clusterId/of/assets/objects/:digest', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const digest = c.req.param('digest')!
      if (!/^[0-9a-f]{64}$/.test(digest)) throw new OfControlError(404, 'Not found')
      const store = deps.assetStore
      if (!store) throw new OfControlError(501, 'Asset store is not configured')
      const { rows } = await deps.pool.query(
        `select distinct tenant->>'tenantId' as team_id, binding->>'manifestDigest' as manifest
           from plane_publications p,
                jsonb_array_elements(
                  case when jsonb_typeof(p.envelope->'payload'->'tenants')='array'
                    then p.envelope->'payload'->'tenants' else '[]'::jsonb end
                ) tenant,
                jsonb_array_elements(
                  case when jsonb_typeof(tenant->'workers')='array'
                    then tenant->'workers' else '[]'::jsonb end
                ) worker,
                jsonb_array_elements(
                  case when jsonb_typeof(worker->'bindings')='array'
                    then worker->'bindings' else '[]'::jsonb end
                ) binding
          where p.cell_id=$1 and binding->>'type'='assets'
          limit 200`,
        [cellId]
      )
      for (const row of rows as { team_id?: string; manifest?: string }[]) {
        if (!row.team_id || !row.manifest) continue
        // A corrupt stored digest must skip the row, not throw a 500 out of
        // assertDigest inside the store.
        if (!/^[0-9a-f]{64}$/.test(row.manifest)) continue
        const manifest = await store.getManifest(row.team_id, row.manifest)
        if (!manifest) continue
        let parsed: { files?: { sha256?: unknown }[] }
        try {
          parsed = JSON.parse(Buffer.from(manifest).toString('utf8'))
        } catch {
          continue
        }
        if (parsed.files?.some((file) => file.sha256 === digest)) {
          const bytes = await store.getObject(row.team_id, digest)
          if (bytes) {
            return c.body(new Uint8Array(bytes).buffer, 200, {
              'Content-Type': 'application/octet-stream',
            })
          }
        }
      }
      throw new OfControlError(404, 'Not found')
    } catch (error) {
      return respondError(c, error)
    }
  })

  // D1 ops: PENDING, unexpired rows in SERIAL order. The cell dedupes by id;
  // the ACK moves the row terminal.
  app.get('/api/internal/clusters/:clusterId/of/d1-ops', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const { rows } = await deps.pool.query(
        `select id, seq, database_id, kind, payload, expires_at
           from plane_d1_ops
          where cell_id=$1 and status='PENDING'
            and (expires_at is null or expires_at > now())
          order by seq limit 100`,
        [cellId]
      )
      return c.json({
        data: {
          ops: rows.map((r) => ({
            id: r.id,
            seq: Number(r.seq),
            databaseId: r.database_id,
            kind: r.kind,
            payload: r.payload,
            expiresAt: r.expires_at ? Math.floor(new Date(r.expires_at).getTime() / 1000) : null,
          })),
        },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.post('/api/internal/clusters/:clusterId/of/d1-ops/ack', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const body = (await readJson(c, 2 * 1024 * 1024)) as { acks?: unknown }
      const acks = Array.isArray(body.acks) ? body.acks : []
      let acked = 0
      let malformed = 0
      let published = 0
      for (const raw of acks.slice(0, 500)) {
        const ack = raw as { seq?: unknown; status?: unknown; result?: unknown; error?: unknown }
        const seq = Number(ack.seq)
        const status = ack.status
        if (
          !Number.isSafeInteger(seq) ||
          seq < 0 ||
          (status !== 'DONE' && status !== 'FAILED' && status !== 'EXPIRED')
        ) {
          malformed++
          continue
        }
        const outcome = await deps.store.runCellTransaction(cellId, async (tx) => {
          const op = await tx.ackD1Op({
            seq,
            status,
            result: ack.result ?? null,
            error: typeof ack.error === 'string' ? ack.error.slice(0, 2048) : null,
          })
          if (!op) return { acked: false, published: false }
          if (status !== 'DONE' || op.kind !== 'PROMOTE') {
            return { acked: true, published: false }
          }
          const promotion = parsePromotionResult(op.payload, ack.result)
          if (!promotion) {
            console.warn('[openflare-plane] PROMOTE acked without a valid writer result')
            return { acked: true, published: false }
          }
          const changed = await tx.applyD1Writer({
            databaseId: op.databaseId,
            epoch: promotion.epoch,
            writerAddr: promotion.writerAddr,
            lsn: promotion.lsn,
          })
          if (!changed) return { acked: true, published: false }
          if (!deps.signing) {
            console.warn('[openflare-plane] writer updated but signing is not configured')
            return { acked: true, published: false }
          }
          if (!(await tx.lockCell())) return { acked: true, published: false }
          const revision = await tx.allocateRevision()
          await signAndRecordCellPublication(tx, {
            revision,
            cause: 'D1_PROMOTE',
            workerId: null,
            publishedById: null,
            now: new Date(),
            signing: deps.signing,
          })
          console.info('[openflare-plane] D1 PROMOTE applied', {
            databaseId: op.databaseId,
            epoch: promotion.epoch,
            lsn: promotion.lsn,
            revision,
          })
          return { acked: true, published: true }
        })
        if (outcome.acked) acked++
        if (outcome.published) published++
      }
      return c.json({ data: { acked, malformed, published } })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.post('/api/internal/clusters/:clusterId/of/alarms', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const body = (await readJson(c, 2 * 1024 * 1024)) as Record<string, unknown>
      const entries = Array.isArray(body.entries) ? body.entries : null
      const unknown = Array.isArray(body.unknown) ? body.unknown : []
      const truncated = Array.isArray(body.truncated) ? body.truncated : []
      const observed = Array.isArray(body.observed) ? body.observed : []
      if (
        !entries ||
        entries.length > 10_000 ||
        unknown.length > 10_000 ||
        truncated.length > 10_000 ||
        observed.length > 10_000
      ) {
        throw new OfControlError(400, 'alarm snapshot is not a bounded array shape')
      }
      await deps.pool.query(
        `insert into plane_cell_alarm_snapshots (cell_id, updated_at, payload)
         values ($1, now(), $2::jsonb)
         on conflict (cell_id) do update set updated_at=now(), payload=excluded.payload`,
        [cellId, body]
      )
      return c.json({ data: { accepted: true } })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.post('/api/internal/clusters/:clusterId/of/d1-writer', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const body = (await readJson(c, 4096)) as {
        databaseId?: unknown
        epoch?: unknown
        lsn?: unknown
        writerAddr?: unknown
        cause?: unknown
      }
      const databaseId = body.databaseId
      if (typeof databaseId !== 'string' || !/^[a-z0-9]{26}$/.test(databaseId)) {
        throw new OfControlError(400, 'databaseId must be 26 lowercase alphanumerics')
      }
      const epoch = Number(body.epoch)
      if (!Number.isSafeInteger(epoch) || epoch < 1) {
        throw new OfControlError(400, 'epoch must be a positive integer')
      }
      let lsn: number | null = null
      if (body.lsn !== undefined && body.lsn !== null) {
        lsn = Number(body.lsn)
        if (!Number.isSafeInteger(lsn) || lsn < 0) {
          throw new OfControlError(400, 'lsn must be a non-negative integer')
        }
      }
      let writerAddr: string | null = null
      if (body.writerAddr !== undefined && body.writerAddr !== null) {
        const addr = body.writerAddr
        if (
          typeof addr !== 'string' ||
          addr.length === 0 ||
          addr.length > 256 ||
          addr.endsWith('/') ||
          /\s/.test(addr) ||
          !/^https?:\/\//.test(addr)
        ) {
          throw new OfControlError(
            400,
            'writerAddr must be an http(s) URL without a trailing slash'
          )
        }
        writerAddr = addr
      }
      if (!deps.signing) throw new OfControlError(501, 'Signing is not configured')
      const cause =
        typeof body.cause === 'string' && body.cause.length > 0 && body.cause.length <= 64
          ? body.cause
          : 'D1_AUTO_PROMOTE'
      const result = await deps.store.runCellTransaction(cellId, async (tx) => {
        const applied = await tx.applyD1Writer({ databaseId, epoch, writerAddr, lsn })
        if (!applied) return { applied: false, published: false, revision: null }
        if (!(await tx.lockCell())) throw new OfControlError(409, 'Cell has no state row')
        const revision = await tx.allocateRevision()
        await signAndRecordCellPublication(tx, {
          revision,
          cause,
          workerId: null,
          publishedById: null,
          now: new Date(),
          signing: deps.signing!,
        })
        console.info('[openflare-plane] D1 automatic writer applied', {
          databaseId,
          epoch,
          lsn,
          revision,
        })
        return { applied: true, published: true, revision }
      })
      return c.json({ data: result })
    } catch (error) {
      return respondError(c, error)
    }
  })

  registerCellVolumeBackupRoutes(
    app,
    deps,
    (c) => auth(c, deps),
    (c, error) => respondError(c, error)
  )

  registerCellVolumeRestoreRoutes(
    app,
    deps,
    (c) => auth(c, deps),
    (c, error) => respondError(c, error)
  )

  registerCellOpsReadRoutes(app, deps, auth, respondError)

  registerCellArtifactRoutes(app, deps, auth, respondError)

  registerCellOpsAckRoutes(app, deps, auth, respondError)

  registerCellTelemetryRoutes(app, deps, auth, respondError)
}
