import type { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { OfControlError, bundleKeyFor, verifyRuntimeBundle } from 'openflare-control'
import { type AdminDeps, digest, parse, readBody, sha256 } from './context.js'
import { deleteFailedDeployBytes } from '../bundleRetention.js'
import {
  claimTeamBundle,
  effectiveStagedBundleQuotaBytes,
  effectiveTeamBundleQuotaBytes,
  STAGED_BUNDLE_QUOTA_CODE,
} from '../teamBundleQuotas.js'

type TransactionalBundleStore = {
  registerBundleObject(
    input: { digest: string; bytes: number; createdById?: string | null },
    client?: PoolClient
  ): Promise<void>
}

async function registerBundleInTransaction(
  deps: AdminDeps,
  client: PoolClient,
  d: string,
  bytes: number
): Promise<void> {
  await (deps.store as unknown as TransactionalBundleStore).registerBundleObject(
    { digest: d, bytes, createdById: 'plane-api' },
    client
  )
}

/**
 * Refuse a direct (not yet team-attributed) upload whose new digest would push
 * the bytes of staged bundles that no version references past `quota`, the
 * plane-wide staged cap (`PLANE_STAGED_BUNDLE_QUOTA_BYTES`, independent of
 * the per-team quota). The caller holds the global bundle lock in `client`'s
 * transaction.
 */
async function assertStagedBundleBudget(
  client: PoolClient,
  d: string,
  bytes: number,
  quota: number
): Promise<void> {
  const existing = await client.query('select 1 from plane_bundle_objects where digest=$1', [d])
  if (existing.rowCount) return
  const used = await client.query(
    `select coalesce(sum(b.bytes),0)::bigint as n
       from plane_bundle_objects b
      where not exists (select 1 from plane_versions v where v.bundle_sha256 = b.digest)`
  )
  const staged = Number(used.rows[0]?.n ?? 0)
  if (staged + bytes > quota) {
    throw new OfControlError(
      409,
      `Staged bundle quota exceeded (${staged + bytes}/${quota} bytes)`,
      STAGED_BUNDLE_QUOTA_CODE
    )
  }
}

/**
 * Verify and store one bundle object. Management uploads retain the legacy
 * raw-body digest form for old fixtures/clients; scoped artifact uploads pass
 * `requireRuntimeBundle` so only the canonical self-verifying runtime stored
 * document is accepted.
 *
 * Ingestion is quota-bounded on both attributed paths. A `teamId` upload
 * (the scoped git-runner artifact endpoint) charges the digest against the
 * team's bundle quota in the same transaction that registers and stores it,
 * so the runner cannot stage distinct bundles past the owning team's limit.
 * A `cellId` upload (the direct management PUT) has no team yet — its bytes
 * are charged at version creation — so it is bounded by its own plane-wide
 * cap on staged bytes that no version references yet, serialized under the
 * global bundle lock; deploying a staged bundle moves it out of that
 * unattributed set and into its team's claims. Each check is skipped when
 * its own setting disables it.
 */
export async function uploadPlaneBundle(
  deps: AdminDeps,
  d: string,
  bytes: Uint8Array,
  options: {
    requireRuntimeBundle?: boolean
    teamId?: string
    cellId?: string
  } = {}
): Promise<void> {
  const legacy = !options.requireRuntimeBundle && sha256(bytes) === d
  if (!legacy && !verifyRuntimeBundle(d, bytes)) {
    throw new OfControlError(400, 'Digest does not match the runtime bundle or body')
  }
  const quota = effectiveTeamBundleQuotaBytes(deps.teamBundleQuotaBytes)
  const stagedQuota = effectiveStagedBundleQuotaBytes(deps.stagedBundleQuotaBytes)
  const quotaTeamId = quota !== null ? options.teamId : undefined
  const stagedBudget = stagedQuota !== null && !options.teamId && Boolean(options.cellId)
  const quotaEnforced = Boolean(quotaTeamId) || stagedBudget
  const key = bundleKeyFor(d)
  // Bytes first, registration second: a failed byte write must never leave a
  // live registry row pointing at missing content. Without quota enforcement
  // the byte write happens outside the database transaction, so a concurrent
  // failed-deploy cleanup can still reclaim this identical digest before
  // registration. Re-probe and repair it under the bundle mutation lock, which
  // serializes that cleanup, version admission and retention, then commit the
  // row only after the bytes are known to exist. A crash before commit leaves
  // unreferenced bytes rather than a phantom registry row; ordinary
  // registration failures are cleaned up below. With quota enforcement the
  // quota is decided under the lock before any byte write, so a refused upload
  // lands no bytes, registry row or claim.
  try {
    if (!quotaEnforced) await deps.bundleStore.put(key, bytes)
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      // Canonical lock order is the global bundle lock first (version
      // admission holds it via its admission keys before claiming), then the
      // per-team claim lock. Taking the team lock first could deadlock against
      // a concurrent version admission holding the global lock and waiting on
      // the team lock. The same lock serializes the staged-bytes check with
      // registration, retention and other staged uploads, so concurrent PUTs
      // cannot jointly overshoot the budget.
      await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', ['plane-bundles'])
      if (quotaTeamId && quota !== null) {
        await claimTeamBundle(client, quotaTeamId, d, bytes.byteLength, quota)
      } else if (stagedBudget && stagedQuota !== null) {
        await assertStagedBundleBudget(client, d, bytes.byteLength, stagedQuota)
      }
      const present = deps.bundleStore.has ? await deps.bundleStore.has(key) : false
      if (!present) await deps.bundleStore.put(key, bytes)
      await registerBundleInTransaction(deps, client, d, bytes.byteLength)
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  } catch (error) {
    // The registry transaction (and any team claim) rolls back for ordinary
    // failures; for an uncertain commit failure this recheck is exactly what
    // keeps bytes owned by a row that did commit. Unreferenced bytes are not
    // useful without the registry row, so reclaim them rather than shifting
    // the leak to the object store. The transaction client is always released
    // before this second pool connection is requested, so a size-one pool
    // cannot deadlock.
    await deleteFailedDeployBytes(deps.pool, deps.bundleStore, d).catch(() => false)
    throw error
  }
}

export function registerBundles(app: Hono, deps: AdminDeps): void {
  app.put('/api/v1/cells/:cellId/bundles/:digest', async (c) => {
    const d = c.req.param('digest')
    parse(digest, d)
    const max = deps.maxBundleBytes ?? 128 * 1024 * 1024
    const bytes = new Uint8Array(await readBody(c, max))
    await uploadPlaneBundle(deps, d, bytes, { cellId: c.req.param('cellId') })
    return c.json({ data: { digest: d, bytes: bytes.byteLength } }, 201)
  })

  app.get('/api/v1/cells/:cellId/bundles/:digest', async (c) => {
    const d = c.req.param('digest')
    parse(digest, d)
    const object = await deps.bundleStore.get(bundleKeyFor(d))
    if (!object) throw new OfControlError(404, 'Bundle not found')
    const bytes = new Uint8Array(await new Response(object.stream).arrayBuffer())
    return c.body(bytes, 200, { 'Content-Type': 'application/octet-stream' })
  })
}
