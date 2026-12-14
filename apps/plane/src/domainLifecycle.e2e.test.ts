/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Domain lifecycle and takeover review (docs/security/domain-lifecycle.md).
 * Each block pins one guarantee: a released hostname cannot be re-claimed by
 * another tenant before every cell has dropped the old route, ownership never
 * follows a worker across teams or cells, normalization cannot bypass
 * uniqueness, and the edge route index only names hostnames a cell actually
 * serves on a cell that still exists.
 */
import { createHash } from 'node:crypto'
import { domainToASCII } from 'node:url'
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
const TOKEN = 'domain-lifecycle-admin-token'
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

maybe('domain lifecycle and takeover review', () => {
  const dns = new Map<string, string[][]>()
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let edgeToken = ''
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 16)
  const cell = `dl-${suffix}`
  const cellB = `dlb-${suffix}`
  const teamA = `dl-a-${suffix}`
  const teamB = `dl-b-${suffix}`
  const base = `/api/v1/cells/${cell}`
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    'content-type': 'application/json',
  }

  async function call(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = headers
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers: extraHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const createWorker = (team: string, name: string, onCell = cell) =>
    call('POST', `/api/v1/cells/${onCell}/workers`, { teamId: team, name })
  const deleteWorker = (team: string, name: string) =>
    call('DELETE', `${base}/teams/${team}/workers/${name}`)
  const hostnamesPath = (team: string, name: string) =>
    `${base}/teams/${team}/workers/${name}/hostnames`

  async function routeIndex(): Promise<Map<string, any>> {
    const res = await call('GET', '/api/internal/edge/route-index', undefined, {
      authorization: `Bearer ${edgeToken}`,
    })
    expect(res.status).toBe(200)
    return new Map(res.body.data.routes.map((r: any) => [r.hostname, r]))
  }

  async function attachVerified(team: string, name: string, hostname: string) {
    const post = await call('POST', hostnamesPath(team, name), { hostname })
    expect(post.status).toBe(201)
    const challenge = post.body.data.verification
    dns.set(challenge.name, [[challenge.value]])
    const verified = await call('POST', `${hostnamesPath(team, name)}/${hostname}/verify`)
    expect(verified.status).toBe(200)
  }

  /** Age every release of `hostname` past the cooldown window. */
  const expireRelease = (hostname: string) =>
    pool.query(
      "update plane_hostname_releases set released_at=now()-interval '25 hours' where hostname=$1",
      [hostname]
    )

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
      signing: resolvePlaneSigningKey('test-domain-lifecycle-signing-key-0123456789'),
      secrets: createSecretsCipher('domain-lifecycle-secrets-key-01'),
      defaultWorkerDomain: 'lifecycle.example.com',
    })
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id) values ($1,$1),($2,$2)
       on conflict (cell_id) do nothing`,
      [cell, cellB]
    )
    await pool.query(
      `insert into plane_teams (team_id, name) values ($1,'A'),($2,'B')
       on conflict (team_id) do nothing`,
      [teamA, teamB]
    )
    const mint = await call('POST', '/api/v1/edge/tokens')
    expect(mint.status).toBe(201)
    edgeToken = mint.body.data.token
  })

  afterAll(async () => {
    await pool.end()
  })

  describe('1. release on delete', () => {
    it('drops a deleted worker from the route index and the signed snapshot in one step', async () => {
      const name = `gone${suffix}`
      const host = `${name}.lifecycle.example.com`
      expect((await createWorker(teamA, name)).status).toBe(201)
      expect((await routeIndex()).get(host)).toMatchObject({ cellId: cell })

      const deleted = await deleteWorker(teamA, name)
      expect(deleted.status).toBe(200)
      expect((await routeIndex()).has(host)).toBe(false)
      const { rows } = await pool.query(
        'select envelope from plane_publications where cell_id=$1 order by revision desc limit 1',
        [cell]
      )
      const routed = JSON.stringify(rows[0].envelope.payload)
      expect(routed).not.toContain(host)
    })

    it('keeps a released managed hostname out of reach of other teams for the cooldown', async () => {
      const name = `held${suffix}`
      const host = `${name}.lifecycle.example.com`
      expect((await createWorker(teamA, name)).status).toBe(201)
      expect((await deleteWorker(teamA, name)).status).toBe(200)

      const stolen = await createWorker(teamB, name)
      expect(stolen.status).toBe(409)
      expect(stolen.body.error.code).toBe('OF_HOSTNAME_COOLDOWN')
      const orphan = await pool.query('select 1 from plane_workers where id=$1', [
        `${teamB}:${name}`,
      ])
      expect(orphan.rows).toEqual([])

      // The cooldown is not a deadlock: once every cell must have dropped the
      // old snapshot, the name is free for anyone.
      await expireRelease(host)
      expect((await createWorker(teamB, name)).status).toBe(201)
      const owner = await pool.query(
        'select worker_id, team_id from plane_hostnames where hostname=$1',
        [host]
      )
      expect(owner.rows).toEqual([{ worker_id: `${teamB}:${name}`, team_id: teamB }])
    })

    it('lets the releasing team reclaim immediately', async () => {
      const name = `back${suffix}`
      expect((await createWorker(teamA, name)).status).toBe(201)
      expect((await deleteWorker(teamA, name)).status).toBe(200)
      expect((await createWorker(teamA, name)).status).toBe(201)
    })

    it('does not let same-team reclaim-and-release cycles extend the cooldown', async () => {
      // A dedicated long-lived team: the same-team exemption does not apply
      // to a team created after the release, so the artificial backdating
      // below must keep created_at ahead of the aged tombstone.
      const team = `dl-c-${suffix}`
      await pool.query(`insert into plane_teams (team_id, name) values ($1,'C')`, [team])
      await pool.query(
        "update plane_teams set created_at=now()-interval '2 days' where team_id=$1",
        [team]
      )
      const name = `cycle${suffix}`
      const host = `${name}.lifecycle.example.com`
      const releasedAt = async () => {
        const { rows } = await pool.query(
          'select released_at from plane_hostname_releases where hostname=$1',
          [host]
        )
        return rows[0]?.released_at as Date | undefined
      }

      expect((await createWorker(team, name)).status).toBe(201)
      expect((await deleteWorker(team, name)).status).toBe(200)
      // Age the first release to one hour before the cooldown expires.
      await pool.query(
        "update plane_hostname_releases set released_at=now()-interval '23 hours' where hostname=$1",
        [host]
      )
      const aged = await releasedAt()
      expect(aged).toBeDefined()

      // The owning team reclaims inside its cooldown exemption and releases
      // again. Without the preserving conflict clause this second release
      // would overwrite released_at with now() and restart the window —
      // repeated forever, the name never becomes claimable by anyone else.
      expect((await createWorker(team, name)).status).toBe(201)
      expect((await deleteWorker(team, name)).status).toBe(200)
      const after = await releasedAt()
      expect(after).toBeDefined()
      expect(Math.abs(after!.getTime() - aged!.getTime())).toBeLessThan(5_000)

      // Because the cycle did not refresh the timestamp, the original
      // cooldown expiry still governs: one more simulated ninety minutes
      // puts the release past the window and another team can claim.
      await pool.query(
        "update plane_hostname_releases set released_at=released_at-interval '90 minutes' where hostname=$1",
        [host]
      )
      expect((await createWorker(teamB, name)).status).toBe(201)
    })

    it('starts a fresh cooldown when a different team re-releases the name', async () => {
      const name = `relay${suffix}`
      const host = `${name}.lifecycle.example.com`
      expect((await createWorker(teamA, name)).status).toBe(201)
      expect((await deleteWorker(teamA, name)).status).toBe(200)
      await expireRelease(host)
      expect((await createWorker(teamB, name)).status).toBe(201)
      expect((await deleteWorker(teamB, name)).status).toBe(200)

      // The releasing team changed hands, so the tombstone must restart:
      // the previous owner's team is not exempt, and the new owner is.
      const stolen = await createWorker(teamA, name)
      expect(stolen.status).toBe(409)
      expect(stolen.body.error.code).toBe('OF_HOSTNAME_COOLDOWN')
      expect((await createWorker(teamB, name)).status).toBe(201)
    })

    it('treats a team recreated after the release as a different team', async () => {
      const name = `reborn${suffix}`
      const team = `dl-r-${suffix}`
      await pool.query(`insert into plane_teams (team_id, name) values ($1,'R')`, [team])
      expect((await createWorker(team, name)).status).toBe(201)
      expect((await deleteWorker(team, name)).status).toBe(200)
      // Simulate delete-and-recreate of the same team id after the release.
      await pool.query(
        "update plane_teams set created_at=now()+interval '1 minute' where team_id=$1",
        [team]
      )
      const recreated = await createWorker(team, name)
      expect(recreated.status).toBe(409)
      expect(recreated.body.error.code).toBe('OF_HOSTNAME_COOLDOWN')
    })

    it('lets another team claim a released custom hostname only through DNS verification', async () => {
      const a = `cra${suffix}`
      const b = `crb${suffix}`
      const host = `shop-${suffix}.customer.example`
      expect((await createWorker(teamA, a)).status).toBe(201)
      expect((await createWorker(teamB, b)).status).toBe(201)
      await attachVerified(teamA, a, host)
      expect((await routeIndex()).get(host)).toMatchObject({ workerId: `${teamA}:${a}` })

      expect((await call('DELETE', `${hostnamesPath(teamA, a)}/${host}`)).status).toBe(200)
      expect((await routeIndex()).has(host)).toBe(false)

      const claim = await call('POST', hostnamesPath(teamB, b), { hostname: host })
      expect(claim.status).toBe(201)
      expect(claim.body.data.status).toBe('PENDING')
      // Pending ownership routes nowhere, and the old team's TXT value is not
      // accepted for the new claim.
      expect((await routeIndex()).has(host)).toBe(false)
      expect((await call('POST', `${hostnamesPath(teamB, b)}/${host}/verify`)).status).toBe(409)
      dns.set(claim.body.data.verification.name, [[claim.body.data.verification.value]])
      // A correct TXT proof inside the release cooldown is still refused:
      // the window exists because cells may still serve the old snapshot.
      const cooling = await call('POST', `${hostnamesPath(teamB, b)}/${host}/verify`)
      expect(cooling.status).toBe(409)
      expect((await routeIndex()).has(host)).toBe(false)
      // Once every cell must have dropped the previous owner, the same
      // challenge verifies and the claim routes.
      await expireRelease(host)
      expect((await call('POST', `${hostnamesPath(teamB, b)}/${host}/verify`)).status).toBe(200)
      expect((await routeIndex()).get(host)).toMatchObject({ workerId: `${teamB}:${b}` })
    })

    it('does not let an abandoned unverified claim start a cooldown', async () => {
      const a = `pa${suffix}`
      const name = `pend${suffix}`
      const host = `${name}.lifecycle.example.com`
      expect((await createWorker(teamA, a)).status).toBe(201)
      // Team A only parks a PENDING custom claim on a managed-looking name.
      expect((await call('POST', hostnamesPath(teamA, a), { hostname: host })).status).toBe(201)
      expect((await call('DELETE', `${hostnamesPath(teamA, a)}/${host}`)).status).toBe(200)
      const released = await pool.query('select 1 from plane_hostname_releases where hostname=$1', [
        host,
      ])
      expect(released.rows).toEqual([])
      expect((await createWorker(teamB, name)).status).toBe(201)
    })
  })

  describe('2. rename and move', () => {
    it('never moves a worker identity, and with it its hostnames, across cells or teams', async () => {
      const name = `fixed${suffix}`
      const host = `${name}.lifecycle.example.com`
      expect((await createWorker(teamA, name)).status).toBe(201)
      const moved = await createWorker(teamA, name, cellB)
      expect(moved.status).toBe(409)
      expect(moved.body.error.code).toBe('OF_WORKER_CONFLICT')
      // Another team using the same name is a different worker id and must
      // not inherit the hostname.
      const other = await createWorker(teamB, name)
      expect(other.status).toBe(409)
      expect(other.body.error.code).toBe('OF_HOSTNAME_TAKEN')
      expect((await routeIndex()).get(host)).toMatchObject({
        cellId: cell,
        workerId: `${teamA}:${name}`,
      })
    })

    it('scopes worker hostname mutations to the owning team path', async () => {
      const name = `scoped${suffix}`
      const host = `${name}.lifecycle.example.com`
      expect((await createWorker(teamA, name)).status).toBe(201)
      // Team B addressing a worker of the same name hits its own (absent) id.
      const remove = await call('DELETE', `${hostnamesPath(teamB, name)}/${host}`)
      expect(remove.status).toBe(404)
      expect((await routeIndex()).get(host)).toMatchObject({ workerId: `${teamA}:${name}` })
    })
  })

  describe('3. cross-team claims and normalization', () => {
    it('rejects every DNS-equivalent spelling of another team’s verified hostname', async () => {
      const a = `na${suffix}`
      const b = `nb${suffix}`
      expect((await createWorker(teamA, a)).status).toBe(201)
      expect((await createWorker(teamB, b)).status).toBe(201)
      const unicode = `bücher-${suffix}.example.org`
      const owned = await call('POST', hostnamesPath(teamA, a), { hostname: unicode })
      expect(owned.status).toBe(201)
      const canonical = owned.body.data.hostname as string
      expect(canonical).toBe(domainToASCII(unicode))
      expect(canonical.startsWith('xn--')).toBe(true)
      const ownerChallenge = owned.body.data.verification
      const spellings = [
        canonical,
        canonical.toUpperCase(),
        `${canonical}.`,
        `BÜCHER-${suffix}.Example.ORG.`,
        `bücher-${suffix}。example。org`,
      ]
      const claimRow = () =>
        pool.query(
          `select worker_id, team_id, status, verification_token
             from plane_hostnames where hostname=$1`,
          [canonical]
        )

      // A pending claim is not a deed: every spelling of the squatted name
      // gets team B its own (stable) TXT challenge for the canonical name,
      // and team A's claim row stays exactly as it was.
      const squatted = (await claimRow()).rows
      expect(squatted).toEqual([
        {
          worker_id: `${teamA}:${a}`,
          team_id: teamA,
          status: 'PENDING',
          verification_token: ownerChallenge.value,
        },
      ])
      let challengerToken: string | undefined
      for (const spelling of spellings) {
        const res = await call('POST', hostnamesPath(teamB, b), { hostname: spelling })
        expect(res.status, spelling).toBe(201)
        expect(res.body.data.status, spelling).toBe('PENDING')
        expect(res.body.data.verification.name, spelling).toBe(`_openflare.${canonical}`)
        expect(res.body.data.verification.value, spelling).not.toBe(ownerChallenge.value)
        challengerToken ??= res.body.data.verification.value
        expect(res.body.data.verification.value, spelling).toBe(challengerToken)
      }
      expect((await claimRow()).rows).toEqual(squatted)
      expect((await routeIndex()).has(canonical)).toBe(false)

      // Once team A proves DNS control, every spelling is refused outright.
      dns.set(ownerChallenge.name, [[ownerChallenge.value]])
      expect((await call('POST', `${hostnamesPath(teamA, a)}/${canonical}/verify`)).status).toBe(
        200
      )
      for (const spelling of spellings) {
        const res = await call('POST', hostnamesPath(teamB, b), { hostname: spelling })
        expect(res.status, spelling).toBe(409)
        expect(res.body.error.code, spelling).toBe('OF_HOSTNAME_TAKEN')
      }
      // Team B's leftover challenge cannot pry a verified name loose, even
      // with its own token published next to team A's.
      dns.set(ownerChallenge.name, [[ownerChallenge.value], [challengerToken!]])
      expect((await call('POST', `${hostnamesPath(teamB, b)}/${canonical}/verify`)).status).toBe(
        409
      )
      expect((await claimRow()).rows).toEqual([
        {
          worker_id: `${teamA}:${a}`,
          team_id: teamA,
          status: 'VERIFIED',
          verification_token: null,
        },
      ])
      expect((await routeIndex()).get(canonical)).toMatchObject({ workerId: `${teamA}:${a}` })
      // Managed names are in the same global namespace as custom names.
      const managed = await call('POST', hostnamesPath(teamB, b), {
        hostname: `${a.toUpperCase()}.Lifecycle.Example.COM.`,
      })
      expect(managed.status).toBe(409)
    })

    it('has no wildcard claims, and a subdomain claim needs its own DNS proof', async () => {
      const a = `wa${suffix}`
      const b = `wb${suffix}`
      expect((await createWorker(teamA, a)).status).toBe(201)
      expect((await createWorker(teamB, b)).status).toBe(201)
      const apex = `apex-${suffix}.example.org`
      await attachVerified(teamA, a, apex)

      const wildcard = await call('POST', hostnamesPath(teamB, b), { hostname: `*.${apex}` })
      expect(wildcard.status).toBe(400)
      const sub = await call('POST', hostnamesPath(teamB, b), { hostname: `www.${apex}` })
      expect(sub.status).toBe(201)
      expect(sub.body.data.status).toBe('PENDING')
      expect(sub.body.data.verification.name).toBe(`_openflare.www.${apex}`)
      // Team A's proof on the apex does not verify the sibling name.
      expect((await call('POST', `${hostnamesPath(teamB, b)}/www.${apex}/verify`)).status).toBe(409)
      expect((await routeIndex()).has(`www.${apex}`)).toBe(false)
    })
  })

  describe('4. route index and cell removal', () => {
    it('lists only hostnames a cell actually serves', async () => {
      const name = `ri${suffix}`
      const host = `${name}.lifecycle.example.com`
      const pending = `pending-${suffix}.example.org`
      expect((await createWorker(teamA, name)).status).toBe(201)
      expect((await call('POST', hostnamesPath(teamA, name), { hostname: pending })).status).toBe(
        201
      )
      const index = await routeIndex()
      expect(index.has(host)).toBe(true)
      expect(index.has(pending)).toBe(false)

      const off = await call('PUT', `${base}/teams/${teamA}/workers/${name}/default-hostname`, {
        hostname: host,
        enabled: false,
      })
      expect(off.status).toBe(200)
      expect((await routeIndex()).has(host)).toBe(false)
    })

    it('refuses to delete a cell that still hosts standalone containers', async () => {
      const doomed = `dlx-${suffix}`
      const project = `prj-${suffix}`
      const env = `env-${suffix}`
      const container = `ct-${suffix}`
      const host = `ctr-${suffix}.example.org`
      await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [doomed])
      await pool.query('insert into plane_projects (project_id, team_id, name) values ($1,$2,$1)', [
        project,
        teamA,
      ])
      await pool.query(
        `insert into plane_project_environments (environment_id, project_id, name)
         values ($1,$2,'production')`,
        [env, project]
      )
      await pool.query(
        `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
         values ($1,$2,$3,$4,'web')`,
        [container, teamA, doomed, env]
      )
      await pool.query(
        `insert into plane_hostnames (id, hostname, container_id, container_port, status, kind, team_id)
         values ($1,$2,$3,'http','VERIFIED','CUSTOM',$4)`,
        [`h-${suffix}`, host, container, teamA]
      )
      expect((await routeIndex()).get(host)).toMatchObject({ cellId: doomed })

      const refused = await call('DELETE', `/api/v1/cells/${doomed}`)
      expect(refused.status).toBe(409)
      expect(refused.body.error.code).toBe('OF_CELL_NOT_EMPTY')
      expect((await routeIndex()).get(host)).toMatchObject({ cellId: doomed })

      await pool.query('update plane_containers set deleted_at=now() where container_id=$1', [
        container,
      ])
      expect((await routeIndex()).has(host)).toBe(false)
      expect((await call('DELETE', `/api/v1/cells/${doomed}`)).status).toBe(200)
    })

    it('drops a removed cell’s worker routes and endpoints together', async () => {
      const doomed = `dly-${suffix}`
      const name = `cellw${suffix}`
      const host = `${name}.lifecycle.example.com`
      await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [doomed])
      expect(
        (
          await call('PUT', `/api/v1/cells/${doomed}/endpoint`, {
            endpoints: ['10.9.0.1:8080'],
          })
        ).status
      ).toBe(200)
      expect((await createWorker(teamA, name, doomed)).status).toBe(201)
      expect((await routeIndex()).get(host)).toMatchObject({ cellId: doomed })

      expect((await call('DELETE', `/api/v1/cells/${doomed}`)).status).toBe(200)
      const res = await call('GET', '/api/internal/edge/route-index', undefined, {
        authorization: `Bearer ${edgeToken}`,
      })
      expect(res.body.data.routes.some((r: any) => r.hostname === host)).toBe(false)
      expect(res.body.data.cells.some((c: any) => c.cellId === doomed)).toBe(false)
    })
  })
})
