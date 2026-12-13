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
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { applySchema } from './applySchema.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'r2-public-domain-token'
const BASE_DOMAIN = 'r2-public.example.test'

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(_key: string, body: Uint8Array) {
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
  let store: ReturnType<typeof createPlaneStore>
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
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
    pool = new Pool({ connectionString: url })
    await applySchema(pool)
    store = createPlaneStore(pool)
    app = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      resolveHostnameTxt: async (host) => dns.get(host) ?? [],
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('r2-public-domain-signing-key-0123456789'),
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
})
