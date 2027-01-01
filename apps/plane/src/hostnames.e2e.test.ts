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
import { claimHostname } from './hostnames.js'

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

  it('names same-team owners in 409s while keeping cross-team and null-team conflicts opaque', async () => {
    const owner = `so${suffix}`
    const claimant = `sc${suffix}`
    const outsider = `sx${suffix}`
    expect((await createWorker(teamA, owner)).status).toBe(201)
    expect((await createWorker(teamA, claimant)).status).toBe(201)
    expect((await createWorker(teamB, outsider)).status).toBe(201)
    const host = `owned-${suffix}.example.net`
    const ownerPath = `${base}/teams/${teamA}/workers/${owner}/hostnames`
    const claimantPath = `${base}/teams/${teamA}/workers/${claimant}/hostnames`
    const outsiderPath = `${base}/teams/${teamB}/workers/${outsider}/hostnames`

    const attached = await call('POST', ownerPath, { hostname: host })
    expect(attached.status).toBe(201)
    dns.set(attached.body.data.verification.name, [[attached.body.data.verification.value]])
    expect((await call('POST', `${ownerPath}/${host}/verify`)).status).toBe(200)

    const sameTeam = await call('POST', claimantPath, { hostname: host })
    expect(sameTeam.status).toBe(409)
    expect(sameTeam.body.error).toEqual({
      code: 'OF_HOSTNAME_TAKEN',
      message: `Hostname already claimed by worker '${teamA}:${owner}'`,
    })

    const crossTeam = await call('POST', outsiderPath, { hostname: host })
    expect(crossTeam.status).toBe(409)
    expect(crossTeam.body.error).toEqual({
      code: 'OF_HOSTNAME_TAKEN',
      message: 'Hostname already claimed',
    })

    const project = `prj${suffix}`
    const environment = `env${suffix}`
    const container = `ctn${suffix}`
    await pool.query('insert into plane_projects (project_id, team_id, name) values ($1,$2,$3)', [
      project,
      teamA,
      'hostname-conflict-test',
    ])
    await pool.query(
      'insert into plane_project_environments (environment_id, project_id, name) values ($1,$2,$3)',
      [environment, project, 'production']
    )
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
       values ($1,$2,$3,$4,$5)`,
      [container, teamA, cell, environment, 'hostname-conflict-test']
    )

    const client = await pool.connect()
    try {
      await client.query('begin')
      await expect(
        claimHostname(client, { containerId: container, hostname: host })
      ).rejects.toMatchObject({
        status: 409,
        errorCode: 'OF_HOSTNAME_TAKEN',
        message: `Hostname already claimed by worker '${teamA}:${owner}'`,
      })
    } finally {
      await client.query('rollback').catch(() => {})
      client.release()
    }

    await pool.query('update plane_hostnames set team_id=null where hostname=$1', [host])
    const nullTeam = await call('POST', claimantPath, { hostname: host })
    expect(nullTeam.status).toBe(409)
    expect(nullTeam.body.error).toEqual({
      code: 'OF_HOSTNAME_TAKEN',
      message: 'Hostname already claimed',
    })

    const containerHost = `container-owned-${suffix}.example.net`
    await pool.query(
      `insert into plane_hostnames
         (id, hostname, container_id, container_port, status, kind, team_id)
       values ($1,$2,$3,$4,'VERIFIED','CUSTOM',$5)`,
      [`hn-${container}`, containerHost, container, 'web', teamA]
    )
    const containerConflict = await call('POST', claimantPath, { hostname: containerHost })
    expect(containerConflict.status).toBe(409)
    expect(containerConflict.body.error).toEqual({
      code: 'OF_HOSTNAME_TAKEN',
      message: `Hostname already claimed by container '${container}'`,
    })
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

    // Both races resolve without error: one worker holds the pending claim
    // row, the other receives its own preemption challenge for the same
    // name. Losing the race is no longer a refusal — an unverified claim
    // must not squat the name against a proof-holding challenger.
    expect(results.map((r) => r.status).sort()).toEqual([201, 201])
    for (const result of results) {
      expect(result.body.data.hostname).toBe(canonical)
      expect(result.body.data.status).toBe('PENDING')
    }
    const tokens = results.map((r) => r.body.data.verification.value)
    expect(tokens[0]).not.toBe(tokens[1])
    const rows = await pool.query('select hostname from plane_hostnames where hostname=$1', [
      canonical,
    ])
    expect(rows.rows).toHaveLength(1)
    const challenges = await pool.query(
      'select count(*)::int as n from plane_hostname_challenges where hostname=$1',
      [canonical]
    )
    expect(challenges.rows[0].n).toBe(1)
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
    // The collection GET on the POST path reads the same entries back,
    // including the managed default hostname created with the worker.
    const listed = await call('GET', path)
    expect(listed.status).toBe(200)
    expect(listed.body.data.hostnames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hostname: host,
          status: 'VERIFIED',
          kind: 'CUSTOM',
          verifiedAt: expect.any(String),
        }),
        expect.objectContaining({ hostname: `${name}.example.com`, kind: 'MANAGED' }),
      ])
    )
  })

  it('serves the pending TXT challenge from the collection GET and 404s unknown workers', async () => {
    const name = `list${suffix}`
    await createWorker(teamA, name)
    const host = `${name}-custom.example.net`
    const path = `${base}/teams/${teamA}/workers/${name}/hostnames`
    const post = await call('POST', path, { hostname: host })
    expect(post.status).toBe(201)
    const listed = await call('GET', path)
    expect(listed.status).toBe(200)
    expect(
      listed.body.data.hostnames.find((h: { hostname: string }) => h.hostname === host)
    ).toMatchObject({
      status: 'PENDING',
      kind: 'CUSTOM',
      verificationToken: post.body.data.verification.value,
      verificationExpiresAt: expect.any(String),
    })
    const missing = await call('GET', `${base}/teams/${teamA}/workers/nope${suffix}/hostnames`)
    expect(missing.status).toBe(404)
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
  it('lets a challenger pre-empt an unverified squatting claim with its own TXT proof', async () => {
    const squatter = `sq${suffix}`
    const owner = `ow${suffix}`
    await createWorker(teamA, squatter)
    await createWorker(teamB, owner)
    const host = `preempt-${suffix}.example.net`
    const pathA = `${base}/teams/${teamA}/workers/${squatter}/hostnames`
    const pathB = `${base}/teams/${teamB}/workers/${owner}/hostnames`
    // The squatter parks the name: pending claim, renewal would otherwise
    // keep it forever without ever proving DNS control.
    const squat = await call('POST', pathA, { hostname: host })
    expect(squat.status).toBe(201)
    expect(squat.body.data.status).toBe('PENDING')
    // The challenger is not refused: it receives its own challenge for the
    // squatted name, and re-attaching keeps that challenge stable.
    const claim = await call('POST', pathB, { hostname: host })
    expect(claim.status).toBe(201)
    expect(claim.body.data.status).toBe('PENDING')
    const challengeToken = claim.body.data.verification.value as string
    expect(challengeToken).not.toBe(squat.body.data.verification.value)
    expect((await call('POST', pathB, { hostname: host })).body.data.verification.value).toBe(
      challengeToken
    )
    expect(claim.body.data.preemption).toBe(true)
    const detailB = await call('GET', pathB.slice(0, -'/hostnames'.length))
    const listed = detailB.body.data.hostnames.find(
      (h: { hostname: string }) => h.hostname === host
    )
    expect(listed).toMatchObject({
      status: 'PENDING',
      kind: 'CUSTOM',
      verificationToken: challengeToken,
      verificationExpiresAt: expect.any(String),
      preemption: true,
    })
    expect(listed).not.toHaveProperty('workerId')
    expect(listed).not.toHaveProperty('containerId')
    // The collection GET returns the identical entries the detail embeds,
    // preemption challenge included.
    const collectionB = await call('GET', pathB)
    expect(collectionB.status).toBe(200)
    expect(collectionB.body.data.hostnames).toEqual(detailB.body.data.hostnames)

    const abandoner = `ab${suffix}`
    await createWorker(teamA, abandoner)
    const pathC = `${base}/teams/${teamA}/workers/${abandoner}/hostnames`
    expect((await call('POST', pathC, { hostname: host })).status).toBe(201)
    const detailC = await call('GET', pathC.slice(0, -'/hostnames'.length))
    expect(
      detailC.body.data.hostnames.find((h: { hostname: string }) => h.hostname === host)
    ).toMatchObject({ preemption: true })
    await pool.query(
      "update plane_hostname_challenges set expires_at=now()-interval '1 second' where hostname=$1 and worker_id=$2",
      [host, `${teamA}:${abandoner}`]
    )
    const expiredC = await call('GET', pathC.slice(0, -'/hostnames'.length))
    expect(
      expiredC.body.data.hostnames.some((h: { hostname: string }) => h.hostname === host)
    ).toBe(false)
    expect((await call('DELETE', `${pathC}/${host}`)).status).toBe(200)
    const abandonedRows = await pool.query(
      'select count(*)::int as n from plane_hostname_challenges where hostname=$1 and worker_id=$2',
      [host, `${teamA}:${abandoner}`]
    )
    expect(abandonedRows.rows[0].n).toBe(0)

    // The challenger proves DNS control and wins the name outright.
    dns.set(claim.body.data.verification.name, [[challengeToken]])
    const verify = await call('POST', `${pathB}/${host}/verify`)
    expect(verify.status).toBe(200)
    expect(verify.body.data.status).toBe('VERIFIED')
    const rows = await pool.query(
      'select worker_id, status, verified_at from plane_hostnames where hostname=$1',
      [host]
    )
    expect(rows.rows).toHaveLength(1)
    expect(rows.rows[0].worker_id).toBe(`${teamB}:${owner}`)
    expect(rows.rows[0].status).toBe('VERIFIED')
    expect(rows.rows[0].verified_at).not.toBeNull()
    const verifiedDetail = await call('GET', pathB.slice(0, -'/hostnames'.length))
    expect(
      verifiedDetail.body.data.hostnames.find((h: { hostname: string }) => h.hostname === host)
    ).toMatchObject({ status: 'VERIFIED' })
    expect(
      verifiedDetail.body.data.hostnames.find((h: { hostname: string }) => h.hostname === host)
    ).not.toHaveProperty('preemption')
    // Every challenge for the name is consumed, and the squatter's stale
    // token no longer verifies anything.
    const leftover = await pool.query(
      'select count(*)::int as n from plane_hostname_challenges where hostname=$1',
      [host]
    )
    expect(leftover.rows[0].n).toBe(0)
    expect((await call('POST', `${pathA}/${host}/verify`)).status).toBe(409)
  })

  it('keeps the challenge usable when the squatter abandons the pending claim', async () => {
    const squatter = `sa${suffix}`
    const challenger = `ca${suffix}`
    await createWorker(teamA, squatter)
    await createWorker(teamB, challenger)
    const host = `abandoned-${suffix}.example.net`
    const pathA = `${base}/teams/${teamA}/workers/${squatter}/hostnames`
    const pathB = `${base}/teams/${teamB}/workers/${challenger}/hostnames`
    expect((await call('POST', pathA, { hostname: host })).status).toBe(201)
    const challenge = (await call('POST', pathB, { hostname: host })).body.data
    expect(challenge.preemption).toBe(true)
    expect((await call('DELETE', `${pathA}/${host}`)).status).toBe(200)
    const detail = await call('GET', pathB.slice(0, -'/hostnames'.length))
    const listed = detail.body.data.hostnames.find((h: { hostname: string }) => h.hostname === host)
    expect(listed).toMatchObject({
      status: 'PENDING',
      verificationToken: challenge.verification.value,
    })
    expect(listed).not.toHaveProperty('preemption')
    dns.set(challenge.verification.name, [[challenge.verification.value]])
    expect((await call('POST', `${pathB}/${host}/verify`)).status).toBe(200)
    const rows = await pool.query(
      'select worker_id, status from plane_hostnames where hostname=$1',
      [host]
    )
    expect(rows.rows).toEqual([{ worker_id: `${teamB}:${challenger}`, status: 'VERIFIED' }])
  })

  it('stops marking the challenge as a race when the competing claim expires', async () => {
    const squatter = `se${suffix}`
    const challenger = `ce${suffix}`
    await createWorker(teamA, squatter)
    await createWorker(teamB, challenger)
    const host = `expired-${suffix}.example.net`
    const pathA = `${base}/teams/${teamA}/workers/${squatter}/hostnames`
    const pathB = `${base}/teams/${teamB}/workers/${challenger}/hostnames`
    expect((await call('POST', pathA, { hostname: host })).status).toBe(201)
    const challenge = (await call('POST', pathB, { hostname: host })).body.data
    expect(challenge.preemption).toBe(true)
    await pool.query(
      "update plane_hostnames set verification_expires_at=now()-interval '1 second' where hostname=$1",
      [host]
    )
    const detail = await call('GET', pathB.slice(0, -'/hostnames'.length))
    const listed = detail.body.data.hostnames.find((h: { hostname: string }) => h.hostname === host)
    expect(listed).toMatchObject({
      status: 'PENDING',
      verificationToken: challenge.verification.value,
    })
    expect(listed).not.toHaveProperty('preemption')
    dns.set(challenge.verification.name, [[challenge.verification.value]])
    expect((await call('POST', `${pathB}/${host}/verify`)).status).toBe(200)
    const rows = await pool.query(
      'select worker_id, status from plane_hostnames where hostname=$1',
      [host]
    )
    expect(rows.rows).toEqual([{ worker_id: `${teamB}:${challenger}`, status: 'VERIFIED' }])
  })

  it('still refuses a challenger when the occupancy is verified', async () => {
    const holder = `hv${suffix}`
    const latecomer = `lc${suffix}`
    await createWorker(teamA, holder)
    await createWorker(teamB, latecomer)
    const host = `verified-${suffix}.example.net`
    const pathA = `${base}/teams/${teamA}/workers/${holder}/hostnames`
    const pathB = `${base}/teams/${teamB}/workers/${latecomer}/hostnames`
    const claim = (await call('POST', pathA, { hostname: host })).body.data
    dns.set(claim.verification.name, [[claim.verification.value]])
    expect((await call('POST', `${pathA}/${host}/verify`)).status).toBe(200)
    // Verified occupancy is legitimate: no preemption challenge is issued.
    const blocked = await call('POST', pathB, { hostname: host })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('OF_HOSTNAME_TAKEN')
    const challenges = await pool.query(
      'select count(*)::int as n from plane_hostname_challenges where hostname=$1',
      [host]
    )
    expect(challenges.rows[0].n).toBe(0)
  })

  it('lets the claim holder keep the name by verifying before the challenger', async () => {
    const holder = `hw${suffix}`
    const challenger = `cw${suffix}`
    await createWorker(teamA, holder)
    await createWorker(teamB, challenger)
    const host = `race-${suffix}.example.net`
    const pathA = `${base}/teams/${teamA}/workers/${holder}/hostnames`
    const pathB = `${base}/teams/${teamB}/workers/${challenger}/hostnames`
    // The holder squats, the challenger takes out its own proof, but the
    // holder turns out to control the DNS too and proves first.
    const squat = (await call('POST', pathA, { hostname: host })).body.data
    const challenge = (await call('POST', pathB, { hostname: host })).body.data
    const beforeRace = await call('GET', pathB.slice(0, -'/hostnames'.length))
    expect(
      beforeRace.body.data.hostnames.find((h: { hostname: string }) => h.hostname === host)
    ).toMatchObject({ preemption: true })
    dns.set(`_openflare.${host}`, [[squat.verification.value]])
    expect((await call('POST', `${pathA}/${host}/verify`)).status).toBe(200)
    const afterRace = await call('GET', pathB.slice(0, -'/hostnames'.length))
    expect(
      afterRace.body.data.hostnames.some((h: { hostname: string }) => h.hostname === host)
    ).toBe(false)
    expect((await call('GET', `${pathB}/${host}/domain-connect`)).status).toBe(404)
    // The race is decided: the challenger's proof — even if it appears in
    // DNS now — verifies nothing against verified occupancy.
    dns.set(`_openflare.${host}`, [[challenge.verification.value]])
    expect((await call('POST', `${pathB}/${host}/verify`)).status).toBe(409)
    const rows = await pool.query(
      'select worker_id, status from plane_hostnames where hostname=$1',
      [host]
    )
    expect(rows.rows).toHaveLength(1)
    expect(rows.rows[0].worker_id).toBe(`${teamA}:${holder}`)
    expect(rows.rows[0].status).toBe('VERIFIED')
    const leftover = await pool.query(
      'select count(*)::int as n from plane_hostname_challenges where hostname=$1',
      [host]
    )
    expect(leftover.rows[0].n).toBe(0)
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

    const challenger = `dcb${suffix}`
    expect((await createWorker(teamB, challenger)).status).toBe(201)
    const challengerPath = `${base}/teams/${teamB}/workers/${challenger}/hostnames`
    const competing = await call('POST', challengerPath, { hostname: host })
    expect(competing.status).toBe(201)
    expect(competing.body.data.preemption).toBe(true)
    const competingOffer = await call('GET', `${challengerPath}/${host}/domain-connect`)
    expect(competingOffer.status).toBe(200)
    expect(competingOffer.body.data.supported).toBe(true)
    expect(new URL(competingOffer.body.data.applyUrl).searchParams.get('verificationToken')).toBe(
      competing.body.data.verification.value
    )

    dns.delete('_domainconnect.customer.test')
    expect((await call('GET', `${path}/${host}/domain-connect`)).body.data).toEqual({
      supported: false,
      reason: 'no_domain_connect',
    })
    expect(
      (await call('GET', `${path}/missing-${suffix}.customer.test/domain-connect`)).status
    ).toBe(404)
  })
  it('isolates encrypted team tokens and only adds missing records in the closest active Cloudflare zone', async () => {
    const name = 'cf' + suffix
    await createWorker(teamA, name)
    const path = `${base}/teams/${teamA}/workers/${name}/hostnames`
    const tokens = (team: string) => `/api/v1/teams/${team}/cloudflare-tokens`
    const hostname = name + '.sub.example.net'
    const records: { type: string; name: string; content: string }[] = []
    const saved = globalThis.fetch
    const writes: string[] = []
    let deny = false
    const secret = 'private-value-' + suffix
    const ids: string[] = []
    globalThis.fetch = async (input, init) => {
      const u = new URL(String(input))
      const auth = new Headers(init?.headers).get('authorization')
      const ok = (result: unknown) =>
        Response.json({ success: true, result, result_info: { total_pages: 1 } })
      if (u.origin !== 'https://api.cloudflare.com') throw new Error('unexpected origin')
      if (u.pathname === '/client/v4/zones') {
        if (auth === 'Bearer invalid') return new Response(secret, { status: 403 })
        const sub = auth === 'Bearer ' + secret
        return ok([
          {
            id: sub ? 'child' : 'parent',
            name: sub ? 'sub.example.net' : 'example.net',
            status: 'active',
          },
        ])
      }
      if (init?.method === 'POST') {
        writes.push(u.pathname)
        if (deny) return new Response(secret, { status: 403 })
        const row = JSON.parse(String(init.body))
        records.push(row)
        return ok(row)
      }
      return ok(records.filter((r) => r.name === u.searchParams.get('name')))
    }
    try {
      const bad = await call('POST', tokens(teamA), { name: 'invalid', token: 'invalid' })
      expect(bad.status).toBe(400)
      expect(JSON.stringify(bad)).not.toContain(secret)
      for (const [label, token] of [
        ['parent', 'parent-secret'],
        ['child', secret],
      ]) {
        const res = await call('POST', tokens(teamA), { name: label, token })
        expect(res.status).toBe(201)
        ids.push(res.body.data.id)
      }
      const list = await call('GET', tokens(teamA))
      expect(list.body.data.tokens).toHaveLength(2)
      expect(JSON.stringify(list)).not.toContain(secret)
      expect((await call('GET', tokens(teamB))).body.data.tokens).toEqual([])
      expect((await call('DELETE', tokens(teamB) + '/' + ids[0])).status).toBe(404)
      expect(
        (await pool.query('select sealed from plane_cloudflare_tokens where id=$1', [ids[1]]))
          .rows[0].sealed
      ).not.toContain(secret)
      const bind = await call('POST', path, { hostname })
      expect(bind.body.data).toMatchObject({ cloudflareDns: 'configured', status: 'PENDING' })
      expect(records).toEqual([
        {
          type: 'TXT',
          name: '_openflare.' + hostname,
          content: '"' + bind.body.data.verification.value + '"',
          ttl: 1,
        },
        { type: 'CNAME', name: hostname, content: name + '.example.com', ttl: 1, proxied: false },
      ])
      expect(writes).toEqual(Array(2).fill('/client/v4/zones/child/dns_records'))
      expect((await call('POST', path, { hostname })).body.data.cloudflareDns).toBe('configured')
      expect(
        (await call('POST', path, { hostname: name + '.notexample.net' })).body.data.cloudflareDns
      ).toBe('no_match')
      records.push({ name: 'other.' + hostname, type: 'A', content: '192.0.2.1' })
      expect(
        (await call('POST', path, { hostname: 'other.' + hostname })).body.data.cloudflareDns
      ).toBe('conflict')
      expect(writes).toHaveLength(2)
      deny = true
      expect(
        (await call('POST', path, { hostname: 'blocked.' + hostname })).body.data.cloudflareDns
      ).toBe('unavailable')
      expect(writes).toHaveLength(3)
      for (const id of ids)
        expect((await call('DELETE', tokens(teamA) + '/' + id)).status).toBe(200)
      const events = (
        await pool.query(
          "select * from plane_audit_events where team_id=$1 and action like 'cloudflare.%'",
          [teamA]
        )
      ).rows
      expect(events.map((e) => e.action)).toEqual(
        expect.arrayContaining([
          'cloudflare.token.create',
          'cloudflare.zone.list',
          'cloudflare.dns.create',
          'cloudflare.dns.conflict',
          'cloudflare.token.delete',
        ])
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          resource_id: ids[1],
          outcome: 'failed',
          action: 'cloudflare.dns.create',
        })
      )
      const filtered = await call(
        'GET',
        '/api/v1/audit-events?team=' +
          teamA +
          '&action=cloudflare.dns.*&resource=cloudflare_token:' +
          ids[1]
      )
      expect(filtered.status).toBe(200)
      expect(
        filtered.body.data.events.filter(
          (e: { action: string }) => e.action === 'cloudflare.dns.create'
        )
      ).toHaveLength(3)
      expect(
        filtered.body.data.events.every((e: { action: string }) =>
          e.action.startsWith('cloudflare.dns.')
        )
      ).toBe(true)
      const parentAudit = await call(
        'GET',
        '/api/v1/audit-events?team=' + teamA + '&action=worker.hostname.claim'
      )
      expect(
        parentAudit.body.data.events.some(
          (e: { details: { hostname?: string } }) => e.details.hostname === hostname
        )
      ).toBe(true)
      expect(JSON.stringify(events)).not.toContain(secret)
      expect(JSON.stringify(events)).not.toContain(bind.body.data.verification.value)
    } finally {
      globalThis.fetch = saved
      await pool.query('delete from plane_cloudflare_tokens where team_id=$1', [teamA])
    }
  })
  it('publishes edge security only to capable cells and scopes changes by team and revision', async () => {
    const name = 'sec' + suffix
    await createWorker(teamA, name)
    const path = '/api/v1/teams/' + teamA + '/edge-security'
    expect(
      (
        await call('POST', base + '/teams/' + teamA + '/workers/' + name + '/deploy-source', {
          modules: [
            {
              name: 'main.js',
              type: 'esModule',
              text: 'export default {fetch(){return new Response("ok")}}',
            },
          ],
        })
      ).status
    ).toBe(201)
    const rule = {
      id: 'a',
      name: 'Office',
      resource: teamA + ':' + name,
      host: name + '.example.com',
      port: '',
      action: 'block',
      enabled: true,
      simulate: false,
      rate: 1,
      burst: 1,
      period: 60,
      groups: [[{ field: 'list', op: 'not', name: '', value: 'office' }]],
    }
    const body = {
      revision: 0,
      rules: [rule],
      lists: [{ id: 'office', name: 'Office', entries: ['192.0.2.0/24'] }],
    }
    for (const bad of ['192.0.2.5/24', '2001:db8::1/64', '::ffff:192.0.2.0/120']) {
      const listResult = await call('PUT', path, {
        ...body,
        lists: [{ ...body.lists[0], entries: [bad] }],
      })
      expect(listResult.status).toBe(400)
      expect(listResult.body.error.message).toContain('Invalid IP network')
      const conditionResult = await call('PUT', path, {
        ...body,
        rules: [
          {
            ...rule,
            groups: [[{ field: 'ip', op: 'is', name: '', value: bad }]],
          },
        ],
      })
      expect(conditionResult.status).toBe(400)
      expect(conditionResult.body.error.message).toContain('Invalid IP network')
    }
    expect((await call('PUT', path, { ...body, lists: [] })).status).toBe(400)
    expect(
      (await call('PUT', path, { ...body, rules: [{ ...rule, resource: teamB + ':' + name }] }))
        .status
    ).toBe(400)
    expect((await call('PUT', path, body)).status).toBe(409)
    expect((await call('GET', path)).body.data.revision).toBe(0)
    await pool.query('update plane_cells set capabilities=$1 where cluster_id=$2', [
      { cron: true, assets: true, edgeSecurity: true },
      cell,
    ])
    expect((await call('PUT', path, { ...body, rules: [{ ...rule, priority: 0 }] })).status).toBe(
      409
    )
    expect((await call('GET', path)).body.data.revision).toBe(0)
    const result = await call('PUT', path, body)
    expect(result.body).toEqual({ data: { revision: 1 } })
    expect((await call('PUT', path, body)).status).toBe(409)
    const signed = await pool.query(
      'select envelope from plane_publications where cell_id=$1 order by revision desc limit 1',
      [cell]
    )
    const tenant = signed.rows[0].envelope.payload.tenants.find((t: any) => t.tenantId === teamA)
    expect(tenant.edgeSecurity).toMatchObject({
      lists: { office: ['192.0.2.0/24'] },
      rules: [{ id: 'a', resource: rule.resource }],
    })
    const concurrent = await Promise.all(
      [1, 2].map((n) =>
        call('PUT', path, {
          ...body,
          revision: 1,
          lists: [{ ...body.lists[0], entries: ['192.0.2.' + n] }],
        })
      )
    )
    expect(concurrent.map((r) => r.status).sort()).toEqual([200, 409])
    const final = (await call('GET', path)).body.data
    expect(final.revision).toBe(2)
    const latest = await pool.query(
      'select envelope from plane_publications where cell_id=$1 order by revision desc limit 1',
      [cell]
    )
    expect(
      latest.rows[0].envelope.payload.tenants.find((t: any) => t.tenantId === teamA).edgeSecurity
        .lists.office
    ).toEqual(final.lists[0].entries)
    expect((await call('PUT', path, { revision: 2, rules: [], lists: [] })).status).toBe(200)
  })

  it('persists revision and exact change counts for a large policy replacement', async () => {
    const name = 'secaudit' + suffix
    expect((await createWorker(teamB, name)).status).toBe(201)
    expect(
      (
        await call('POST', base + '/teams/' + teamB + '/workers/' + name + '/deploy-source', {
          modules: [
            {
              name: 'main.js',
              type: 'esModule',
              text: 'export default {fetch(){return new Response("ok")}}',
            },
          ],
        })
      ).status
    ).toBe(201)
    await pool.query(
      `update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb
       where cluster_id=$2`,
      [{ edgeSecurity: true }, cell]
    )
    const edgePath = '/api/v1/teams/' + teamB + '/edge-security'
    const sensitivePath = '/sensitive-path'
    const network = '192.0.2.0/24'
    const longId = (prefix: string, index: number) => {
      const serial = String(index).padStart(3, '0')
      return `${prefix}${serial}${'_'.repeat(64 - prefix.length - serial.length)}`
    }
    const makeRule = (id: string, index: number) => ({
      id,
      name: 'r' + index,
      resource: teamB + ':' + name,
      host: '',
      port: '',
      action: 'log',
      enabled: true,
      simulate: false,
      rate: 1,
      burst: 1,
      period: 60,
      groups:
        index === 0
          ? [
              [
                { field: 'ip', op: 'is', name: '', value: network },
                { field: 'path', op: 'is', name: '', value: sensitivePath },
              ],
            ]
          : [],
    })
    const beforeRules = Array.from({ length: 100 }, (_, i) => makeRule(longId('rule_', i), i))
    const beforeLists = Array.from({ length: 32 }, (_, i) => ({
      id: longId('list_', i),
      name: 'l' + i,
      entries: [network],
    }))
    const initial = await call('PUT', edgePath, {
      revision: 0,
      rules: beforeRules,
      lists: beforeLists,
    })
    expect(initial.status).toBe(200)

    const afterRules = [
      ...beforeRules.slice(0, 8).map((r) => ({ ...r, rate: 2 })),
      ...Array.from({ length: 92 }, (_, i) => makeRule(longId('newe_', i + 8), i + 8)),
    ]
    const afterLists = [
      ...beforeLists.slice(0, 8).map((l) => ({ ...l, entries: ['2001:db8::/32'] })),
      ...Array.from({ length: 24 }, (_, i) => ({
        id: longId('newl_', i + 8),
        name: 'nl' + i,
        entries: [network],
      })),
    ]
    const replaced = await call('PUT', edgePath, {
      revision: 1,
      rules: afterRules,
      lists: afterLists,
    })
    expect(replaced.status).toBe(200)

    const { rows } = await pool.query(
      `select details from plane_audit_events
       where team_id=$1 and action='security.policy.update' and outcome='success'
       order by id desc limit 1`,
      [teamB]
    )
    expect(rows).toHaveLength(1)
    const details = rows[0].details
    expect(details).toMatchObject({
      revision: 2,
      rules: {
        added: { count: 92, omittedCount: 86 },
        removed: { count: 92, omittedCount: 86 },
        updated: { count: 8, omittedCount: 2 },
      },
      lists: {
        added: { count: 24, omittedCount: 18 },
        removed: { count: 24, omittedCount: 18 },
        updated: { count: 8, omittedCount: 2 },
      },
    })
    expect(details.truncated).toBeUndefined()
    expect(details.rules.added.sampleIds).toHaveLength(6)
    expect(details.rules.removed.sampleIds).toHaveLength(6)
    expect(details.rules.updated.sampleIds).toHaveLength(6)
    expect(details.lists.added.sampleIds).toHaveLength(6)
    expect(details.rules.added.sampleIds.every((id: string) => id.length === 64)).toBe(true)
    const serialized = JSON.stringify(details)
    expect(serialized).not.toContain(network)
    expect(serialized).not.toContain('2001:db8')
    expect(serialized).not.toContain(sensitivePath)
  })

  it('records rule order changes in policy update audits', async () => {
    const team = `sec-${suffix}`
    const name = `reorder${suffix}`
    const path = `/api/v1/teams/${team}/edge-security`
    await pool.query(
      "insert into plane_teams (team_id, name) values ($1, 'Security') on conflict (team_id) do nothing",
      [team]
    )
    expect((await createWorker(team, name)).status).toBe(201)
    expect(
      (
        await call('POST', `${base}/teams/${team}/workers/${name}/deploy-source`, {
          modules: [
            {
              name: 'main.js',
              type: 'esModule',
              text: 'export default {fetch(){return new Response("ok")}}',
            },
          ],
        })
      ).status
    ).toBe(201)
    await pool.query(
      `update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||'{"edgeSecurity":true}'::jsonb where cell_id=$1`,
      [cell]
    )

    type IdSummary = { count: number; sampleIds: string[]; omittedCount: number }
    const ids = (sampleIds: string[]): IdSummary => ({
      count: sampleIds.length,
      sampleIds,
      omittedCount: 0,
    })
    const baseRule = {
      name: 'Rule',
      resource: `${team}:${name}`,
      host: `${name}.example.com`,
      port: '',
      action: 'log',
      enabled: true,
      simulate: false,
      rate: 1,
      burst: 1,
      period: 60,
      groups: [],
    }
    const observe = { ...baseRule, id: 'observe', name: 'Observe', action: 'log' }
    const deny = { ...baseRule, id: 'deny', name: 'Deny', action: 'block' }
    const lists = [{ id: 'office', name: 'Office', entries: ['198.51.100.7'] }]
    const put = (revision: number, rules: unknown[], policyLists: unknown[] = []) =>
      call('PUT', path, { revision, rules, lists: policyLists })
    const publication = async () => {
      const latest = await pool.query(
        'select revision from plane_publications where cell_id=$1 order by revision desc limit 1',
        [cell]
      )
      const count = await pool.query(
        'select count(*)::int as n from plane_publications where cell_id=$1',
        [cell]
      )
      return { revision: latest.rows[0]?.revision, count: count.rows[0].n }
    }
    const committed = async (result: { status: number; body: any }, expectedRevision: number) => {
      expect(result.status, JSON.stringify(result.body)).toBe(200)
      expect(result.body).toEqual({ data: { revision: expectedRevision } })
      const stored = (
        await pool.query('select revision from plane_edge_security where team_id=$1', [team])
      ).rows[0]
      expect(stored.revision).toBe(expectedRevision)
      const audit = (
        await pool.query(
          `select outcome, details from plane_audit_events
           where team_id=$1 and action='security.policy.update'
           order by id desc limit 1`,
          [team]
        )
      ).rows[0]
      expect(audit.outcome).toBe('success')
      expect(audit.details.revision).toBe(stored.revision)
      return audit.details as {
        revision: number
        rules: {
          added: IdSummary
          removed: IdSummary
          updated: IdSummary
          orderChanged: boolean
          moved: Array<{ id: string; from: number; to: number }>
          movedTotal: number
        }
        lists: { added: IdSummary; removed: IdSummary; updated: IdSummary }
      }
    }

    const initial = await committed(await put(0, [observe, deny]), 1)
    expect(initial.rules).toEqual({
      added: ids(['observe', 'deny']),
      removed: ids([]),
      updated: ids([]),
      orderChanged: false,
      moved: [],
      movedTotal: 0,
    })

    const reordered = await committed(await put(1, [deny, observe]), 2)
    expect(reordered.rules).toEqual({
      added: ids([]),
      removed: ids([]),
      updated: ids([]),
      orderChanged: true,
      moved: [
        { id: 'deny', from: 1, to: 0 },
        { id: 'observe', from: 0, to: 1 },
      ],
      movedTotal: 2,
    })
    const signed = await pool.query(
      'select envelope from plane_publications where cell_id=$1 order by revision desc limit 1',
      [cell]
    )
    expect(
      signed.rows[0].envelope.payload.tenants
        .find((t: any) => t.tenantId === team)
        .edgeSecurity.rules.map((r: any) => r.id)
    ).toEqual(['deny', 'observe'])
    const afterReorder = await publication()

    const identical = await committed(await put(2, [deny, observe]), 3)
    expect(identical.rules).toEqual({
      added: ids([]),
      removed: ids([]),
      updated: ids([]),
      orderChanged: false,
      moved: [],
      movedTotal: 0,
    })
    expect(await publication()).toEqual(afterReorder)

    const editedObserve = {
      ...observe,
      name: 'Edited observe',
      groups: [
        [
          { field: 'header', op: 'is', name: 'x-test', value: 'condition-sentinel' },
          { field: 'list', op: 'is', name: '', value: 'office' },
        ],
      ],
    }
    const edited = await committed(await put(3, [deny, editedObserve], lists), 4)
    expect(edited.rules).toEqual({
      added: ids([]),
      removed: ids([]),
      updated: ids(['observe']),
      orderChanged: false,
      moved: [],
      movedTotal: 0,
    })
    expect(edited.lists).toEqual({ added: ids(['office']), removed: ids([]), updated: ids([]) })
    expect(JSON.stringify(edited)).not.toContain('condition-sentinel')
    expect(JSON.stringify(edited)).not.toContain('198.51.100.7')

    const inserted = { ...baseRule, id: 'inserted', name: 'Inserted' }
    const insertedAudit = await committed(await put(4, [inserted, deny, editedObserve], lists), 5)
    expect(insertedAudit.rules).toEqual({
      added: ids(['inserted']),
      removed: ids([]),
      updated: ids([]),
      orderChanged: false,
      moved: [],
      movedTotal: 0,
    })

    const removedAudit = await committed(await put(5, [deny, editedObserve], lists), 6)
    expect(removedAudit.rules).toEqual({
      added: ids([]),
      removed: ids(['inserted']),
      updated: ids([]),
      orderChanged: false,
      moved: [],
      movedTotal: 0,
    })
  })
})
