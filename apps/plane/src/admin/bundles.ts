import type { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { OfControlError, bundleKeyFor, verifyRuntimeBundle } from 'openflare-control'
import { type AdminDeps, digest, parse, readBody, sha256 } from './context.js'
import { deleteFailedDeployBytes } from '../bundleRetention.js'
import {
  claimTeamBundle,
  effectiveTeamBundleQuotaBytes,
  TEAM_BUNDLE_QUOTA_CODE,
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
 * are charged at version creation — so it is bounded by a global budget on
 * staged bytes that no version references yet, serialized under the global
 * bundle lock; deploying a staged bundle moves it out of that unattributed
 * set and into its team's claims. With the quota disabled both checks are
 * skipped.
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
  if (options.teamId && quota !== null) {
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      // Canonical lock order is the global bundle lock first (version
      // admission holds it via its admission keys before claiming), then the
      // per-team claim lock. Taking the team lock first here could deadlock
      // against a concurrent version admission holding the global lock and
      // waiting on the team lock.
      await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', ['plane-bundles'])
      await claimTeamBundle(client, options.teamId, d, bytes.byteLength, quota)
      await registerBundleInTransaction(deps, client, d, bytes.byteLength)
      await deps.bundleStore.put(bundleKeyFor(d), bytes)
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      // The claim and registry row rolled back with the transaction; reclaim
      // any bytes written before the failure unless a committed row or
      // version references the digest.
      await deleteFailedDeployBytes(deps.pool, deps.bundleStore, d).catch(() => false)
      throw error
    } finally {
      client.release()
    }
    return
  }
  if (options.cellId && quota !== null) {
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      // The global bundle lock (transaction-scoped here) serializes the
      // staged-bytes check with registration, retention and other staged
      // uploads, so concurrent PUTs cannot jointly overshoot the budget.
      await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', ['plane-bundles'])
      const existing = await client.query('select 1 from plane_bundle_objects where digest=$1', [d])
      if (!existing.rowCount) {
        const used = await client.query(
          `select coalesce(sum(b.bytes),0)::bigint as n
             from plane_bundle_objects b
            where not exists (select 1 from plane_versions v where v.bundle_sha256 = b.digest)`
        )
        const staged = Number(used.rows[0]?.n ?? 0)
        if (staged + bytes.byteLength > quota) {
          throw new OfControlError(
            409,
            `Unreferenced bundle quota exceeded (${staged + bytes.byteLength}/${quota} bytes)`,
            TEAM_BUNDLE_QUOTA_CODE
          )
        }
      }
      await registerBundleInTransaction(deps, client, d, bytes.byteLength)
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
    await deps.bundleStore.put(bundleKeyFor(d), bytes)
    return
  }
  await deps.store.registerBundleObject({
    digest: d,
    bytes: bytes.byteLength,
    createdById: 'plane-api',
  })
  await deps.bundleStore.put(bundleKeyFor(d), bytes)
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
