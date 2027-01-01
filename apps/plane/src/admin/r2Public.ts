import { configureCloudflareDns } from './cloudflareDns.js'
import type { Hono } from 'hono'
import { randomBytes } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import type { Pool, PoolClient } from 'pg'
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
  normalizeHostname,
  parse,
  readJson,
  rows,
  serviceName,
  validateCustomHostname,
  validateManagedHostname,
} from './context.js'
import { mutateCellAndPublish, publishCellInTransaction } from '../publish.js'
import { filterRowsForTeamFeature, type FeatureGateState } from '../featureGates.js'
import { runPlaneCellClientTransaction } from '../planeCellTx.js'
import { assertReleaseCooldownClear } from '../hostnames.js'
import { assertTeamWorkerQuota, lockTeamWorkerQuota } from '../teamQuotas.js'
import {
  activateVersionInTransaction,
  createVersionInTransaction,
  type ActivatableVersion,
} from './workers.js'
import type { VersionBody } from './workers.js'
import { lockWorkerEnvAndKeysBeforeCell, versionAdmissionLockKeys } from './workerVersionLocks.js'

type TransactionalBundleStore = {
  registerBundleObject(
    input: { digest: string; bytes: number; createdById?: string | null },
    client?: PoolClient
  ): Promise<void>
}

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

export function r2PublicWorkerId(bucket: Pick<BucketRow, 'bucket_id' | 'team_id'>): string {
  return bucket.team_id + ':' + r2PublicWorkerName(bucket.bucket_id)
}

export const putR2PublicAccessInput = z.object({ enabled: z.boolean() }).strict()

export const createR2BucketDomainInput = z
  .object({ hostname: z.string().min(1).max(253).optional() })
  .strict()

/**
 * The only R2 public hostname the platform may mark VERIFIED without a DNS
 * proof is the automatic `<bucket>.<worker base domain>` name it assigns
 * itself. Every operator-supplied name must pass a TXT challenge, including
 * names that happen to sit directly beneath the worker base domain: the
 * wildcard certificate and edge route index make those immediately routable,
 * so accepting them on trust would let one tenant claim another tenant's
 * dangling or not-yet-created name.
 */
type HostnamePolicyDeps = Pick<AdminDeps, 'defaultWorkerDomain' | 'reservedWorkerLabels'>

function automaticPublicHostname(deps: HostnamePolicyDeps, bucketName: string): string | null {
  if (!deps.defaultWorkerDomain) return null
  try {
    return validateManagedHostname(
      `${bucketName}.${deps.defaultWorkerDomain}`,
      deps.defaultWorkerDomain,
      deps.reservedWorkerLabels
    ).hostname
  } catch {
    // ignore: a reserved bucket name cannot take the automatic hostname; an
    // operator-supplied custom name can still be attached and verified.
    return null
  }
}

/** Issue (or keep) the `_openflare.<host>` TXT token for a pending claim. */
async function issueDomainChallenge(client: PoolClient, hostnameId: string): Promise<void> {
  await client.query(
    `update plane_hostnames set
       verification_token=case when verification_expires_at > now() then verification_token else $2 end,
       verification_expires_at=case when verification_expires_at > now() then verification_expires_at else now()+interval '24 hours' end
     where id=$1 and verified_at is null and kind='CUSTOM'`,
    [hostnameId, randomBytes(24).toString('base64url')]
  )
}

const DOWNGRADE_R2_CLAIM_SQL = `update plane_hostnames set
  status='PENDING', kind='CUSTOM', verified_at=null,
  verification_token=null, verification_expires_at=null, verification_error=null,
  last_checked_at=null, tls_status=null, tls_error=null, tls_error_kind=null,
  tls_checked_at=null, cert_expires_at=null, tls_action_required=false,
  tls_next_retry_at=null
where id=$1 and kind <> 'CUSTOM'`

type R2HostnameOwnershipRow = {
  id: string
  hostname: string
  bucket_name: string
  team_id: string
  cluster_id: string
}

async function nonCustomR2HostnameRows(
  db: Pool | PoolClient,
  cellId?: string
): Promise<R2HostnameOwnershipRow[]> {
  const buckets = await db.query(
    `select bucket_name,bucket_id,team_id,cluster_id
       from plane_r2_buckets
      where ($1::text is null or cluster_id=$1)
      order by cluster_id,bucket_name`,
    [cellId ?? null]
  )
  const byWorkerId = new Map(
    (buckets.rows as Pick<BucketRow, 'bucket_name' | 'bucket_id' | 'team_id' | 'cluster_id'>[]).map(
      (bucket) => [r2PublicWorkerId(bucket), bucket] as const
    )
  )
  if (byWorkerId.size === 0) return []
  const claims = await db.query(
    `select id,hostname,worker_id
       from plane_hostnames
      where worker_id = any($1::text[]) and kind <> 'CUSTOM'
      order by worker_id,hostname`,
    [[...byWorkerId.keys()]]
  )
  return (
    claims.rows as (Pick<R2HostnameOwnershipRow, 'id' | 'hostname'> & { worker_id: string })[]
  ).flatMap((claim) => {
    const bucket = byWorkerId.get(claim.worker_id)
    if (!bucket) return []
    return [
      {
        id: claim.id,
        hostname: claim.hostname,
        bucket_name: bucket.bucket_name,
        team_id: bucket.team_id,
        cluster_id: bucket.cluster_id,
      },
    ]
  })
}

function isLegacyR2Claim(deps: HostnamePolicyDeps, row: R2HostnameOwnershipRow): boolean {
  return row.hostname !== automaticPublicHostname(deps, row.bucket_name)
}

export interface LegacyR2PublicDomainSweepResult {
  candidates: number
  cells: number
  downgraded: number
  published: number
  failed: number
}

export interface LegacyR2PublicDomainSweepDeps extends HostnamePolicyDeps {
  pool: Pool
  signing?: AdminDeps['signing']
  cellId?: string
  featureFlags?: FeatureGateState
  onError?: (error: unknown, cellId: string) => void
}

export async function sweepLegacyR2PublicDomainClaims(
  deps: LegacyR2PublicDomainSweepDeps
): Promise<LegacyR2PublicDomainSweepResult> {
  const visibleRows = (rows: readonly R2HostnameOwnershipRow[]) =>
    filterRowsForTeamFeature(deps.featureFlags, 'r2PublicAccess', rows, (row) => row.team_id)
  const initial = visibleRows(await nonCustomR2HostnameRows(deps.pool, deps.cellId)).filter((row) =>
    isLegacyR2Claim(deps, row)
  )
  const cells = [...new Set(initial.map((row) => row.cluster_id))].sort()
  const result: LegacyR2PublicDomainSweepResult = {
    candidates: initial.length,
    cells: cells.length,
    downgraded: 0,
    published: 0,
    failed: 0,
  }
  for (const cell of cells) {
    try {
      const outcome = await runPlaneCellClientTransaction(deps.pool, cell, async (tx, client) => {
        const current = visibleRows(await nonCustomR2HostnameRows(client, cell)).filter((row) =>
          isLegacyR2Claim(deps, row)
        )
        let downgraded = 0
        for (const row of current) {
          const updated = await client.query(DOWNGRADE_R2_CLAIM_SQL, [row.id])
          if ((updated.rowCount ?? 0) === 0) continue
          downgraded += 1
          await issueDomainChallenge(client, row.id)
        }
        let published = false
        if (downgraded > 0 && deps.signing) {
          await publishCellInTransaction(tx, {
            cellId: cell,
            signing: deps.signing,
            cause: 'R2_PUBLIC_DOMAIN_SWEEP',
            publishedById: 'plane-r2-public-domain-sweep',
          })
          published = true
        }
        return { downgraded, published }
      })
      result.downgraded += outcome.downgraded
      if (outcome.published) result.published += 1
    } catch (error) {
      // ignore: the per-cell failure is counted and handed to onError so one cell cannot stop the sweep
      result.failed += 1
      deps.onError?.(error, cell)
    }
  }
  return result
}

/**
 * Reconcile the system Worker with the bucket's desired public state. Runs
 * inside a fresh cell mutation so every step — worker row, version, hostname
 * claims, publication — commits or rolls back as one. Idempotent: re-running
 * with unchanged desired state is a no-op apart from the publication.
 */
export interface SyncR2PublicAccessOptions {
  /**
   * Desired-state change (the public-access toggle, an automatic-domain
   * insert, a domain-row delete) to commit atomically with the sync.
   * Runs as the first step of the sync transaction, before the desired
   * state is read back inside the same transaction — so a sync failure
   * rolls the desired state back with it instead of leaving recorded
   * state the serving snapshot disagrees with and a retry cannot reach
   * (a deleted domain row 404s before the retry ever re-syncs).
   */
  applyDesiredState?: (client: PoolClient) => Promise<void>
}

export async function syncR2PublicAccess(
  deps: AdminDeps,
  cell: string,
  bucket: BucketRow,
  options: SyncR2PublicAccessOptions = {}
): Promise<void> {
  const name = r2PublicWorkerName(bucket.bucket_id)
  const workerId = bucket.team_id + ':' + name
  const admissionKeys = versionAdmissionLockKeys(workerId, {
    bindings: [{ type: 'R2', resourceId: bucket.bucket_name }],
  })
  if (!options.applyDesiredState) {
    const domains = await domainRows(deps, bucket.bucket_name)
    if (!bucket.public_access && domains.length === 0) {
      // Nothing desired at all: the system worker, if one lingers, keeps its
      // hostname claims but serves nothing. That state only arises after a
      // disable followed by removing every domain, so it is already correct.
      return
    }
  }
  await mutateCellAndPublish(
    deps,
    {
      cellId: cell,
      cause: 'R2_PUBLIC_ACCESS',
      target: { workerId, requestTeamId: bucket.team_id },
      // Take the same admission locks as a normal deployment before the
      // cell lock: the global bundle lock precedes the bucket lock, and
      // bucket delete also takes the bucket lock before its cell lock. Taking
      // the bundle lock inside the cell transaction would invert the order
      // against concurrent deployments and deadlock.
      beforeCellLock: lockWorkerEnvAndKeysBeforeCell(
        workerId,
        admissionKeys,
        deps.advisoryLockTimeoutMs
      ),
    },
    async (client, tx) => {
      const {
        rows: [purging],
      } = await client.query(
        `select 1 from plane_cell_ops
          where cell_id=$1 and kind='STORAGE_PURGE' and status='PENDING'
            and resource_key=$2 and payload->>'storage'='r2' limit 1`,
        [cell, bucket.bucket_id]
      )
      if (purging) throw new OfControlError(409, 'R2 bucket deletion is pending')
      if (options.applyDesiredState) await options.applyDesiredState(client)
      // Desired state is read back inside the transaction, after the
      // caller's change landed — never from a pre-transaction snapshot.
      const {
        rows: [freshBucket],
      } = await client.query(
        'select public_access from plane_r2_buckets where bucket_name=$1 and cluster_id=$2',
        [bucket.bucket_name, cell]
      )
      if (!freshBucket) throw new OfControlError(404, 'R2 bucket not found')
      const publicAccess = freshBucket.public_access === true
      const { rows: domainTableRows } = await client.query(
        'select hostname from plane_r2_bucket_domains where bucket_name=$1 order by hostname',
        [bucket.bucket_name]
      )
      const domains = domainTableRows.map((r) => r.hostname as string)
      if (!publicAccess && domains.length === 0) return
      const {
        rows: [worker],
      } = await client.query(
        'select id,active_version_id from plane_workers where id=$1 for update',
        [workerId]
      )
      // A domain row is ownership state even while public access is off: the
      // worker must exist to own the claim and hold the TXT challenge, so a
      // third party cannot take the name while the toggle is disabled.
      if (!worker) {
        const {
          rows: [cellRow],
        } = await client.query('select status from plane_cells where cluster_id=$1', [cell])
        if (cellRow?.status === 'LOST') {
          throw new OfControlError(
            409,
            'Cell is lost: new worker placement is refused until it is activated again',
            'OF_CELL_LOST'
          )
        }
        await lockTeamWorkerQuota(client, bucket.team_id)
        await assertTeamWorkerQuota(client, bucket.team_id)
        await client.query(
          `insert into plane_workers (id, team_id, cluster_id, name, entrypoint, compatibility_date)
           values ($1,$2,$3,$4,'main.js',$5)`,
          [workerId, bucket.team_id, cell, name, COMPATIBILITY_DATE]
        )
      }
      if (publicAccess) {
        if (!worker?.active_version_id) {
          const bundle = buildRuntimeBundle({
            mainModule: 'main.js',
            modules: [{ name: 'main.js', type: 'esModule', text: PUBLIC_SOURCE }],
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: [],
          })
          const bytes = new Uint8Array(bundle.bytes)
          await (deps.store as unknown as TransactionalBundleStore).registerBundleObject(
            {
              digest: bundle.digest,
              bytes: bytes.byteLength,
              createdById: 'plane-r2-public',
            },
            client
          )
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
        await client.query(
          `update plane_versions set status='SUPERSEDED'
             where worker_id=$1 and status='ACTIVE'`,
          [workerId]
        )
      }
      // Hostname reconciliation always runs: domain rows are the desired
      // state, claims materialize them. Only the automatic bucket hostname is
      // platform-managed; everything else stays PENDING behind a TXT challenge
      // until the verify endpoint promotes it.
      const autoHostname = automaticPublicHostname(deps, bucket.bucket_name)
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
        const managed = autoHostname !== null && hostname === autoHostname
        const claim = await claimHostname(client, {
          workerId,
          hostname,
          status: managed ? 'VERIFIED' : 'PENDING',
          kind: managed ? 'MANAGED' : 'CUSTOM',
        })
        if (managed) continue
        // Earlier plane builds inserted operator-supplied R2 domains as
        // MANAGED/VERIFIED. Force those rows back through the DNS challenge
        // instead of letting a pre-existing takeover keep routing. A CUSTOM
        // row that already passed the challenge keeps its verification: every
        // later reconcile (toggle, another domain) would otherwise unroute it.
        if (claim.kind !== 'CUSTOM') {
          await client.query(DOWNGRADE_R2_CLAIM_SQL, [claim.id])
        }
        await issueDomainChallenge(client, claim.id)
      }
    }
  )
}

export function registerR2PublicService(app: Hono, deps: AdminDeps): void {
  app.put('/api/v1/cells/:cellId/r2/buckets/:bucketName/public-access', async (c) => {
    const cell = c.req.param('cellId')
    const name = parse(serviceName, c.req.param('bucketName'))
    const body = parse(putR2PublicAccessInput, await readJson(c))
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
    const bucket = await loadBucket(deps, cell, name)
    if (!bucket) throw new OfControlError(404, 'R2 bucket not found')
    // The toggle (and the automatic-domain insert when enabling with no
    // domains yet) commits inside the sync transaction: a failed sync
    // rolls the recorded state back instead of leaving public_access
    // claiming a serving state nothing serves.
    await syncR2PublicAccess(
      deps,
      cell,
      { ...bucket, public_access: body.enabled },
      {
        applyDesiredState: async (client) => {
          await client.query('update plane_r2_buckets set public_access=$2 where bucket_name=$1', [
            name,
            body.enabled,
          ])
          if (autoHostname) {
            await client.query(
              `insert into plane_r2_bucket_domains(bucket_name,hostname)
             select $1,$2 where not exists (select 1 from plane_r2_bucket_domains where bucket_name=$1)
             on conflict do nothing`,
              [name, autoHostname]
            )
          }
        },
      }
    )
    return c.json({ data: { enabled: body.enabled } })
  })

  app.post('/api/v1/cells/:cellId/r2/buckets/:bucketName/domains', async (c) => {
    const cell = c.req.param('cellId')
    const name = parse(serviceName, c.req.param('bucketName'))
    const body = parse(createR2BucketDomainInput, await readJson(c))
    const bucket = await loadBucket(deps, cell, name)
    if (!bucket) throw new OfControlError(404, 'R2 bucket not found')
    if (!validOfBucketName(name)) throw new OfControlError(400, 'Invalid bucket name')
    let hostname: string
    if (body.hostname !== undefined) {
      // Operator-supplied names always go through the custom-name rules: a
      // loose syntax check would let a tenant claim a reserved platform label
      // or another tenant's dangling hostname and serve content there.
      hostname = validateCustomHostname(body.hostname, {
        workerBaseDomain: deps.defaultWorkerDomain,
        reservedWorkerLabels: deps.reservedWorkerLabels,
        previewDomain: deps.previewDomain,
      })
    } else {
      if (!deps.defaultWorkerDomain) throw new OfControlError(400, 'A hostname is required')
      hostname = validateManagedHostname(
        `${name}.${deps.defaultWorkerDomain}`,
        deps.defaultWorkerDomain,
        deps.reservedWorkerLabels
      ).hostname
    }
    const inserted = await deps.pool.query(
      'insert into plane_r2_bucket_domains(bucket_name,hostname) values($1,$2) on conflict do nothing',
      [name, hostname]
    )
    if ((inserted.rowCount ?? 0) === 0) {
      const [existing] = await rows(
        deps,
        'select bucket_name from plane_r2_bucket_domains where hostname=$1',
        [hostname]
      )
      // Re-posting the same domain is an idempotent challenge refresh, but a
      // name attached to another bucket stays a conflict.
      if (existing?.bucket_name !== name) throw new OfControlError(409, 'Domain already attached')
    }
    try {
      await syncR2PublicAccess(deps, cell, bucket)
    } catch (error) {
      if ((inserted.rowCount ?? 0) > 0) {
        await deps.pool.query(
          'delete from plane_r2_bucket_domains where bucket_name=$1 and hostname=$2',
          [name, hostname]
        )
      }
      throw error
    }
    const [claim] = await rows(
      deps,
      `select status, kind, verification_token, verification_expires_at
         from plane_hostnames where worker_id=$1 and hostname=$2`,
      [r2PublicWorkerId(bucket), hostname]
    )
    const status = (claim?.status as string | undefined) ?? 'PENDING'
    const verification =
      status !== 'VERIFIED' && claim?.verification_token && claim.verification_expires_at
        ? {
            name: `_openflare.${hostname}`,
            value: claim.verification_token as string,
            expiresAt: new Date(String(claim.verification_expires_at)).toISOString(),
          }
        : undefined
    return c.json(
      {
        data: {
          hostname,
          status,
          kind: (claim?.kind as string | undefined) ?? 'CUSTOM',
          ...(await configureCloudflareDns(
            c,
            deps,
            bucket.team_id,
            hostname,
            verification?.value,
            automaticPublicHostname(deps, name)
          )),
          ...(verification ? { verification } : {}),
        },
      },
      (inserted.rowCount ?? 0) > 0 ? 201 : 200
    )
  })

  app.post('/api/v1/cells/:cellId/r2/buckets/:bucketName/domains/:hostname/verify', async (c) => {
    const cell = c.req.param('cellId')
    const name = parse(serviceName, c.req.param('bucketName'))
    const host = validateCustomHostname(c.req.param('hostname'), {
      workerBaseDomain: deps.defaultWorkerDomain,
      reservedWorkerLabels: deps.reservedWorkerLabels,
      previewDomain: deps.previewDomain,
    })
    const bucket = await loadBucket(deps, cell, name)
    if (!bucket) throw new OfControlError(404, 'R2 bucket not found')
    const [domain] = await rows(
      deps,
      'select 1 from plane_r2_bucket_domains where bucket_name=$1 and hostname=$2',
      [name, host]
    )
    if (!domain) throw new OfControlError(404, 'Domain not found')
    const workerId = r2PublicWorkerId(bucket)
    const [challenge] = await rows(
      deps,
      `select id, verification_token, team_id from plane_hostnames
          where worker_id=$1 and hostname=$2 and kind='CUSTOM' and verification_expires_at > now()`,
      [workerId, host]
    )
    if (!challenge?.verification_token) {
      throw new OfControlError(409, 'Attach this hostname to request a current TXT record')
    }
    let records: string[][]
    try {
      const txtName = `_openflare.${host}`
      records = deps.resolveHostnameTxt
        ? await deps.resolveHostnameTxt(txtName)
        : await new Resolver({ timeout: 2000, tries: 2 }).resolveTxt(txtName)
    } catch {
      throw new OfControlError(409, 'TXT record unavailable. Check DNS and retry.')
    }
    if (!records.some((r) => r.join('') === challenge.verification_token)) {
      throw new OfControlError(409, 'TXT record does not match')
    }
    const { revision } = await mutateCellAndPublish(
      deps,
      {
        cellId: cell,
        cause: 'R2_PUBLIC_ACCESS',
        target: { workerId, requestTeamId: bucket.team_id },
      },
      async (client) => {
        // The claim was PENDING at insert, so it never faced the release
        // cooldown: becoming routable is the moment the window must bite.
        await assertReleaseCooldownClear(client, host, (challenge.team_id as string | null) ?? null)
        const updated = await client.query(
          `update plane_hostnames set status='VERIFIED', verified_at=now(), last_checked_at=now(),
               verification_error=null, verification_token=null, verification_expires_at=null,
               tls_status=null, tls_error=null, tls_error_kind=null, tls_checked_at=null,
               cert_expires_at=null, tls_action_required=false, tls_next_retry_at=null
             where id=$1 and worker_id=$2 and verification_token=$3 and verification_expires_at > now()`,
          [challenge.id, workerId, challenge.verification_token]
        )
        if (!updated.rowCount) {
          throw new OfControlError(409, 'Verification changed. Refresh the hostname.')
        }
      }
    )
    return c.json({ data: { hostname: host, status: 'VERIFIED', revision } })
  })

  app.delete('/api/v1/cells/:cellId/r2/buckets/:bucketName/domains/:hostname', async (c) => {
    const cell = c.req.param('cellId')
    const name = parse(serviceName, c.req.param('bucketName'))
    const hostname = normalizeHostname(c.req.param('hostname'))
    const bucket = await loadBucket(deps, cell, name)
    if (!bucket) throw new OfControlError(404, 'R2 bucket not found')
    // The domain-row delete commits inside the sync transaction: if the
    // sync fails, the row survives and the DELETE can simply be retried.
    // (Deleting first left the VERIFIED claim routable with no API path
    // back to the sync — the retry 404s on the missing row.)
    await syncR2PublicAccess(deps, cell, bucket, {
      applyDesiredState: async (client) => {
        const deleted = await client.query(
          'delete from plane_r2_bucket_domains where bucket_name=$1 and hostname=$2',
          [name, hostname]
        )
        if ((deleted.rowCount ?? 0) === 0) throw new OfControlError(404, 'Domain not found')
      },
    })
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
  // The delete and revocation share the caller's transaction. Deleting first
  // orders the worker row lock against hook minting, which locks the same row
  // before inserting the credential.
  await client.query(
    `update plane_deploy_hooks set revoked_at=now()
      where target_kind='worker' and target_id=$1 and revoked_at is null`,
    [workerId]
  )
}
