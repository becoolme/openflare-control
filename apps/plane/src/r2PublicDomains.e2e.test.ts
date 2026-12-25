/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * R2 public bucket hostname ownership.
 *
 * A caller-supplied hostname used to be inserted verbatim and claimed as
 * MANAGED/VERIFIED, so any holder of an r2:write credential could take over a
 * reserved platform label or another tenant's dangling name and serve bucket
 * content there. These tests pin the fail-closed path: only the automatic
 * `<bucket>.<worker base domain>` name is platform-managed, every other name
 * stays PENDING behind a TXT challenge, and verification is what promotes it.
 */
import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { applySchema } from './applySchema.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { publishCell } from './publish.js'
import { r2PublicWorkerId, sweepLegacyR2PublicDomainClaims } from './admin/r2Public.js'
import { databaseNow } from './testing/databaseNow.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'r2-public-domain-token'
const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
const BASE_DOMAIN = `r2-public-${suffix}.example.test`
const SIGNING_SECRET = 'r2-public-domain-signing-key-0123456789'

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  /** When true, put() throws — injected bundle-store failure for syncs. */
  failPut = false
  async put(_key: string, body: Uint8Array) {
    if (this.failPut) throw new Error('injected bundle store failure')
    const digest = createHash('sha256').update(body).digest('hex')
    this.objects.set(digest, body)
    return { key: bundleKeyFor(digest), sha256: digest }
  }
  async get(key: string) {
    const body = this.objects.get(key.slice(key.lastIndexOf('/') + 1))
    if (!body) return null
    return {
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body)
          controller.close()
        },
      }),
      bytes: body.byteLength,
    }
  }
}

maybe('R2 public bucket domain ownership', () => {
  const dns = new Map<string, string[][]>()
  let pool: Pool
  const bundles = new MemoryBundles()
  let store: ReturnType<typeof createPlaneStore>
  let signing: ReturnType<typeof resolvePlaneSigningKey>
  let app: ReturnType<typeof createApp>
  const cell = `r2pub-${suffix}`
  const teamA = `r2pa-${suffix}`
  const teamB = `r2pb-${suffix}`
  const base = `/api/v1/cells/${cell}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }

  async function call(
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const createBucket = (team: string, bucket: string) =>
    call('POST', `${base}/r2/buckets`, { teamId: team, bucketName: bucket })
  const attachDomain = (bucket: string, hostname?: string) =>
    call('POST', `${base}/r2/buckets/${bucket}/domains`, hostname === undefined ? {} : { hostname })
  const verifyDomain = (bucket: string, hostname: string) =>
    call('POST', `${base}/r2/buckets/${bucket}/domains/${hostname}/verify`)
  const claim = async (hostname: string) => {
    const { rows } = await pool.query(
      'select status, kind, verification_token from plane_hostnames where hostname=$1',
      [hostname]
    )
    return rows[0] as
      { status: string; kind: string; verification_token: string | null } | undefined
  }
  const publishedHostnames = async (): Promise<string[]> => {
    const publication = await store.latestPublication(cell)
    const payload = (publication?.envelope as { payload?: unknown } | undefined)?.payload as
      { tenants?: { workers?: { routes?: { hostname: string }[] }[] }[] } | undefined
    return (payload?.tenants ?? []).flatMap((tenant) =>
      (tenant.workers ?? []).flatMap((worker) => (worker.routes ?? []).map((r) => r.hostname))
    )
  }

  beforeAll(async () => {
    // One connection is a supported pool size, and the public-access sync must
    // not need a second connection while its transaction holds the only one.
    pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 400 })
    await applySchema(pool)
    store = createPlaneStore(pool)
    signing = resolvePlaneSigningKey(SIGNING_SECRET)
    app = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      resolveHostnameTxt: async (host) => dns.get(host) ?? [],
      bundleStore: bundles,
      adminToken: TOKEN,
      signing,
      secrets: createSecretsCipher('r2-public-domain-secrets-01'),
      defaultWorkerDomain: BASE_DOMAIN,
    })
    // The cell has acked with its inventory: null capabilities fail closed
    // (#911), so the R2-bound public-access worker needs the `r2` bit.
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities) values ($1,$1,$2)
         on conflict (cell_id) do nothing`,
      [cell, { cron: true, assets: true, r2: true }]
    )
    await pool.query(
      `insert into plane_teams (team_id, name) values ($1,'A'),($2,'B')
       on conflict (team_id) do nothing`,
      [teamA, teamB]
    )
  })

  afterAll(async () => {
    await pool.end()
  })

  it('targets the public R2 worker with the bucket name in the security catalog', async () => {
    const bucket = 'protected-' + suffix
    expect((await createBucket(teamA, bucket)).status).toBe(201)
    expect(
      (await call('PUT', base + '/r2/buckets/' + bucket + '/public-access', { enabled: true }))
        .status
    ).toBe(200)
    const path = '/api/v1/teams/' + teamA + '/edge-security'
    const target = (await call('GET', path)).body.data.resources.find((x: any) => x.name === bucket)
    expect(target).toMatchObject({ kind: 'R2' })
    await pool.query(
      `update plane_cells set capabilities=capabilities||'{"edgeSecurity":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    const rule = {
      id: 'files',
      name: 'Public assets',
      resource: target.id,
      host: '',
      port: '',
      action: 'log',
      enabled: true,
      simulate: false,
      rate: 1,
      burst: 1,
      period: 1,
      groups: [],
    }
    expect((await call('PUT', path, { revision: 0, rules: [rule], lists: [] })).status).toBe(200)
    expect((await call('PUT', path, { revision: 1, rules: [], lists: [] })).status).toBe(200)
  })

  it('rejects reserved platform labels before writing a domain or claim', async () => {
    const bucket = `guard-${suffix}`
    expect((await createBucket(teamA, bucket)).status).toBe(201)

    const reserved = await attachDomain(bucket, `console.${BASE_DOMAIN}`)
    expect(reserved.status).toBe(400)
    expect(reserved.body.error.code).toBe('OF_WORKER_LABEL_RESERVED')

    const domains = await pool.query('select 1 from plane_r2_bucket_domains where bucket_name=$1', [
      bucket,
    ])
    expect(domains.rows).toEqual([])
    expect(await claim(`console.${BASE_DOMAIN}`)).toBeUndefined()
  })

  it('creates Cloudflare records for a custom domain without bypassing TXT verification', async () => {
    const name = 'cf-' + suffix
    expect((await createBucket(teamA, name)).status).toBe(201)
    const teamId = teamA
    const target = name + '.' + BASE_DOMAIN
    const hostname = name + '.external.test'
    const path = '/api/v1/teams/' + teamId + '/cloudflare-tokens'
    const saved = globalThis.fetch
    const writes: Record<string, string>[] = []
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/client/v4/zones')
        return Response.json({
          success: true,
          result: [{ id: 'external', name: 'external.test', status: 'active' }],
        })
      if (init?.method === 'POST') writes.push(JSON.parse(String(init.body)))
      return Response.json({ success: true, result: [] })
    }
    try {
      const created = await call('POST', path, { name: 'DNS', token: 'example-key' })
      expect(created.status).toBe(201)
      const attached = await attachDomain(name, hostname)
      expect(attached.body.data).toMatchObject({ cloudflareDns: 'configured', status: 'PENDING' })
      expect(writes).toEqual([
        expect.objectContaining({ type: 'TXT', name: '_openflare.' + hostname }),
        expect.objectContaining({ type: 'CNAME', name: hostname, content: target }),
      ])
    } finally {
      globalThis.fetch = saved
      await pool.query('delete from plane_cloudflare_tokens where team_id=$1', [teamId])
    }
  })

  it('holds caller-supplied hostnames pending until the TXT challenge passes', async () => {
    const bucket = `pending-${suffix}`
    expect((await createBucket(teamA, bucket)).status).toBe(201)
    const hostname = `site-${suffix}.${BASE_DOMAIN}`

    const added = await attachDomain(bucket, hostname)
    expect(added.status).toBe(201)
    expect(added.body.data).toMatchObject({ hostname, status: 'PENDING', kind: 'CUSTOM' })
    const challenge = added.body.data.verification as {
      name: string
      value: string
      expiresAt: string
    }
    expect(challenge.name).toBe(`_openflare.${hostname}`)
    expect(challenge.value).not.toBe('')
    expect(await claim(hostname)).toMatchObject({
      status: 'PENDING',
      kind: 'CUSTOM',
      verification_token: challenge.value,
    })
    // Enable public access to exercise the full serving path. A pending claim
    // still never reaches the signed snapshot, so the edge cannot serve
    // bucket content on the name before ownership is proven.
    const enabled = await call('PUT', `${base}/r2/buckets/${bucket}/public-access`, {
      enabled: true,
    })
    expect(enabled.status).toBe(200)
    expect(await publishedHostnames()).not.toContain(hostname)

    expect((await verifyDomain(bucket, hostname)).status).toBe(409)
    dns.set(challenge.name, [['not-the-token']])
    expect((await verifyDomain(bucket, hostname)).status).toBe(409)
    expect((await claim(hostname))?.status).toBe('PENDING')

    dns.set(challenge.name, [[challenge.value]])
    const verified = await verifyDomain(bucket, hostname)
    expect(verified.status).toBe(200)
    expect(verified.body.data).toMatchObject({ hostname, status: 'VERIFIED' })
    expect(await claim(hostname)).toMatchObject({
      status: 'VERIFIED',
      kind: 'CUSTOM',
      verification_token: null,
    })
    expect(await publishedHostnames()).toContain(hostname)

    // Later reconciles (toggling public access) must keep a proven claim
    // verified instead of sending it back through the challenge.
    for (const enabled of [false, true]) {
      expect(
        (await call('PUT', `${base}/r2/buckets/${bucket}/public-access`, { enabled })).status
      ).toBe(200)
    }
    expect(await claim(hostname)).toMatchObject({ status: 'VERIFIED', kind: 'CUSTOM' })
    expect(await publishedHostnames()).toContain(hostname)

    const removed = await call('DELETE', `${base}/r2/buckets/${bucket}/domains/${hostname}`)
    expect(removed.status).toBe(200)
    expect(await claim(hostname)).toBeUndefined()
    expect(await publishedHostnames()).not.toContain(hostname)
  })

  it('keeps the automatic bucket hostname platform-managed without a challenge', async () => {
    const bucket = `auto-${suffix}`
    expect((await createBucket(teamA, bucket)).status).toBe(201)
    const enabled = await call('PUT', `${base}/r2/buckets/${bucket}/public-access`, {
      enabled: true,
    })
    expect(enabled.status).toBe(200)

    const hostname = `${bucket}.${BASE_DOMAIN}`
    const domains = await pool.query(
      'select hostname from plane_r2_bucket_domains where bucket_name=$1',
      [bucket]
    )
    expect(domains.rows).toEqual([{ hostname }])
    expect(await claim(hostname)).toMatchObject({
      status: 'VERIFIED',
      kind: 'MANAGED',
      verification_token: null,
    })
    expect(await publishedHostnames()).toContain(hostname)
  })

  it('downgrades legacy verified claims and republishes the cell', async () => {
    const bucket = `legacy-${suffix}`
    expect((await createBucket(teamA, bucket)).status).toBe(201)
    expect(
      (await call('PUT', `${base}/r2/buckets/${bucket}/public-access`, { enabled: true })).status
    ).toBe(200)
    const {
      rows: [bucketRow],
    } = await pool.query('select bucket_id, team_id from plane_r2_buckets where bucket_name=$1', [
      bucket,
    ])
    const workerId = r2PublicWorkerId(bucketRow as { bucket_id: string; team_id: string })
    const legacy = `unproven-${suffix}.${BASE_DOMAIN}`
    const reserved = `console.${BASE_DOMAIN}`
    for (const hostname of [legacy, reserved]) {
      await pool.query('insert into plane_r2_bucket_domains(bucket_name,hostname) values($1,$2)', [
        bucket,
        hostname,
      ])
      await pool.query(
        `insert into plane_hostnames(id,hostname,worker_id,status,kind,team_id)
         values($1,$2,$3,'VERIFIED','MANAGED',$4)`,
        [randomUUID(), hostname, workerId, teamA]
      )
    }
    await publishCell(store, { cellId: cell, signing, cause: 'TEST_LEGACY_R2_PUBLISH' })
    const beforeSweep = await store.latestPublication(cell)
    expect(await publishedHostnames()).toEqual(expect.arrayContaining([legacy, reserved]))

    const report = await sweepLegacyR2PublicDomainClaims({
      pool,
      signing,
      defaultWorkerDomain: BASE_DOMAIN,
      cellId: cell,
    })
    expect(report).toEqual({ candidates: 2, cells: 1, downgraded: 2, published: 1, failed: 0 })
    for (const hostname of [legacy, reserved]) {
      expect(await claim(hostname)).toMatchObject({
        status: 'PENDING',
        kind: 'CUSTOM',
        verification_token: expect.any(String),
      })
    }
    expect(await claim(`${bucket}.${BASE_DOMAIN}`)).toMatchObject({
      status: 'VERIFIED',
      kind: 'MANAGED',
    })
    const afterSweep = await store.latestPublication(cell)
    expect(afterSweep?.revision).toBeGreaterThan(Number(beforeSweep?.revision ?? 0))
    expect(await publishedHostnames()).not.toContain(legacy)
    expect(await publishedHostnames()).not.toContain(reserved)

    const unchanged = await sweepLegacyR2PublicDomainClaims({
      pool,
      signing,
      defaultWorkerDomain: BASE_DOMAIN,
      cellId: cell,
    })
    expect(unchanged).toEqual({ candidates: 0, cells: 0, downgraded: 0, published: 0, failed: 0 })
    expect((await store.latestPublication(cell))?.revision).toBe(afterSweep?.revision)

    const legacyToken = (await claim(legacy))?.verification_token
    dns.set(`_openflare.${legacy}`, [[legacyToken!]])
    const verified = await verifyDomain(bucket, legacy)
    expect(verified.status).toBe(200)
    expect(await claim(legacy)).toMatchObject({ status: 'VERIFIED', kind: 'CUSTOM' })
    expect(await publishedHostnames()).toContain(legacy)

    const reservedToken = (await claim(reserved))?.verification_token
    dns.set(`_openflare.${reserved}`, [[reservedToken!]])
    const rejected = await verifyDomain(bucket, reserved)
    expect(rejected.status).toBe(400)
    expect(rejected.body.error.code).toBe('OF_WORKER_LABEL_RESERVED')
    expect(await claim(reserved)).toMatchObject({ status: 'PENDING', kind: 'CUSTOM' })
    expect(await publishedHostnames()).not.toContain(reserved)
  })

  it('skips the legacy-domain sweep only for teams whose public access feature is off', async () => {
    const bucket = `teamgate-${suffix}`
    expect((await createBucket(teamB, bucket)).status).toBe(201)
    expect(
      (await call('PUT', `${base}/r2/buckets/${bucket}/public-access`, { enabled: true })).status
    ).toBe(200)
    const {
      rows: [bucketRow],
    } = await pool.query('select bucket_id, team_id from plane_r2_buckets where bucket_name=$1', [
      bucket,
    ])
    const workerId = r2PublicWorkerId(bucketRow as { bucket_id: string; team_id: string })
    const legacy = `legacy-teamgate-${suffix}.${BASE_DOMAIN}`
    await pool.query(
      `insert into plane_hostnames(id,hostname,worker_id,status,kind,team_id)
       values($1,$2,$3,'VERIFIED','MANAGED',$4)`,
      [randomUUID(), legacy, workerId, teamB]
    )
    const featureFlags = (off: boolean) => ({
      isOn: () => true,
      isOff: () => false,
      isTeamOff: (feature: string, team: string) =>
        off && feature === 'r2PublicAccess' && team === teamB,
    })

    const skipped = await sweepLegacyR2PublicDomainClaims({
      pool,
      signing,
      defaultWorkerDomain: BASE_DOMAIN,
      cellId: cell,
      featureFlags: featureFlags(true),
    })
    expect(skipped).toEqual({ candidates: 0, cells: 0, downgraded: 0, published: 0, failed: 0 })
    expect(await claim(legacy)).toMatchObject({ status: 'VERIFIED', kind: 'MANAGED' })

    const swept = await sweepLegacyR2PublicDomainClaims({
      pool,
      signing,
      defaultWorkerDomain: BASE_DOMAIN,
      cellId: cell,
      featureFlags: featureFlags(false),
    })
    expect(swept).toEqual({ candidates: 1, cells: 1, downgraded: 1, published: 1, failed: 0 })
    expect(await claim(legacy)).toMatchObject({
      status: 'PENDING',
      kind: 'CUSTOM',
      verification_token: expect.any(String),
    })
  })

  it('marks the public worker version superseded while public access is off', async () => {
    const bucket = `state-${suffix}`
    expect((await createBucket(teamA, bucket)).status).toBe(201)
    expect(
      (await call('PUT', `${base}/r2/buckets/${bucket}/public-access`, { enabled: true })).status
    ).toBe(200)
    const {
      rows: [bucketRow],
    } = await pool.query('select bucket_id, team_id from plane_r2_buckets where bucket_name=$1', [
      bucket,
    ])
    const workerId = r2PublicWorkerId(bucketRow as { bucket_id: string; team_id: string })
    const versionStatuses = async () =>
      (
        await pool.query(
          'select status from plane_versions where worker_id=$1 order by created_at, version_id',
          [workerId]
        )
      ).rows.map((row) => row.status)
    expect(await versionStatuses()).toEqual(['ACTIVE'])

    expect(
      (await call('PUT', `${base}/r2/buckets/${bucket}/public-access`, { enabled: false })).status
    ).toBe(200)
    const {
      rows: [worker],
    } = await pool.query('select active_version_id from plane_workers where id=$1', [workerId])
    expect(worker.active_version_id).toBeNull()
    expect(await versionStatuses()).toEqual(['SUPERSEDED'])

    expect(
      (await call('PUT', `${base}/r2/buckets/${bucket}/public-access`, { enabled: true })).status
    ).toBe(200)
    expect(await versionStatuses()).toEqual(['ACTIVE'])
  })

  it('takes the version admission locks before the cell lock during a toggle', async () => {
    const locker = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 400 })
    try {
      for (const kind of ['bundle', 'bucket'] as const) {
        const bucket = `locks-${kind}-${suffix}`
        expect((await createBucket(teamA, bucket)).status).toBe(201)
        const lockKey = kind === 'bundle' ? 'plane-bundles' : `r2:${bucket}`
        const blocker = await locker.connect()
        let pending: ReturnType<typeof call> | undefined
        try {
          await blocker.query('select pg_advisory_lock(hashtextextended($1,0))', [lockKey])
          pending = call('PUT', `${base}/r2/buckets/${bucket}/public-access`, { enabled: true })
          // Wait until the toggle is blocked on the admission lock held by
          // the simulated concurrent deployment.
          let waiting = false
          for (let attempt = 0; attempt < 100 && !waiting; attempt += 1) {
            const { rows: waiters } = await locker.query(
              `select 1 from pg_locks
                where locktype='advisory' and not granted
                  and database=(select oid from pg_database where datname=current_database())
                  and ((classid::bigint << 32) | objid::bigint)=hashtextextended($1,0)
                limit 1`,
              [lockKey]
            )
            waiting = waiters.length > 0
            if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10))
          }
          expect(waiting).toBe(true)
          // Because the toggle waits for the admission lock before taking the
          // cell lock, a concurrent deployment can still lock the cell without
          // waiting behind the toggle in an inverted order.
          const cellClient = await locker.connect()
          try {
            await cellClient.query('begin')
            await cellClient.query("set local lock_timeout='300ms'")
            const locked = await cellClient.query(
              'select 1 from plane_cells where cluster_id=$1 for update',
              [cell]
            )
            expect(locked.rowCount).toBe(1)
            await cellClient.query('rollback')
          } finally {
            cellClient.release()
          }
          await blocker.query('select pg_advisory_unlock(hashtextextended($1,0))', [lockKey])
          const enabled = await pending
          expect(enabled.status).toBe(200)
        } finally {
          await blocker
            .query('select pg_advisory_unlock(hashtextextended($1,0))', [lockKey])
            .catch(() => undefined)
          blocker.release()
          await pending?.catch(() => undefined)
        }
        const { rows } = await pool.query(
          'select public_access from plane_r2_buckets where bucket_name=$1',
          [bucket]
        )
        expect(rows[0]?.public_access).toBe(true)
      }
    } finally {
      await locker.end()
    }
  })

  it('rolls back the public-access toggle when the sync fails, and the retry succeeds', async () => {
    const bucket = `toggle-${suffix}`
    expect((await createBucket(teamA, bucket)).status).toBe(201)
    bundles.failPut = true
    try {
      const failed = await call('PUT', `${base}/r2/buckets/${bucket}/public-access`, {
        enabled: true,
      })
      expect(failed.status).toBeGreaterThanOrEqual(500)
    } finally {
      bundles.failPut = false
    }
    // Recorded state must not claim public access the sync never built:
    // no toggle, no auto domain row, no claim.
    const { rows: bucketRows } = await pool.query(
      'select public_access from plane_r2_buckets where bucket_name=$1',
      [bucket]
    )
    expect(bucketRows[0].public_access).toBe(false)
    const { rows: domainRows } = await pool.query(
      'select 1 from plane_r2_bucket_domains where bucket_name=$1',
      [bucket]
    )
    expect(domainRows).toEqual([])
    expect(await claim(`${bucket}.${BASE_DOMAIN}`)).toBeUndefined()

    const retried = await call('PUT', `${base}/r2/buckets/${bucket}/public-access`, {
      enabled: true,
    })
    expect(retried.status).toBe(200)
    expect(await claim(`${bucket}.${BASE_DOMAIN}`)).toMatchObject({
      status: 'VERIFIED',
      kind: 'MANAGED',
    })
  })

  it('rolls back a domain deletion when the sync fails, and the retry succeeds', async () => {
    const bucket = `untoggle-${suffix}`
    expect((await createBucket(teamA, bucket)).status).toBe(201)
    expect(
      (await call('PUT', `${base}/r2/buckets/${bucket}/public-access`, { enabled: true })).status
    ).toBe(200)
    const hostname = `${bucket}.${BASE_DOMAIN}`
    expect(await claim(hostname)).toMatchObject({ status: 'VERIFIED' })

    // Force the next sync to need the bundle store (no active version)
    // and fail there.
    const {
      rows: [bucketRow],
    } = await pool.query('select bucket_id, team_id from plane_r2_buckets where bucket_name=$1', [
      bucket,
    ])
    const workerId = r2PublicWorkerId(bucketRow as { bucket_id: string; team_id: string })
    await pool.query('update plane_workers set active_version_id=null where id=$1', [workerId])
    bundles.failPut = true
    try {
      const failed = await call('DELETE', `${base}/r2/buckets/${bucket}/domains/${hostname}`)
      expect(failed.status).toBeGreaterThanOrEqual(500)
    } finally {
      bundles.failPut = false
    }
    // The domain row survives the failed deletion, so the retry reaches
    // the sync instead of 404ing on the missing row.
    const { rows: domainRows } = await pool.query(
      'select hostname from plane_r2_bucket_domains where bucket_name=$1',
      [bucket]
    )
    expect(domainRows).toEqual([{ hostname }])

    const retried = await call('DELETE', `${base}/r2/buckets/${bucket}/domains/${hostname}`)
    expect(retried.status).toBe(200)
    expect(await claim(hostname)).toBeUndefined()
    expect(await publishedHostnames()).not.toContain(hostname)
  })

  it("refuses another tenant's live hostname and leaves no domain behind", async () => {
    const victimName = `victim-${suffix}`
    const created = await call('POST', `${base}/workers`, { teamId: teamB, name: victimName })
    expect(created.status).toBe(201)
    const victimHostname = `${victimName}.${BASE_DOMAIN}`
    expect(await claim(victimHostname)).toMatchObject({
      status: 'VERIFIED',
      kind: 'MANAGED',
    })

    const bucket = `taken-${suffix}`
    expect((await createBucket(teamA, bucket)).status).toBe(201)
    const takeover = await attachDomain(bucket, victimHostname)
    expect(takeover.status).toBe(409)
    expect(takeover.body.error.code).toBe('OF_HOSTNAME_TAKEN')

    const domains = await pool.query('select 1 from plane_r2_bucket_domains where bucket_name=$1', [
      bucket,
    ])
    expect(domains.rows).toEqual([])
    const { rows } = await pool.query('select worker_id from plane_hostnames where hostname=$1', [
      victimHostname,
    ])
    expect(rows).toEqual([{ worker_id: `${teamB}:${victimName}` }])
  })

  it('refuses first public-access worker placement on a lost cell', async () => {
    const lostCell = `r2pub-lost-${suffix}`
    const bucket = `lost-${suffix}`.slice(0, 55)
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities) values ($1,$1,$2)
         on conflict (cell_id) do nothing`,
      [lostCell, { cron: true, assets: true, r2: true }]
    )
    const created = await call('POST', `/api/v1/cells/${lostCell}/r2/buckets`, {
      teamId: teamB,
      bucketName: bucket,
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const declared = await call('POST', `/api/v1/cells/${lostCell}/declare-lost`, {
      expectLastPollBefore: await databaseNow(pool),
      reason: 'r2 public worker placement test',
    })
    expect(declared.status, JSON.stringify(declared.body)).toBe(200)

    const denied = await call(
      'PUT',
      `/api/v1/cells/${lostCell}/r2/buckets/${bucket}/public-access`,
      {
        enabled: true,
      }
    )
    expect(denied.status, JSON.stringify(denied.body)).toBe(409)
    expect(denied.body.error.code).toBe('OF_CELL_LOST')
    const bucketRow = await pool.query(
      'select bucket_id from plane_r2_buckets where bucket_name=$1',
      [bucket]
    )
    const worker = await pool.query('select 1 from plane_workers where id=$1', [
      r2PublicWorkerId({ team_id: teamB, bucket_id: String(bucketRow.rows[0]!.bucket_id) }),
    ])
    expect(worker.rows).toEqual([])
  })
})
