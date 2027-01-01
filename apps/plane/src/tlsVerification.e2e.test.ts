/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * End-to-end TLS verification lifecycle: management API, state machine
 * persistence and the sweep, driven against real Postgres with a scripted
 * probe substituted at the composition seam. The probe implementation itself
 * is covered against real TLS servers in tlsProbe.test.ts; here the seam
 * being proven is plane-side — verdicts persist, wire shapes are honest and
 * the state machine follows verification age rather than wishful thinking.
 */
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { applySchema } from './applySchema.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { createApp } from './routes.js'
import { testMetricsStore } from './metrics/testing.js'
import { resolvePlaneSigningKey } from './signing.js'
import { probeAndPersistTlsState, runTlsVerificationSweep } from './tlsVerification.js'
import { createTlsProbeLimiter } from './tlsProbeLimiter.js'
import type { TlsProbeResult } from './tlsProbe.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'tls-verification-test-admin-token'
const sha256 = (body: Uint8Array | string) => createHash('sha256').update(body).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(_key: string, body: Uint8Array) {
    const digest = sha256(body)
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

maybe('TLS verification lifecycle', () => {
  const dns = new Map<string, string[][]>()
  const probeResults = new Map<string, TlsProbeResult>()
  const probeThrows = new Set<string>()
  let probeCalls: string[] = []
  let pool: Pool
  let app: ReturnType<typeof createApp>
  // Two on-demand probe slots: enough for the sequential checks these tests
  // run, small enough that a test can hold them and force a refusal.
  const probeLimiter = createTlsProbeLimiter({ maxConcurrent: 2 })
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 18)
  const cell = `tv-${suffix}`
  const team = `tv-t-${suffix}`
  const base = `/api/v1/cells/${cell}`
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  const expiry = new Date(Date.now() + 60 * 86_400_000)

  const okResult = (): TlsProbeResult => ({ ok: true, certExpiresAt: expiry })
  const failResult = (kind: string, error = `${kind} happened`): TlsProbeResult => ({
    ok: false,
    kind: kind as never,
    error,
    certExpiresAt: null,
  })

  async function call(
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function createWorkerWithCustomHost(name: string): Promise<string> {
    expect((await call('POST', `${base}/workers`, { teamId: team, name })).status).toBe(201)
    const host = `${name}.example.net`
    const path = `${base}/teams/${team}/workers/${name}/hostnames`
    const post = await call('POST', path, { hostname: host })
    expect(post.status).toBe(201)
    dns.set(post.body.data.verification.name, [[post.body.data.verification.value]])
    const verify = await call('POST', `${path}/${host}/verify`)
    expect(verify.status).toBe(200)
    return host
  }

  const tlsCheck = (name: string, host: string) =>
    call('POST', `${base}/teams/${team}/workers/${name}/hostnames/${host}/tls-check`)

  const detail = (name: string) => call('GET', `${base}/teams/${team}/workers/${name}`)

  async function insertBulkHostnames(
    prefix: string,
    count: number,
    opts: { checkedInsideInterval: boolean }
  ): Promise<string[]> {
    const workerName = `${prefix}owner`
    expect((await call('POST', `${base}/workers`, { teamId: team, name: workerName })).status).toBe(
      201
    )
    const worker = await pool.query<{ id: string }>(
      'select id from plane_workers where team_id=$1 and name=$2',
      [team, workerName]
    )
    const workerId = worker.rows[0]?.id
    expect(workerId).toEqual(expect.any(String))
    await pool.query(
      `insert into plane_hostnames
         (id, hostname, worker_id, status, kind, verified_at, tls_status, tls_checked_at, team_id)
       select $1 || '-' || g::text,
              $1 || '-' || g::text || '.example.net',
              $2,
              'VERIFIED',
              'CUSTOM',
              now()-interval '1 hour',
              case when $5::boolean then 'ACTIVE' else null end,
              case when $5::boolean then now() else null end,
              $3
         from generate_series(1, $4::int) g`,
      [prefix, workerId, team, count, opts.checkedInsideInterval]
    )
    return Array.from({ length: count }, (_, index) => `${prefix}-${index + 1}.example.net`)
  }

  async function ageVerdict(
    host: string,
    verifiedAgoSeconds: number | null,
    checkedAgoSeconds: number | null
  ) {
    if (verifiedAgoSeconds !== null) {
      await pool.query(
        `update plane_hostnames set verified_at=now()-make_interval(secs=>$2) where hostname=$1`,
        [host, verifiedAgoSeconds]
      )
    }
    if (checkedAgoSeconds !== null) {
      await pool.query(
        `update plane_hostnames set tls_checked_at=now()-make_interval(secs=>$2) where hostname=$1`,
        [host, checkedAgoSeconds]
      )
    }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await applySchema(pool)
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      resolveHostnameTxt: async (host) => dns.get(host) ?? [],
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('test-tls-verify-signing-key-0123456789ab'),
      secrets: createSecretsCipher('tls-verify-test-secrets-key-0001'),
      defaultWorkerDomain: 'example.com',
      tlsVerification: {
        probe: async (hostname) => {
          probeCalls.push(hostname)
          if (probeThrows.has(hostname)) throw new Error('resolver exploded')
          return (
            probeResults.get(hostname) ??
            failResult('dns', 'DNS resolution failed (ENOTFOUND): the hostname does not resolve')
          )
        },
        probeConfig: { timeoutMs: 1000, port: 443 },
        pendingWindowMs: 30 * 60_000,
        intervalMs: 600_000,
        limiter: probeLimiter,
      },
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      'insert into plane_teams (team_id, name) values ($1, $2) on conflict (team_id) do nothing',
      [team, 'TLS verification']
    )
  })

  afterAll(async () => {
    await pool.end()
  })

  it('exposes no TLS fields before the first probe — untested is the absence of claims', async () => {
    probeCalls = []
    const name = `untested${suffix}`
    const host = await createWorkerWithCustomHost(name)
    const detailBody = (await detail(name)).body
    const row = detailBody.data.hostnames.find((h: any) => h.hostname === host)
    expect(row.status).toBe('VERIFIED')
    expect(row.tlsStatus).toBeUndefined()
    expect(row.tlsCheckedAt).toBeUndefined()
    expect(row.certExpiresAt).toBeUndefined()
  })

  it('probes on demand, persists ACTIVE with the observed expiry and serves it on reads', async () => {
    const name = `active${suffix}`
    const host = await createWorkerWithCustomHost(name)
    probeResults.set(host, okResult())
    const res = await tlsCheck(name, host)
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({
      hostname: host,
      cached: false,
      tlsStatus: 'ACTIVE',
      tlsError: null,
      tlsErrorKind: null,
      certExpiresAt: expiry.toISOString(),
    })
    expect(res.body.data.tlsCheckedAt).toEqual(expect.any(String))
    expect(res.body.data.tlsStale).toBe(false)

    const stored = await pool.query(
      'select tls_status, tls_error, tls_error_kind, cert_expires_at from plane_hostnames where hostname=$1',
      [host]
    )
    expect(stored.rows[0]).toMatchObject({
      tls_status: 'ACTIVE',
      tls_error: null,
      tls_error_kind: null,
    })
    expect(new Date(stored.rows[0].cert_expires_at).toISOString()).toBe(expiry.toISOString())

    const row = (await detail(name)).body.data.hostnames.find((h: any) => h.hostname === host)
    expect(row).toMatchObject({
      tlsStatus: 'ACTIVE',
      tlsError: null,
      tlsErrorKind: null,
      certExpiresAt: expiry.toISOString(),
      tlsStale: false,
    })
  })

  it('serves a fresh verdict from the store instead of hammering the edge', async () => {
    const name = `cached${suffix}`
    const host = await createWorkerWithCustomHost(name)
    probeResults.set(host, okResult())
    const before = probeCalls.length
    const first = await tlsCheck(name, host)
    expect(first.body.data.cached).toBe(false)
    expect(probeCalls.length).toBe(before + 1)
    const second = await tlsCheck(name, host)
    expect(second.body.data.cached).toBe(true)
    expect(second.body.data.tlsStatus).toBe('ACTIVE')
    expect(probeCalls.length).toBe(before + 1)
  })

  it('maps issuance-consistent failures inside the grace window to PENDING', async () => {
    const name = `pending${suffix}`
    const host = await createWorkerWithCustomHost(name)
    probeResults.set(
      host,
      failResult(
        'no-cert',
        'no certificate issued for this hostname — the edge serves its fallback certificate'
      )
    )
    const res = await tlsCheck(name, host)
    expect(res.status).toBe(200)
    expect(res.body.data.tlsStatus).toBe('PENDING')
    expect(res.body.data.tlsErrorKind).toBe('no-cert')
    expect(res.body.data.tlsError).toContain('no certificate issued')
  })

  it('flips the same failure to FAILED once verification is older than the window', async () => {
    const name = `flip${suffix}`
    const host = await createWorkerWithCustomHost(name)
    probeResults.set(host, failResult('no-cert'))
    const first = await tlsCheck(name, host)
    expect(first.body.data.tlsStatus).toBe('PENDING')
    // Age both the verification (beyond the 30-minute grace) and the stored
    // verdict (beyond the freshness cache) so the next probe re-evaluates.
    await ageVerdict(host, 31 * 60, 60)
    const second = await tlsCheck(name, host)
    expect(second.body.data.cached).toBe(false)
    expect(second.body.data.tlsStatus).toBe('FAILED')
    expect(second.body.data.tlsErrorKind).toBe('no-cert')
  })

  it('fails concrete certificate problems immediately even inside the window', async () => {
    const name = `expired${suffix}`
    const host = await createWorkerWithCustomHost(name)
    probeResults.set(host, failResult('cert-expired', 'certificate expired 2020-06-30'))
    const res = await tlsCheck(name, host)
    expect(res.body.data.tlsStatus).toBe('FAILED')
    expect(res.body.data.tlsErrorKind).toBe('cert-expired')
  })

  it('never returns to PENDING after a certificate was observed working', async () => {
    const name = `flap${suffix}`
    const host = await createWorkerWithCustomHost(name)
    probeResults.set(host, okResult())
    expect((await tlsCheck(name, host)).body.data.tlsStatus).toBe('ACTIVE')
    probeResults.set(host, failResult('timeout'))
    await ageVerdict(host, null, 60)
    const res = await tlsCheck(name, host)
    expect(res.body.data.tlsStatus).toBe('FAILED')
    expect(res.body.data.tlsErrorKind).toBe('timeout')
  })

  it('leaves stored state unchanged when the probe runner fails inconclusively', async () => {
    const name = `unknown${suffix}`
    const host = await createWorkerWithCustomHost(name)
    probeResults.set(host, okResult())
    expect((await tlsCheck(name, host)).body.data.tlsStatus).toBe('ACTIVE')
    probeThrows.add(host)
    await ageVerdict(host, null, 60)
    const before = await pool.query(
      `select tls_status, tls_error, tls_error_kind, tls_checked_at, cert_expires_at,
              tls_action_required, tls_next_retry_at
         from plane_hostnames where hostname=$1`,
      [host]
    )
    const res = await tlsCheck(name, host)
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('OF_TLS_CHECK_UNKNOWN')
    probeThrows.delete(host)
    const after = await pool.query(
      `select tls_status, tls_error, tls_error_kind, tls_checked_at, cert_expires_at,
              tls_action_required, tls_next_retry_at
         from plane_hostnames where hostname=$1`,
      [host]
    )
    expect(after.rows[0]).toEqual(before.rows[0])
  })

  it('collapses concurrent probes for the same hostname into one handshake', async () => {
    const name = `locked${suffix}`
    const host = await createWorkerWithCustomHost(name)
    const [row] = (
      await pool.query(
        'select id, hostname, verified_at, tls_status from plane_hostnames where hostname=$1',
        [host]
      )
    ).rows
    let running = 0
    let maxRunning = 0
    let calls = 0
    const deps = {
      pool,
      probe: async () => {
        calls += 1
        running += 1
        maxRunning = Math.max(maxRunning, running)
        await new Promise((resolve) => setTimeout(resolve, 30))
        running -= 1
        return okResult()
      },
      probeConfig: { timeoutMs: 1000, port: 443 },
      pendingWindowMs: 30 * 60_000,
      intervalMs: 600_000,
    }
    const outcomes = await Promise.all([
      probeAndPersistTlsState(deps, row),
      probeAndPersistTlsState(deps, row),
      probeAndPersistTlsState(deps, row),
    ])
    // Contenders neither queue nor probe again: they see the lock held (busy)
    // or, if they arrive after the holder finished, its fresh stored verdict.
    expect(calls).toBe(1)
    expect(maxRunning).toBe(1)
    expect(outcomes.filter((o) => o.outcome === 'ok')).toHaveLength(1)
    for (const o of outcomes) expect(['ok', 'busy', 'cached']).toContain(o.outcome)
  })

  it('does not exhaust a small pool when probes outnumber its connections', async () => {
    const small = new Pool({ connectionString: url, max: 3 })
    try {
      const hosts: string[] = []
      for (let i = 0; i < 6; i += 1)
        hosts.push(await createWorkerWithCustomHost(`pool${i}${suffix}`))
      const rows = (
        await pool.query(
          `select id, hostname, verified_at, tls_status from plane_hostnames
            where hostname=any($1::text[]) order by hostname`,
          [hosts]
        )
      ).rows
      let calls = 0
      const deps = {
        pool: small,
        probe: async () => {
          calls += 1
          await new Promise((resolve) => setTimeout(resolve, 20))
          return failResult('cert-expired', 'certificate expired 2020-06-30')
        },
        probeConfig: { timeoutMs: 1000, port: 443 },
        pendingWindowMs: 30 * 60_000,
        intervalMs: 600_000,
      }
      // Distinct hostnames plus repeated ones: 12 concurrent probes over 3
      // connections. Each probe must run its whole critical section (re-read,
      // update, FAILED notification) on the one connection holding its lock.
      const work = Promise.all([...rows, ...rows].map((row) => probeAndPersistTlsState(deps, row)))
      const outcomes = await Promise.race([
        work,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('probes did not complete: pool exhausted')), 10_000)
        ),
      ])
      expect(outcomes).toHaveLength(12)
      expect(calls).toBe(6)
      const stored = await pool.query(
        `select count(*)::int as failed from plane_hostnames
          where hostname=any($1::text[]) and tls_status='FAILED'`,
        [hosts]
      )
      expect(stored.rows[0].failed).toBe(6)
      expect(small.totalCount).toBeLessThanOrEqual(3)
      expect(small.idleCount).toBe(small.totalCount)
    } finally {
      await small.end()
    }
  })

  it('answers 409 without probing while another check holds the hostname lock', async () => {
    const name = `busy${suffix}`
    const host = await createWorkerWithCustomHost(name)
    probeResults.set(host, okResult())
    const holder = await pool.connect()
    try {
      await holder.query('select pg_advisory_lock(hashtextextended($1, 0))', [
        `openflare/tls-probe/${host}`,
      ])
      const before = probeCalls.length
      const res = await tlsCheck(name, host)
      expect(res.status).toBe(409)
      expect(res.body.error.code).toBe('OF_TLS_CHECK_IN_PROGRESS')
      expect(probeCalls.length).toBe(before)
      const stored = await pool.query(
        'select tls_status, tls_checked_at from plane_hostnames where hostname=$1',
        [host]
      )
      expect(stored.rows[0]).toEqual({ tls_status: null, tls_checked_at: null })
    } finally {
      await holder.query('select pg_advisory_unlock(hashtextextended($1, 0))', [
        `openflare/tls-probe/${host}`,
      ])
      holder.release()
    }
    const res = await tlsCheck(name, host)
    expect(res.status).toBe(200)
    expect(res.body.data.tlsStatus).toBe('ACTIVE')
  })

  it('answers 429 before probing when every on-demand probe slot is in use', async () => {
    const name = `capacity${suffix}`
    const host = await createWorkerWithCustomHost(name)
    probeResults.set(host, okResult())
    // Simulate two checks already in flight for other tenants: the limiter is
    // process-wide, so the next on-demand check must be refused, not queued.
    const leases = [await probeLimiter.acquire(), await probeLimiter.acquire()]
    try {
      const before = probeCalls.length
      const res = await tlsCheck(name, host)
      expect(res.status).toBe(429)
      expect(res.body.error.code).toBe('OF_TLS_CHECK_THROTTLED')
      expect(probeCalls.length).toBe(before)
      const stored = await pool.query(
        'select tls_status, tls_checked_at from plane_hostnames where hostname=$1',
        [host]
      )
      expect(stored.rows[0]).toEqual({ tls_status: null, tls_checked_at: null })
      expect(probeLimiter.queued).toBe(0)
    } finally {
      for (const lease of leases) lease?.release()
    }
    const res = await tlsCheck(name, host)
    expect(res.status).toBe(200)
    expect(res.body.data.tlsStatus).toBe('ACTIVE')
  })

  it('treats a local resolver failure as inconclusive and keeps the healthy verdict', async () => {
    const name = `resolver${suffix}`
    const host = await createWorkerWithCustomHost(name)
    probeResults.set(host, okResult())
    expect((await tlsCheck(name, host)).body.data.tlsStatus).toBe('ACTIVE')
    probeResults.set(host, {
      ok: false,
      kind: 'dns',
      error: 'DNS lookup inconclusive (EAI_AGAIN): the resolver did not answer',
      certExpiresAt: null,
      inconclusive: true,
    })
    await ageVerdict(host, null, 60)
    const before = await pool.query(
      `select tls_status, tls_error, tls_checked_at, tls_action_required
         from plane_hostnames where hostname=$1`,
      [host]
    )
    const notificationsBefore = await pool.query(
      `select count(*)::int as n from plane_notification_deliveries
        where event_type='cert.failed' and payload::text like $1`,
      [`%${host}%`]
    )
    const res = await tlsCheck(name, host)
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('OF_TLS_CHECK_UNKNOWN')
    const after = await pool.query(
      `select tls_status, tls_error, tls_checked_at, tls_action_required
         from plane_hostnames where hostname=$1`,
      [host]
    )
    expect(after.rows[0]).toEqual(before.rows[0])
    const notificationsAfter = await pool.query(
      `select count(*)::int as n from plane_notification_deliveries
        where event_type='cert.failed' and payload::text like $1`,
      [`%${host}%`]
    )
    expect(notificationsAfter.rows[0].n).toBe(notificationsBefore.rows[0].n)
  })

  it('marks completed failures actionable and exposes the next automatic retry', async () => {
    const name = `action${suffix}`
    const host = await createWorkerWithCustomHost(name)
    probeResults.set(host, failResult('no-cert', 'no certificate issued'))
    const res = await tlsCheck(name, host)
    expect(res.status).toBe(200)
    expect(res.body.data.tlsStatus).toBe('PENDING')
    expect(res.body.data.tlsNextRetryAt).toEqual(expect.any(String))
    expect(new Date(res.body.data.tlsNextRetryAt).getTime()).toBeGreaterThan(Date.now())
    await ageVerdict(host, 31 * 60, 60)
    const failed = await tlsCheck(name, host)
    expect(failed.body.data.tlsStatus).toBe('FAILED')
    expect(failed.body.data.tlsActionRequired).toBe(true)
    // An immediate retry of an actionable verdict is throttled per host: each
    // handshake can trigger an issuance attempt at the edge.
    const callsBeforeRetry = probeCalls.length
    const throttled = await tlsCheck(name, host)
    expect(throttled.status).toBe(200)
    expect(throttled.body.data.cached).toBe(true)
    expect(throttled.body.data.tlsStatus).toBe('FAILED')
    expect(probeCalls.length).toBe(callsBeforeRetry)
    // Past the minimum interval, retry-now performs a new handshake.
    await ageVerdict(host, null, 31)
    const retry = await tlsCheck(name, host)
    expect(retry.body.data.cached).toBe(false)
    expect(retry.body.data.tlsStatus).toBe('FAILED')
    expect(probeCalls.length).toBe(callsBeforeRetry + 1)
    const row = (await detail(name)).body.data.hostnames.find((h: any) => h.hostname === host)
    expect(row.tlsActionRequired).toBe(true)
    expect(row.tlsNextRetryAt).toEqual(expect.any(String))
  })

  it('rejects checks for unknown, managed and unverified hostnames', async () => {
    const name = `guards${suffix}`
    expect((await call('POST', `${base}/workers`, { teamId: team, name })).status).toBe(201)
    const missing = await tlsCheck(name, `missing-${suffix}.example.net`)
    expect(missing.status).toBe(404)
    const managed = await tlsCheck(name, `${name}.example.com`)
    expect(managed.status).toBe(409)
    expect(managed.body.error.message).toContain('wildcard')
    const custom = `unverified-${suffix}.example.net`
    await call('POST', `${base}/teams/${team}/workers/${name}/hostnames`, { hostname: custom })
    const unverified = await tlsCheck(name, custom)
    expect(unverified.status).toBe(409)
    expect(unverified.body.error.message).toContain('Verify DNS ownership')
  })

  it('sweeps every verified custom hostname, oldest first, regardless of owner type', async () => {
    probeCalls = []
    // Seed more than one production sweep batch of unrelated never-probed rows
    // before the targets. The sweep query gives no ordering guarantee among
    // unchecked rows, so a single bounded pass can legitimately skip the rows
    // under test and leave earlier fixtures unchecked.
    const priorHosts = await insertBulkHostnames(`prior${suffix}`, 120, {
      checkedInsideInterval: false,
    })
    for (const host of priorHosts) probeResults.set(host, okResult())
    const sweptA = `swepta${suffix}`
    const hostA = await createWorkerWithCustomHost(sweptA)
    const sweptB = `sweptb${suffix}`
    const hostB = await createWorkerWithCustomHost(sweptB)
    const project = `tvp-${suffix}`
    const environment = `tve-${suffix}`
    const container = `tvct-${suffix}`
    const hostC = `sweptc-${suffix}.example.net`
    await pool.query('insert into plane_projects (project_id, team_id, name) values ($1,$2,$1)', [
      project,
      team,
    ])
    await pool.query(
      `insert into plane_project_environments (environment_id, project_id, name)
       values ($1,$2,'production')`,
      [environment, project]
    )
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
       values ($1,$2,$3,$4,$5)`,
      [container, team, cell, environment, container]
    )
    await pool.query(
      `insert into plane_hostnames
         (id, hostname, container_id, container_port, status, kind, verified_at, team_id)
       values ($1,$2,$3,'http','VERIFIED','CUSTOM',now()-interval '1 hour',$4)`,
      [`h-${suffix}`, hostC, container, team]
    )
    probeResults.set(hostA, okResult())
    probeResults.set(hostB, failResult('connect', 'connection refused'))
    probeResults.set(hostC, okResult())
    const deps = {
      pool,
      probe: async (hostname: string) => {
        probeCalls.push(hostname)
        return probeResults.get(hostname) ?? failResult('dns')
      },
      probeConfig: { timeoutMs: 1000, port: 443 },
      pendingWindowMs: 30 * 60_000,
    }
    const batchSize = 100
    const pending = await pool.query<{ total: number }>(
      `select count(*)::int as total
         from plane_hostnames
        where kind='CUSTOM' and status='VERIFIED' and route_enabled
          and tls_checked_at is null`
    )
    // Every bounded pass consumes at most one batch of never-probed rows. The
    // extra passes tolerate rows that become due between the count and a sweep.
    const maxSweeps = Math.ceil(pending.rows[0]!.total / batchSize) + 2
    let scanned = 0
    let uncheckedSuffix = Number.MAX_SAFE_INTEGER
    for (let sweep = 0; sweep < maxSweeps; sweep += 1) {
      const report = await runTlsVerificationSweep(deps, { batchSize, concurrency: 2 })
      expect(report.candidates).toBeLessThanOrEqual(batchSize)
      expect(report.scanned).toBeLessThanOrEqual(batchSize)
      scanned += report.scanned
      const statuses = await pool.query(
        `select count(*) filter (where tls_checked_at is null) as unchecked
           from plane_hostnames
          where kind='CUSTOM' and status='VERIFIED' and route_enabled and hostname like $1`,
        [`%${suffix}.example.net`]
      )
      uncheckedSuffix = Number(statuses.rows[0].unchecked)
      if (
        uncheckedSuffix === 0 &&
        probeCalls.includes(hostA) &&
        probeCalls.includes(hostB) &&
        probeCalls.includes(hostC)
      )
        break
    }
    expect(scanned).toBeGreaterThanOrEqual(3)
    expect(probeCalls).toContain(hostA)
    expect(probeCalls).toContain(hostB)
    expect(probeCalls).toContain(hostC)
    const rows = await pool.query(
      'select hostname, tls_status, tls_error_kind from plane_hostnames where hostname=any($1::text[]) order by hostname',
      [[hostA, hostB, hostC]]
    )
    expect(rows.rows).toEqual([
      { hostname: hostA, tls_status: 'ACTIVE', tls_error_kind: null },
      { hostname: hostB, tls_status: 'PENDING', tls_error_kind: 'connect' },
      { hostname: hostC, tls_status: 'ACTIVE', tls_error_kind: null },
    ])
    // PENDING rows created above by earlier tests must not become ACTIVE just
    // because the sweep now passes for unrelated names; and PENDING/other
    // lifecycle rows are sweep targets only when verified.
    expect(uncheckedSuffix).toBe(0)
  })

  it('skips hostnames that are no longer verified-and-routed in the sweep', async () => {
    probeCalls = []
    const name = `gone${suffix}`
    const host = await createWorkerWithCustomHost(name)
    // Deleting the row entirely is the strongest form of "not a target".
    expect(
      (await call('DELETE', `${base}/teams/${team}/workers/${name}/hostnames/${host}`)).status
    ).toBe(200)
    await runTlsVerificationSweep(
      {
        pool,
        probe: async (hostname) => {
          probeCalls.push(hostname)
          return probeResults.get(hostname) ?? okResult()
        },
        probeConfig: { timeoutMs: 1000, port: 443 },
        pendingWindowMs: 30 * 60_000,
      },
      { batchSize: 100 }
    )
    expect(probeCalls).not.toContain(host)
  })

  it('reprobes a backlog larger than the legacy fixed batch size', async () => {
    probeCalls = []
    const prefix = `bulk${suffix}`
    const hosts = await insertBulkHostnames(prefix, 201, { checkedInsideInterval: false })
    for (const host of hosts) probeResults.set(host, okResult())

    const report = await runTlsVerificationSweep(
      {
        pool,
        probe: async (hostname) => {
          probeCalls.push(hostname)
          return probeResults.get(hostname) ?? okResult()
        },
        probeConfig: { timeoutMs: 1000, port: 443 },
        pendingWindowMs: 30 * 60_000,
        intervalMs: 600_000,
      },
      { concurrency: 8, budgetMs: 0 }
    )

    expect(report.candidates).toBeGreaterThanOrEqual(hosts.length)
    expect(report.scanned).toBeGreaterThanOrEqual(hosts.length)
    expect(report.truncated).toBe(false)
    for (const host of hosts) expect(probeCalls).toContain(host)
  })

  it('leaves hostnames checked inside the sweep interval out of the next pass', async () => {
    const prefix = `fresh${suffix}`
    const [host] = await insertBulkHostnames(prefix, 1, { checkedInsideInterval: true })
    probeResults.set(host!, okResult())
    probeCalls = []

    await runTlsVerificationSweep(
      {
        pool,
        probe: async (hostname) => {
          probeCalls.push(hostname)
          return probeResults.get(hostname) ?? okResult()
        },
        probeConfig: { timeoutMs: 1000, port: 443 },
        pendingWindowMs: 30 * 60_000,
        intervalMs: 600_000,
      },
      { batchSize: 10_000, concurrency: 4, budgetMs: 0 }
    )

    expect(probeCalls).not.toContain(host)
  })
})
