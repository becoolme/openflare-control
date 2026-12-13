/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
import { createHash, generateKeyPairSync } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { applySchema } from './applySchema.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { createApp } from './routes.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'hostname-test-admin-token'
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

maybe('hostname API correctness', () => {
  const dns = new Map<string, string[][]>()
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 18)
  const cell = `hn-${suffix}`
  const teamA = `hn-a-${suffix}`
  const teamB = `hn-b-${suffix}`
  const base = `/api/v1/cells/${cell}`
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    'content-type': 'application/json',
  }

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

  const createWorker = (team: string, name: string) =>
    call('POST', `${base}/workers`, { teamId: team, name })

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await applySchema(pool)
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      resolveHostnameTxt: async (host) => dns.get(host) ?? [],
      domainConnect: {
        config: {
          providerId: 'service.example',
          serviceId: 'custom-domain',
          syncPubKeyDomain: 'keys.service.example',
          keyName: '_dcpubkeyv1',
          privateKey,
        },
        http: async (request) =>
          request.includes('/settings')
            ? {
                status: 200,
                text: JSON.stringify({
                  providerId: 'dns.provider.test',
                  providerName: 'Provider DNS',
                  urlSyncUX: 'https://connect.provider.test',
                  urlAPI: 'https://api.provider.test',
                }),
              }
            : { status: 200, text: '' },
      },
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('test-hostname-signing-key-0123456789abcdef'),
      secrets: createSecretsCipher('hostname-test-secrets-key-0001'),
      // Intentionally non-canonical: composition must normalize this once.
      defaultWorkerDomain: 'ExAmple.COM.',
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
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

  it('normalizes the managed base domain and rejects reserved labels without creating rows', async () => {
    const name = `av2${suffix}`
    const created = await createWorker(teamA, name)
    expect(created.status).toBe(201)
    const managed = await pool.query(
      'select hostname, status, kind from plane_hostnames where worker_id=$1',
      [`${teamA}:${name}`]
    )
    expect(managed.rows).toEqual([
      { hostname: `${name}.example.com`, status: 'VERIFIED', kind: 'MANAGED' },
    ])

    const reserved = await createWorker(teamA, 'console')
    expect(reserved.status).toBe(400)
    expect(reserved.body.error.code).toBe('OF_WORKER_LABEL_RESERVED')
    const orphan = await pool.query('select 1 from plane_workers where id=$1', [`${teamA}:console`])
    expect(orphan.rows).toEqual([])

    const customReserved = await call('POST', `${base}/teams/${teamA}/workers/${name}/hostnames`, {
      hostname: 'Console.Example.COM.',
    })
    expect(customReserved.status).toBe(400)
    expect(customReserved.body.error.code).toBe('OF_WORKER_LABEL_RESERVED')
  })

  it('allows only one concurrent same-name worker to claim the managed hostname', async () => {
    const name = `same${suffix}`
    const results = await Promise.all([createWorker(teamA, name), createWorker(teamB, name)])
    expect(results.map((r) => r.status).sort()).toEqual([201, 409])
    const conflict = results.find((r) => r.status === 409)
    expect(conflict?.body.error.code).toBe('OF_HOSTNAME_TAKEN')

    const workers = await pool.query('select id from plane_workers where name=$1', [name])
    expect(workers.rows).toHaveLength(1)
    const hostnames = await pool.query(
      'select worker_id, kind from plane_hostnames where hostname=$1',
      [`${name}.example.com`]
    )
    expect(hostnames.rows).toHaveLength(1)
    expect(hostnames.rows[0]?.kind).toBe('MANAGED')
  })

  it('serializes concurrent custom claims after normalization', async () => {
    const winner = `cwa${suffix}`
    const loser = `cwb${suffix}`
    expect((await createWorker(teamA, winner)).status).toBe(201)
    expect((await createWorker(teamB, loser)).status).toBe(201)
    const canonical = `mixed${suffix}.example.net`
    const results = await Promise.all([
      call('POST', `${base}/teams/${teamA}/workers/${winner}/hostnames`, {
        hostname: `Mixed${suffix}.Example.NET.`,
      }),
      call('POST', `${base}/teams/${teamB}/workers/${loser}/hostnames`, {
        hostname: canonical,
      }),
    ])

    expect(results.map((r) => r.status).sort()).toEqual([201, 409])
    const created = results.find((r) => r.status === 201)
    expect(created?.body.data.hostname).toBe(canonical)
    expect(results.find((r) => r.status === 409)?.body.error.code).toBe('OF_HOSTNAME_TAKEN')
    const rows = await pool.query('select hostname from plane_hostnames where hostname=$1', [
      canonical,
    ])
    expect(rows.rows).toHaveLength(1)
  })

  it('requires a current worker-specific TXT record before routing a custom hostname', async () => {
    const name = `dns${suffix}`
    await createWorker(teamA, name)
    const host = `${name}.example.net`
    const path = `${base}/teams/${teamA}/workers/${name}/hostnames`
    const post = await call('POST', path, { hostname: host })
    expect(post.body.data.status).toBe('PENDING')
    const challenge = post.body.data.verification
    expect((await call('POST', path, { hostname: host })).body.data.verification.value).toBe(
      challenge.value
    )
    const verify = `${path}/${host}/verify`
    expect((await call('POST', verify)).status).toBe(409)
    await pool.query(
      "update plane_hostnames set verification_expires_at=now()-interval '1 second' where hostname=$1",
      [host]
    )
    dns.set(challenge.name, [[challenge.value]])
    expect((await call('POST', verify)).status).toBe(409)
    const fresh = (await call('POST', path, { hostname: host })).body.data.verification
    expect(fresh.value).not.toBe(challenge.value)
    expect((await call('POST', verify)).status).toBe(409)
    dns.set(fresh.name, [[fresh.value.slice(0, 12), fresh.value.slice(12)]])
    expect((await call('POST', verify)).body.data.status).toBe('VERIFIED')
    const detail = await call('GET', path.slice(0, -'/hostnames'.length))
    expect(
      detail.body.data.hostnames.find((h: { hostname: string }) => h.hostname === host)
    ).toMatchObject({
      status: 'VERIFIED',
      verifiedAt: expect.any(String),
    })
  })

  it('keeps repeated claims by the same worker idempotent', async () => {
    const name = `idem${suffix}`
    expect((await createWorker(teamA, name)).status).toBe(201)
    const hostname = `Idem${suffix}.Example.NET.`
    const path = `${base}/teams/${teamA}/workers/${name}/hostnames`
    const results = await Promise.all([
      call('POST', path, { hostname }),
      call('POST', path, { hostname: `idem${suffix}.example.net` }),
    ])
    expect(results.map((r) => r.status)).toEqual([201, 201])
    const rows = await pool.query(
      'select hostname from plane_hostnames where worker_id=$1 and hostname=$2',
      [`${teamA}:${name}`, `idem${suffix}.example.net`]
    )
    expect(rows.rows).toHaveLength(1)
  })
  it('toggles the managed route in signed snapshots, retaining ownership and custom routes', async () => {
    const name = 'route' + suffix
    const host = name + '.example.com'
    const custom = name + '.example.net'
    await createWorker(teamA, name)
    const path = base + '/teams/' + teamA + '/workers/' + name
    const set = (enabled: boolean, hostname = host) =>
      call('PUT', path + '/default-hostname', { enabled, hostname })
    expect(
      (
        await call('POST', path + '/deploy-source', {
          modules: [
            {
              name: 'main.js',
              type: 'esModule',
              text: 'export default {fetch(){return new Response("routing")}}',
            },
          ],
        })
      ).status
    ).toBe(201)
    const challenge = (await call('POST', path + '/hostnames', { hostname: custom })).body.data
      .verification
    dns.set(challenge.name, [[challenge.value]])
    expect((await call('POST', path + '/hostnames/' + custom + '/verify')).status).toBe(200)
    const routeNames = async (revision: number) => {
      const { rows } = await pool.query(
        'select envelope from plane_publications where cell_id=$1 and revision=$2',
        [cell, revision]
      )
      const tenant = rows[0].envelope.payload.tenants.find((t: any) =>
        t.workers.some((w: any) => w.workerId === teamA + ':' + name)
      )
      return tenant.workers
        .find((w: any) => w.workerId === teamA + ':' + name)
        .routes.map((r: any) => r.hostname)
        .sort()
    }
    const off = await set(false)
    expect(off.status).toBe(200)
    expect(await routeNames(off.body.data.revision)).toEqual([custom])
    expect((await set(false)).body.data).toEqual(off.body.data)
    expect((await call('GET', path)).body.data.hostnames).toContainEqual(
      expect.objectContaining({
        hostname: host,
        status: 'VERIFIED',
        routeEnabled: false,
        routeRevision: off.body.data.revision,
      })
    )
    expect((await createWorker(teamB, name)).status).toBe(409)
    expect((await set(false, custom)).status).toBe(409)
    expect((await set(true, 'arbitrary.example.net')).status).toBe(404)
    const on = await set(true)
    expect(await routeNames(on.body.data.revision)).toEqual([custom, host].sort())
    expect(
      (
        await call(
          'PUT',
          path.replace('/cells/' + cell, '/cells/wrong-cell') + '/default-hostname',
          { hostname: host, enabled: false }
        )
      ).status
    ).toBe(404)
    // Old installations could remove the managed row. The configured default can be claimed again.
    expect((await call('DELETE', path + '/hostnames/' + host)).status).toBe(200)
    expect((await call('GET', path)).body.data.defaultHostname).toBe(host)
    const reclaimed = await set(true)
    expect(await routeNames(reclaimed.body.data.revision)).toEqual([custom, host].sort())
  })

  it('returns a signed Domain Connect apply URL for an attached pending hostname', async () => {
    const name = `dc${suffix}`
    expect((await createWorker(teamA, name)).status).toBe(201)
    const host = `shop-${suffix}.customer.test`
    const path = `${base}/teams/${teamA}/workers/${name}/hostnames`
    const attached = await call('POST', path, { hostname: host })
    expect(attached.status).toBe(201)
    const token = attached.body.data.verification.value as string
    dns.set('_domainconnect.customer.test', [['connect.provider.test']])

    const offer = await call('GET', `${path}/${host}/domain-connect`)
    expect(offer.status).toBe(200)
    expect(offer.body.data.supported).toBe(true)
    expect(offer.body.data.providerName).toBe('Provider DNS')
    const apply = new URL(offer.body.data.applyUrl)
    expect(apply.origin).toBe('https://connect.provider.test')
    expect(apply.searchParams.get('domain')).toBe('customer.test')
    expect(apply.searchParams.get('host')).toBe(`shop-${suffix}`)
    expect(apply.searchParams.get('verificationToken')).toBe(token)
    expect(apply.searchParams.get('cnameTarget')).toBe(`${name}.example.com`)
    expect(apply.searchParams.get('key')).toBe('_dcpubkeyv1')
    const rawQuery = offer.body.data.applyUrl.slice(offer.body.data.applyUrl.indexOf('?') + 1)
    expect(rawQuery.slice(rawQuery.indexOf('&key='))).toMatch(/^&key=_dcpubkeyv1&sig=[^&]+$/)

    dns.delete('_domainconnect.customer.test')
    expect((await call('GET', `${path}/${host}/domain-connect`)).body.data).toEqual({
      supported: false,
      reason: 'no_domain_connect',
    })
    expect(
      (await call('GET', `${path}/missing-${suffix}.customer.test/domain-connect`)).status
    ).toBe(404)
  })

  it('rejects verification of a pending claim inside the release cooldown window (#892)', async () => {
    const host = `cooldown${suffix}.example.net`
    // Team A claims, verifies and releases the name, opening the cooldown.
    const nameA = `cda${suffix}`
    await createWorker(teamA, nameA)
    const pathA = `${base}/teams/${teamA}/workers/${nameA}/hostnames`
    const challengeA = (await call('POST', pathA, { hostname: host })).body.data.verification
    dns.set(challengeA.name, [[challengeA.value]])
    expect((await call('POST', `${pathA}/${host}/verify`)).status).toBe(200)
    expect((await call('DELETE', `${pathA}/${host}`)).status).toBe(200)
    const release = await pool.query('select 1 from plane_hostname_releases where hostname=$1', [
      host,
    ])
    expect(release.rows).toHaveLength(1)

    // Team B may hold a PENDING claim, but verification must not make the
    // cooled-down name routable.
    const nameB = `cdb${suffix}`
    await createWorker(teamB, nameB)
    const pathB = `${base}/teams/${teamB}/workers/${nameB}/hostnames`
    const challengeB = (await call('POST', pathB, { hostname: host })).body.data.verification
    dns.set(challengeB.name, [[challengeB.value]])
    const blocked = await call('POST', `${pathB}/${host}/verify`)
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('OF_HOSTNAME_COOLDOWN')
    const row = await pool.query('select status from plane_hostnames where hostname=$1', [host])
    expect(row.rows[0].status).toBe('PENDING')

    // Once the release window has elapsed the same verification succeeds.
    await pool.query(
      "update plane_hostname_releases set released_at=now()-interval '25 hours' where hostname=$1",
      [host]
    )
    expect((await call('POST', `${pathB}/${host}/verify`)).body.data.status).toBe('VERIFIED')
  })

  it('lets the releasing team reclaim and verify inside the cooldown window', async () => {
    const host = `sameowner${suffix}.example.net`
    const name = `cds${suffix}`
    await createWorker(teamA, name)
    const path = `${base}/teams/${teamA}/workers/${name}/hostnames`
    const first = (await call('POST', path, { hostname: host })).body.data.verification
    dns.set(first.name, [[first.value]])
    expect((await call('POST', `${path}/${host}/verify`)).status).toBe(200)
    expect((await call('DELETE', `${path}/${host}`)).status).toBe(200)
    const second = (await call('POST', path, { hostname: host })).body.data.verification
    dns.set(second.name, [[second.value]])
    expect((await call('POST', `${path}/${host}/verify`)).body.data.status).toBe('VERIFIED')
  })
})
