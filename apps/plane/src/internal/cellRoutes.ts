import { resolveMount } from '../r2Mounts.js'
import { Hono, type Context } from 'hono'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  OfControlError,
  bundleKeyFor,
  computeDesiredScope,
  fenceAttestationForEnvelope,
  latestDesiredEnvelope,
  recordDesiredAck,
  signAndRecordCellPublication,
  ofDesiredAckSchema,
  type OfCellTx,
} from 'openflare-control'
import { createRenderInputsCache, loadRenderInputs } from '../renderInputsCache.js'
import { ifNoneMatchMatches } from '../httpCache.js'
import { MAX_BODY, readJson } from '../requestJson.js'
import { readBoundedStream } from '../admin/context.js'

import { registerCellVolumeBackupRoutes } from '../cellVolumeBackups.js'
import { registerCellVolumeRestoreRoutes } from '../cellVolumeRestores.js'

import { registerCellArtifactRoutes } from './cellArtifactRoutes.js'
import {
  parseCellOpsPullLimit,
  registerCellOpsAckRoutes,
  registerCellOpsReadRoutes,
} from './cellOpsRoutes.js'
import { registerCellTelemetryRoutes } from './cellTelemetryRoutes.js'
import { registerNodeUpdaterRoutes } from './nodeUpdaterRoutes.js'
import { isD1SessionToken } from '../d1Session.js'
import { runPlaneCellClientTransaction } from '../planeCellTx.js'
import {
  D1TakeoverRejected,
  D1_TAKEOVER_OP_KIND,
  applyD1TakeoverAck,
  reconcileD1Takeover,
  reconcilePromotedD1TakeoversForCell,
} from '../d1Takeover.js'

import type { AppDeps } from '../routes.js'

type ErrorResponder = (c: Context, error: unknown) => Response

// Cell pull auth is per-cell: the bearer token's sha256 must match the hash
// provisioned for the `clusterId` in the URL (POST .../cells/:cellId/token,
// admin-only). A single global token would let any one cell's leaked
// credential read every other cell's desired state — including every worker
// secret via render-inputs. Unknown cells fail the same way as a bad token.
//
// A cell the operator declared LOST keeps a valid token (it may come back and
// must converge on the empty loss projection), but that credential no longer
// reaches tenant data or secrets: every route refuses it with OF_CELL_LOST
// unless the route opts in with `allowLost`. Only the desired-state
// convergence routes do (desired, desired/ack and render-inputs, whose
// snapshot is empty for a LOST cell). The status is read after the token
// comparison so an unauthenticated caller learns nothing about it.
async function auth(
  c: Context,
  deps: AppDeps,
  options: { allowLost?: boolean } = {}
): Promise<string> {
  const header = c.req.header('authorization') ?? ''
  const got = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  const cellId = c.req.param('clusterId')!
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(cellId) || !got) {
    throw new OfControlError(401, 'Invalid cell controller token')
  }
  const { rows } = await deps.pool.query(
    `select t.token_hash, c.status
       from plane_cell_tokens t
       left join plane_cells c on c.cell_id = t.cell_id
      where t.cell_id=$1`,
    [cellId]
  )
  const row = rows[0] as { token_hash?: string; status?: string | null } | undefined
  const expected = row?.token_hash ?? ''
  const a = Buffer.from(createHash('sha256').update(got).digest('hex'))
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new OfControlError(401, 'Invalid cell controller token')
  }
  if (row?.status === 'LOST' && !options.allowLost) {
    throw new OfControlError(
      403,
      'Cell has been declared lost; only desired-state convergence is served',
      'OF_CELL_LOST'
    )
  }
  return cellId
}

/** Cell auth for the routes a LOST cell still needs to converge on its empty projection. */
const authConverging = (c: Context, deps: AppDeps) => auth(c, deps, { allowLost: true })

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

/** Minimum interval between stored desired-poll timestamps for one cell. */
export const CELL_POLL_RECORD_INTERVAL_MS = 5_000

/**
 * Best-effort liveness stamp for a desired poll. Publishes hold the cell row
 * lock for their whole transaction, so the update skips a locked row instead
 * of waiting on it (the next poll records it), and a failed write is logged
 * rather than failing the poll: liveness must never stop a cell from reading
 * its desired state.
 */
async function recordCellPoll(deps: AppDeps, cellId: string): Promise<void> {
  try {
    await deps.pool.query(
      `update plane_cells
          set last_poll_at = now()
        where cell_id = (
          select cell_id
            from plane_cells
           where cell_id = $1
             and (last_poll_at is null
                  or last_poll_at <= now() - $2::int * interval '1 millisecond')
           for update skip locked
        )`,
      [cellId, CELL_POLL_RECORD_INTERVAL_MS]
    )
  } catch (error) {
    console.warn('[openflare-plane] recording cell desired poll failed', {
      cellId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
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

/**
 * Thrown inside the D1 ack transaction when a DONE PROMOTE ack cannot be
 * committed safely (invalid writer result, no signing key, no cell row to
 * publish under). Rolling the transaction back leaves the op PENDING so the
 * cell retries it instead of the promotion being consumed without effect.
 */
class PromotionRejected extends Error {}

export function registerInternalCellRoutes(
  app: Hono,
  deps: AppDeps,
  respondError: ErrorResponder
): void {
  // Parsed asset manifests, keyed by (team, digest). A cell that retries a
  // digest absent from every manifest used to make the object route fetch and
  // parse up to 200 manifests per request; the cache turns repeated misses
  // into in-memory lookups. A manifest is content-addressed, so a cached
  // digest set cannot disagree with the stored object while the key exists.
  // The cache is bounded both by entry count and by the total number of
  // cached digests: one manifest may declare thousands of files.
  const manifestCache = new Map<
    string,
    { expiresAt: number; digests: Set<string> | null; size: number }
  >()
  const MANIFEST_CACHE_TTL_MS = 30_000
  const MANIFEST_CACHE_MAX_ENTRIES = 256
  const MANIFEST_CACHE_MAX_DIGESTS = 65_536
  let cachedDigests = 0

  async function manifestDigests(team: string, digest: string): Promise<Set<string> | null> {
    const store = deps.assetStore
    if (!store) return null
    const key = `${team}/${digest}`
    const now = Date.now()
    const cached = manifestCache.get(key)
    if (cached && cached.expiresAt > now) return cached.digests
    if (cached) {
      manifestCache.delete(key)
      cachedDigests -= cached.size
    }
    const bytes = await store.getManifest(team, digest)
    let digests: Set<string> | null = null
    if (bytes) {
      try {
        const parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as {
          files?: { sha256?: unknown }[]
        }
        digests = new Set(
          (parsed.files ?? [])
            .map((file) => file?.sha256)
            .filter((sha): sha is string => typeof sha === 'string')
        )
      } catch {
        // ignore: a corrupt manifest is cached as "no digests" so repeated
        // requests do not re-read it before the TTL expires
      }
    }
    const size = digests?.size ?? 0
    while (
      manifestCache.size > 0 &&
      (manifestCache.size >= MANIFEST_CACHE_MAX_ENTRIES ||
        cachedDigests + size > MANIFEST_CACHE_MAX_DIGESTS)
    ) {
      const oldest = manifestCache.keys().next().value
      if (oldest === undefined) break
      const evicted = manifestCache.get(oldest)!
      manifestCache.delete(oldest)
      cachedDigests -= evicted.size
    }
    // A manifest larger than the whole digest budget is still served, just
    // never cached.
    if (size <= MANIFEST_CACHE_MAX_DIGESTS) {
      manifestCache.set(key, { expiresAt: now + MANIFEST_CACHE_TTL_MS, digests, size })
      cachedDigests += size
    }
    return digests
  }

  app.use('/api/internal/clusters/:clusterId/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    await next()
  })

  app.get('/api/internal/clusters/:clusterId/of/desired', async (c) => {
    try {
      const cellId = await authConverging(c, deps)
      await reconcilePromotedD1TakeoversForCell(deps.pool, cellId, deps.signing)
      const ifNoneMatch = c.req.header('if-none-match')
      if (ifNoneMatch) {
        const latestRevision = await latestPublicationRevision(deps, cellId)
        if (latestRevision !== null) {
          const etag = desiredEntityTag(cellId, latestRevision)
          if (ifNoneMatchMatches(ifNoneMatch, etag)) {
            await recordCellPoll(deps, cellId)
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
      await recordCellPoll(deps, cellId)
      return c.body(JSON.stringify(envelope), 200, headers)
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.post('/api/internal/clusters/:clusterId/of/desired/ack', async (c) => {
    try {
      const cellId = await authConverging(c, deps)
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

  // Render inputs contain every worker and container secret of the cell;
  // changes are rare, while the cell polls every 10s. Cache the serialized
  // snapshot per cell behind the database invalidation watermark (see the
  // plane_render_inputs_dirty triggers in schema.sql) and honor
  // conditional-fetch like `/desired` does.
  const renderInputsCache = createRenderInputsCache()
  app.get('/api/internal/clusters/:clusterId/of/render-inputs', async (c) => {
    try {
      const cellId = await authConverging(c, deps)
      const snapshot = await loadRenderInputs(renderInputsCache, deps.pool, cellId, deps.secrets)
      if (ifNoneMatchMatches(c.req.header('if-none-match'), snapshot.etag)) {
        return c.body(null, 304, { ETag: snapshot.etag })
      }
      return c.body(snapshot.body, 200, {
        'Content-Type': 'application/json',
        ETag: snapshot.etag,
      })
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
                     or exists (
                       select 1
                         from jsonb_array_elements(
                           case
                             when jsonb_typeof(worker -> 'trafficSplit') = 'array'
                               then worker -> 'trafficSplit'
                             else '[]'::jsonb
                           end
                         ) as split_member
                        where split_member ->> 'artifactDigest' = $2
                     )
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
        await object.stream.cancel().catch(() => undefined)
        throw new OfControlError(413, 'Bundle exceeds the configured size limit')
      }
      // The backend may not report a length. Enforce the cap while streaming
      // and cancel the source on overflow: buffering the whole object first
      // would let concurrent pulls of an oversized/corrupt bundle multiply
      // plane memory until it restarts.
      const bytes = await readBoundedStream(
        object.stream,
        maxBytes,
        new OfControlError(413, 'Bundle exceeds the configured size limit')
      )
      return c.body(new Uint8Array(bytes), 200, { 'Content-Type': 'application/octet-stream' })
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
        const digests = await manifestDigests(row.team_id, row.manifest)
        if (!digests?.has(digest)) continue
        const bytes = await store.getObject(row.team_id, digest)
        if (bytes) {
          return c.body(new Uint8Array(bytes).buffer, 200, {
            'Content-Type': 'application/octet-stream',
          })
        }
      }
      throw new OfControlError(404, 'Not found')
    } catch (error) {
      return respondError(c, error)
    }
  })

  // D1 ops: PENDING, unexpired rows in SERIAL order. The cell dedupes by id;
  // the ACK moves the row terminal. The `?limit=` contract is the same one
  // as the generic cell-ops pull (default 64, hard cap 100, invalid values
  // are a 400) — the cell asks for 64 here too, and strict seq order keeps
  // per-database write order on this channel.
  app.get('/api/internal/clusters/:clusterId/of/d1-ops', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const limit = parseCellOpsPullLimit(c.req.query('limit'))
      // Stamping delivered_at on first offer mirrors plane_cell_ops: it is
      // what lets the job sweeper tell an expired op the cell never saw
      // (safe to expire) from one that may still ack late. The update is
      // coalesce-only, so re-offering a pending op never moves the stamp.
      // A delivered TAKEOVER is different: expiry no longer proves the
      // writer-side job did not start, so an active takeover's op stays
      // redeliverable and its deadline rolls forward on each offer. That lets
      // a restarted controller replay its journaled outcome — or safely rerun
      // the manifest-resumable takeover — instead of answering EXPIRED before
      // the target has had a chance to reconcile. The outer update repeats the
      // eligibility predicate so a racing ack cannot be re-offered after the
      // candidate CTE picked it but before this statement takes its row lock.
      const { rows: offered } = await deps.pool.query(
        `with candidates as (
           select p.id
             from plane_d1_ops p
            where p.cell_id=$1 and p.status='PENDING'
              and (
                p.expires_at is null or p.expires_at > now()
                or (
                  p.kind='TAKEOVER'
                  and p.delivered_at is not null
                  and exists (
                    select 1 from plane_d1_takeovers t
                     where t.op_id=p.id and t.state in ('PENDING','RUNNING')
                  )
                )
              )
            order by p.seq limit $2
         )
         update plane_d1_ops o
            set delivered_at = coalesce(o.delivered_at, now()),
                expires_at = case
                  when o.kind='TAKEOVER'
                       and exists (
                         select 1 from plane_d1_takeovers t
                          where t.op_id=o.id and t.state in ('PENDING','RUNNING')
                       )
                       and (o.expires_at is null or o.expires_at < now() + interval '1 hour')
                    then now() + interval '1 hour'
                  else o.expires_at
                end
           from candidates
          where o.id=candidates.id
            and o.cell_id=$1
            and o.status='PENDING'
            and (
              o.expires_at is null or o.expires_at > now()
              or (
                o.kind='TAKEOVER'
                and o.delivered_at is not null
                and exists (
                  select 1 from plane_d1_takeovers t
                   where t.op_id=o.id and t.state in ('PENDING','RUNNING')
                )
              )
            )
          returning o.id, o.seq, o.database_id, o.kind, o.payload, o.expires_at`,
        [cellId, limit]
      )
      const rows = [...offered].sort((a, b) => Number(a.seq) - Number(b.seq))
      const takeoverOps = rows
        .filter((row) => row.kind === D1_TAKEOVER_OP_KIND)
        .map((row) => String(row.id))
      if (takeoverOps.length > 0) {
        await deps.pool.query(
          `update plane_d1_takeovers
              set state='RUNNING', updated_at=now()
            where op_id = any($1::text[]) and state='PENDING'`,
          [takeoverOps]
        )
      }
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
      // A DONE PROMOTE ack must be validated before the op is consumed: only
      // a recorded publication makes the new writer visible to every cell, so
      // committing the writer without one leaves writes split across the old
      // and new writer, and acking a malformed result drops the promotion for
      // good. Read each candidate's kind and payload up front (one query for
      // the batch) and refuse before the transaction when it cannot be
      // applied. A refused ack leaves the op PENDING for the cell to retry.
      const signing = deps.signing
      const pendingOps = new Map<number, { id: string; kind: string; payload: unknown }>()
      const pendingSeqs = acks
        .slice(0, 500)
        .map((raw) => Number((raw as { seq?: unknown } | null)?.seq))
        .filter((seq) => Number.isSafeInteger(seq) && seq >= 0)
      if (pendingSeqs.length) {
        const { rows } = await deps.pool.query(
          `select seq, id, kind, payload from plane_d1_ops
            where cell_id=$1 and seq=any($2::bigint[]) and status='PENDING'`,
          [cellId, pendingSeqs.map(String)]
        )
        for (const row of rows as {
          seq: string | number
          id: string
          kind: string
          payload: unknown
        }[]) {
          pendingOps.set(Number(row.seq), {
            id: String(row.id),
            kind: String(row.kind),
            payload: row.payload,
          })
        }
      }
      for (const raw of acks.slice(0, 500)) {
        const ack = raw as {
          seq?: unknown
          status?: unknown
          result?: unknown
          error?: unknown
          bookmark?: unknown
        }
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
        const pending = pendingOps.get(seq)
        let bookmark: string | null = null
        if (ack.bookmark !== undefined && ack.bookmark !== null) {
          if (typeof ack.bookmark !== 'string' || !isD1SessionToken(ack.bookmark)) {
            malformed++
            continue
          }
          // Only a DONE EXECUTE response carries a session bookmark. Other op
          // kinds may reuse the cell's bookmark-enabled execute client but do
          // not participate in D1 sessions.
          if (status === 'DONE' && pending?.kind === 'EXECUTE') bookmark = ack.bookmark
        }
        if (pending?.kind === 'PROMOTE' && status === 'DONE') {
          if (!signing) {
            console.warn('[openflare-plane] PROMOTE ack refused: signing is not configured')
            malformed++
            continue
          }
          if (!parsePromotionResult(pending.payload, ack.result)) {
            console.warn('[openflare-plane] PROMOTE acked without a valid writer result')
            malformed++
            continue
          }
        }
        if (pending?.kind === D1_TAKEOVER_OP_KIND && status === 'DONE' && !signing) {
          console.warn('[openflare-plane] TAKEOVER ack refused: signing is not configured')
          malformed++
          continue
        }
        let outcome: { acked: boolean; published: boolean }
        const ackError = typeof ack.error === 'string' ? ack.error.slice(0, 2048) : null
        const handleAck = async (
          tx: OfCellTx,
          client?: PoolClient
        ): Promise<{ acked: boolean; published: boolean }> => {
          const op = await tx.ackD1Op({
            seq,
            status,
            result: ack.result ?? null,
            error: ackError,
            bookmark,
          })
          if (!op) return { acked: false, published: false }
          if (op.kind === D1_TAKEOVER_OP_KIND) {
            if (!client || !pending) {
              throw new D1TakeoverRejected('takeover ack outside a cell client transaction')
            }
            const result = await applyD1TakeoverAck(client, {
              opId: pending.id,
              status,
              result: ack.result ?? null,
              error: ackError,
              signing,
            })
            return { acked: true, published: result.published }
          }
          if (status !== 'DONE' || op.kind !== 'PROMOTE') {
            return { acked: true, published: false }
          }
          const promotion = parsePromotionResult(op.payload, ack.result)
          if (!promotion || !signing) throw new PromotionRejected()
          const changed = await tx.applyD1Writer({
            databaseId: op.databaseId,
            epoch: promotion.epoch,
            writerAddr: promotion.writerAddr,
            lsn: promotion.lsn,
          })
          // The writer CAS lost (stale epoch): the writer did not change, so
          // consuming the op needs no publication.
          if (!changed) return { acked: true, published: false }
          // Committing the new writer without its publication is the
          // split-brain failure this endpoint must never produce: roll back
          // and leave the op PENDING instead.
          if (!(await tx.lockCell())) throw new PromotionRejected()
          const revision = await tx.allocateRevision()
          await signAndRecordCellPublication(tx, {
            revision,
            cause: 'D1_PROMOTE',
            workerId: null,
            publishedById: null,
            now: new Date(),
            signing,
          })
          console.info('[openflare-plane] D1 PROMOTE applied', {
            databaseId: op.databaseId,
            epoch: promotion.epoch,
            lsn: promotion.lsn,
            revision,
          })
          return { acked: true, published: true }
        }
        try {
          outcome =
            pending?.kind === D1_TAKEOVER_OP_KIND
              ? await runPlaneCellClientTransaction(deps.pool, cellId, (tx, client) =>
                  handleAck(tx, client)
                )
              : await deps.store.runCellTransaction(cellId, (tx) => handleAck(tx))
        } catch (error) {
          if (error instanceof PromotionRejected || error instanceof D1TakeoverRejected) {
            malformed++
            continue
          }
          throw error
        }
        if (outcome.acked) acked++
        if (outcome.published) published++
        // A duplicate DONE ack for a takeover already consumed by the plane is
        // still a cell reconnect signal: if the promotion was preserved behind
        // a late name conflict, retry reconciliation now that the cell is back.
        if (!outcome.acked && status === 'DONE' && signing) {
          const { rows: reconcileRows } = await deps.pool.query(
            `select t.takeover_id, t.state
               from plane_d1_ops o
               join plane_d1_takeovers t on t.op_id=o.id
              where o.cell_id=$1 and o.seq=$2 and o.kind=$3 and o.status='DONE'
                and t.state in ('PENDING','RUNNING')
                and t.epoch is not null and t.lsn is not null
              limit 1`,
            [cellId, seq, D1_TAKEOVER_OP_KIND]
          )
          const candidate = reconcileRows[0] as { takeover_id: string; state: string } | undefined
          if (candidate) {
            const view = await reconcileD1Takeover(
              deps.pool,
              String(candidate.takeover_id),
              signing
            )
            if (view?.state === 'DONE') published++
          }
        }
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

  registerNodeUpdaterRoutes(app, deps, auth, respondError)
}
