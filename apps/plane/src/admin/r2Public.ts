import type { Hono } from 'hono'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import {
  buildRuntimeBundle,
  bundleKeyFor,
  OfControlError,
  validOfBucketName,
} from 'openflare-control'
import {
  type AdminDeps,
  claimHostname,
  parse,
  readJson,
  rows,
  serviceName,
  validateManagedHostname,
} from './context.js'
import { mutateCellAndPublish } from '../publish.js'
import { assertTeamWorkerQuota, lockTeamWorkerQuota } from '../teamQuotas.js'
import {
  activateVersionInTransaction,
  createVersionInTransaction,
  type ActivatableVersion,
} from './workers.js'
import type { VersionBody } from './workers.js'

/**
 * Public access to R2 buckets is served by a plane-synthesized system Worker:
 * one hidden Worker per bucket whose only binding is a read-only handle on the
 * physical bucket. Because the system Worker is an ordinary worker row, the
 * entire edge path — hostname claims, snapshot publication, workerd routing —
 * rides unchanged infrastructure. The `sys-r2-` name prefix is outside what
 * the management API accepts for user workers, so ownership cannot collide.
 */
export const R2_PUBLIC_WORKER_PREFIX = 'sys-r2-'

export function r2PublicWorkerName(bucketId: string): string {
  return R2_PUBLIC_WORKER_PREFIX + bucketId.replace(/^(ofp|of)-/, '').slice(0, 24)
}

const PUBLIC_SOURCE = `export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { allow: 'GET, HEAD' },
      })
    }
    let key
    try {
      key = decodeURIComponent(new URL(request.url).pathname.slice(1))
    } catch {
      return new Response('Not Found', { status: 404 })
    }
    if (!key) return new Response('Not Found', { status: 404 })
    const object = await env.BUCKET.get(key)
    if (!object) return new Response('Not Found', { status: 404 })
    const headers = new Headers()
    const meta = object.httpMetadata ?? {}
    if (meta.contentType) headers.set('content-type', meta.contentType)
    if (meta.contentLanguage) headers.set('content-language', meta.contentLanguage)
    if (meta.contentDisposition) headers.set('content-disposition', meta.contentDisposition)
    if (meta.contentEncoding) headers.set('content-encoding', meta.contentEncoding)
    if (meta.cacheControl) headers.set('cache-control', meta.cacheControl)
    if (meta.cacheExpiry) headers.set('expires', new Date(meta.cacheExpiry).toUTCString())
    if (object.etag) headers.set('etag', object.etag)
    return new Response(object.body, { headers })
  }
}
`

const COMPATIBILITY_DATE = '2025-01-01'

type BucketRow = {
  bucket_name: string
  bucket_id: string
  team_id: string
  cluster_id: string
  public_access: boolean
}

async function loadBucket(
  deps: AdminDeps,
  cell: string,
  bucketName: string
): Promise<BucketRow | undefined> {
  const [bucket] = await rows(
    deps,
    'select bucket_name,bucket_id,team_id,cluster_id,public_access from plane_r2_buckets where bucket_name=$1 and cluster_id=$2',
    [bucketName, cell]
  )
  return bucket as BucketRow | undefined
}

async function domainRows(deps: AdminDeps, bucketName: string): Promise<string[]> {
  const list = await rows(
    deps,
    'select hostname from plane_r2_bucket_domains where bucket_name=$1 order by hostname',
    [bucketName]
  )
  return list.map((r) => r.hostname as string)
}

/**
 * Reconcile the system Worker with the bucket's desired public state. Runs
 * inside a fresh cell mutation so every step — worker row, version, hostname
 * claims, publication — commits or rolls back as one. Idempotent: re-running
 * with unchanged desired state is a no-op apart from the publication.
 */
export async function syncR2PublicAccess(
  deps: AdminDeps,
  cell: string,
  bucket: BucketRow
): Promise<void> {
  const name = r2PublicWorkerName(bucket.bucket_id)
  const workerId = bucket.team_id + ':' + name
  const domains = await domainRows(deps, bucket.bucket_name)
  if (!bucket.public_access && domains.length === 0) {
    // Nothing desired at all: the system worker, if one lingers, keeps its
    // hostname claims but serves nothing. That state only arises after a
    // disable followed by removing every domain, so it is already correct.
    return
  }
  await mutateCellAndPublish(
    deps,
    {
      cellId: cell,
      cause: 'R2_PUBLIC_ACCESS',
      target: { workerId, requestTeamId: bucket.team_id },
    },
    async (client, tx) => {
      if (bucket.public_access) {
        const {
          rows: [worker],
        } = await client.query(
          'select id,active_version_id from plane_workers where id=$1 for update',
          [workerId]
        )
        if (!worker) {
          await lockTeamWorkerQuota(client, bucket.team_id)
          await assertTeamWorkerQuota(client, bucket.team_id)
          await client.query(
            `insert into plane_workers (id, team_id, cluster_id, name, entrypoint, compatibility_date)
             values ($1,$2,$3,$4,'main.js',$5)`,
            [workerId, bucket.team_id, cell, name, COMPATIBILITY_DATE]
          )
        }
        if (!worker?.active_version_id) {
          const bundle = buildRuntimeBundle({
            mainModule: 'main.js',
            modules: [{ name: 'main.js', type: 'esModule', text: PUBLIC_SOURCE }],
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: [],
          })
          const bytes = new Uint8Array(bundle.bytes)
          await deps.store.registerBundleObject({
            digest: bundle.digest,
            bytes: bytes.byteLength,
            createdById: 'plane-r2-public',
          })
          await deps.bundleStore.put(bundleKeyFor(bundle.digest), bytes)
          const requestedVersionId = `v-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
          const versionInput = {
            versionId: requestedVersionId,
            bundleSha256: bundle.digest,
            bundleBytes: bytes.byteLength,
            mainModule: 'main.js',
            modules: ['main.js'],
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: [],
            bindings: [
              {
                type: 'R2',
                name: 'BUCKET',
                resourceId: bucket.bucket_name,
                permissionRead: true,
                permissionWrite: false,
              },
            ],
            crons: [],
            vars: {},
            secrets: {},
          } as unknown as VersionBody
          // Re-enabling after a disable reproduces an identical bundle and
          // bindings, so the store deduplicates to the version created the
          // first time. Activate whatever id the store returns, not the id we
          // proposed, or activation fails with "Version not found".
          const { version } = await createVersionInTransaction(
            deps,
            workerId,
            versionInput,
            client,
            'plane-r2-public'
          )
          const versionId = version.versionId
          const activation: ActivatableVersion = {
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: [],
            versionId,
            varValues: {},
            bindings: versionInput.bindings as ActivatableVersion['bindings'],
          }
          await activateVersionInTransaction(tx, bucket.team_id, workerId, activation)
        }
      } else {
        // Public access off: nothing may serve, but the worker row and its
        // hostname claims persist so re-enabling never races a third party
        // for the same hostnames.
        await client.query('update plane_workers set active_version_id=null where id=$1', [
          workerId,
        ])
      }
      // Hostname reconciliation always runs while the worker exists: domain
      // rows are the desired state, claims materialize them.
      const {
        rows: [workerRow],
      } = await client.query('select 1 from plane_workers where id=$1', [workerId])
      if (workerRow) {
        const current = (
          await client.query('select id, hostname from plane_hostnames where worker_id=$1', [
            workerId,
          ])
        ).rows as { id: string; hostname: string }[]
        const desired = new Set(domains)
        for (const row of current) {
          if (!desired.has(row.hostname)) {
            await client.query('delete from plane_hostnames where id=$1', [row.id])
          }
        }
        for (const hostname of desired) {
          if (!current.some((row) => row.hostname === hostname)) {
            await claimHostname(client, {
              workerId,
              hostname,
              status: 'VERIFIED',
              kind: 'MANAGED',
            })
          }
        }
      }
    }
  )
}

export function registerR2PublicService(app: Hono, deps: AdminDeps): void {
  app.put('/api/v1/cells/:cellId/r2/buckets/:bucketName/public-access', async (c) => {
    const cell = c.req.param('cellId')
    const name = parse(serviceName, c.req.param('bucketName'))
    const body = parse(z.object({ enabled: z.boolean() }).strict(), await readJson(c))
    // Resolve the automatic hostname before persisting the toggle: a name
    // that cannot become a hostname must not leave public_access=true behind
    // with no serving worker.
    const autoHostname =
      body.enabled && deps.defaultWorkerDomain
        ? validateManagedHostname(
            `${name}.${deps.defaultWorkerDomain}`,
            deps.defaultWorkerDomain,
            deps.reservedWorkerLabels
          ).hostname
        : null
    const client = await deps.pool.connect()
    let bucket: BucketRow | undefined
    try {
      await client.query('begin')
      await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', ['r2:' + name])
      const {
        rows: [row],
      } = await client.query(
        'select bucket_name,bucket_id,team_id,cluster_id,public_access from plane_r2_buckets where bucket_name=$1 and cluster_id=$2 for update',
        [name, cell]
      )
      if (!row) throw new OfControlError(404, 'R2 bucket not found')
      await client.query('update plane_r2_buckets set public_access=$2 where bucket_name=$1', [
        name,
        body.enabled,
      ])
      bucket = { ...(row as BucketRow), public_access: body.enabled }
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    // Enabling with no domain rows yet auto-assigns the managed hostname.
    if (autoHostname && (await domainRows(deps, name)).length === 0) {
      await deps.pool.query(
        'insert into plane_r2_bucket_domains(bucket_name,hostname) values($1,$2) on conflict do nothing',
        [name, autoHostname]
      )
    }
    await syncR2PublicAccess(deps, cell, bucket!)
    return c.json({ data: { enabled: body.enabled } })
  })

  app.post('/api/v1/cells/:cellId/r2/buckets/:bucketName/domains', async (c) => {
    const cell = c.req.param('cellId')
    const name = parse(serviceName, c.req.param('bucketName'))
    const body = parse(
      z.object({ hostname: z.string().min(1).max(253).optional() }).strict(),
      await readJson(c)
    )
    const bucket = await loadBucket(deps, cell, name)
    if (!bucket) throw new OfControlError(404, 'R2 bucket not found')
    if (!validOfBucketName(name)) throw new OfControlError(400, 'Invalid bucket name')
    const hostname = (
      body.hostname ??
      (deps.defaultWorkerDomain
        ? validateManagedHostname(
            `${name}.${deps.defaultWorkerDomain}`,
            deps.defaultWorkerDomain,
            deps.reservedWorkerLabels
          ).hostname
        : null)
    )?.toLowerCase()
    if (!hostname) throw new OfControlError(400, 'A hostname is required')
    if (!/^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$/.test(hostname) || hostname.includes('..'))
      throw new OfControlError(400, 'Invalid hostname')
    const inserted = await deps.pool.query(
      'insert into plane_r2_bucket_domains(bucket_name,hostname) values($1,$2) on conflict do nothing',
      [name, hostname]
    )
    if ((inserted.rowCount ?? 0) === 0) throw new OfControlError(409, 'Domain already attached')
    try {
      await syncR2PublicAccess(deps, cell, bucket)
    } catch (error) {
      await deps.pool.query(
        'delete from plane_r2_bucket_domains where bucket_name=$1 and hostname=$2',
        [name, hostname]
      )
      throw error
    }
    return c.json({ data: { hostname } }, 201)
  })

  app.delete('/api/v1/cells/:cellId/r2/buckets/:bucketName/domains/:hostname', async (c) => {
    const cell = c.req.param('cellId')
    const name = parse(serviceName, c.req.param('bucketName'))
    const hostname = c.req.param('hostname').toLowerCase()
    const bucket = await loadBucket(deps, cell, name)
    if (!bucket) throw new OfControlError(404, 'R2 bucket not found')
    const deleted = await deps.pool.query(
      'delete from plane_r2_bucket_domains where bucket_name=$1 and hostname=$2',
      [name, hostname]
    )
    if ((deleted.rowCount ?? 0) === 0) throw new OfControlError(404, 'Domain not found')
    await syncR2PublicAccess(deps, cell, bucket)
    return c.json({ data: { deleted: true } })
  })
}

/** Referenced by the bucket delete path: remove the synthesized worker inside
 * the caller's transaction so the binding-reference check observes no serving
 * version and the hostname claims cascade away with the worker row. */
export async function deleteR2PublicWorkerInTransaction(
  client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  bucket: { bucket_id: string; team_id: string }
): Promise<void> {
  const workerId = bucket.team_id + ':' + r2PublicWorkerName(bucket.bucket_id)
  await client.query('delete from plane_workers where id=$1', [workerId])
}
