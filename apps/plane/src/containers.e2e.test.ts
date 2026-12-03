/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Workers Containers declarations: accepted on a version, validated with the
 * same normalizer publication uses, carried to the cell snapshot, gated on
 * the cell's container capability bits and listed per cell.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'containers-e2e-token'
const IMAGE = `registry.example.com/team/app@sha256:${'a'.repeat(64)}`

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('containers API e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `ctr-${suffix}`
  const otherCell = `ctr-other-${suffix}`
  const team = `ctr-team-${suffix}`
  const otherTeam = `ctr-team2-${suffix}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }
  const bundle = new TextEncoder().encode(
    `export class Sandbox {}\nexport default { fetch: () => new Response('ctr') }`
  )
  const digest = createHash('sha256').update(bundle).digest('hex')

  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const setCapabilities = (cellId: string, caps: Record<string, boolean> | null) =>
    pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [cellId, caps])

  async function provisionCell(cellId: string) {
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cellId]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cellId, createHash('sha256').update(TOKEN).digest('hex')]
    )
    expect(
      (
        await app.request(`/api/v1/cells/${cellId}/bundles/${digest}`, {
          method: 'PUT',
          headers: auth,
          body: bundle,
        })
      ).status
    ).toBeLessThan(300)
  }

  async function createWorker(cellId: string, teamId: string, name: string) {
    expect((await call('POST', `/api/v1/cells/${cellId}/workers`, { teamId, name })).status).toBe(
      201
    )
  }

  const versionsPath = (cellId: string, teamId: string, name: string) =>
    `/api/v1/cells/${cellId}/teams/${teamId}/workers/${name}/versions`

  function containerVersion(versionId: string, containers: unknown[], extra = {}) {
    return {
      versionId,
      bundleSha256: digest,
      bundleBytes: bundle.byteLength,
      durableObjectClasses: [
        { className: 'Sandbox', enableSql: true },
        { className: 'Legacy', enableSql: false },
      ],
      bindings: [],
      containers,
      ...extra,
    }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
      signing: resolvePlaneSigningKey('containers-signing-secret-0123456789abcdef'),
    })
    await provisionCell(cell)
    await provisionCell(otherCell)
    for (const teamId of [team, otherTeam])
      expect((await call('POST', '/api/v1/teams', { teamId, name: teamId })).status).toBe(201)
  })
  afterAll(async () => {
    await pool.end()
  })

  it('lists nothing for a cell without container declarations', async () => {
    const res = await call('GET', `/api/v1/cells/${cell}/containers`)
    expect(res.status).toBe(200)
    expect(res.body.data.containers).toEqual([])
  })

  it('rejects invalid declarations at deploy time with a 400', async () => {
    await createWorker(cell, team, 'bad')
    const path = versionsPath(cell, team, 'bad')
    const cases: [string, unknown, string][] = [
      [
        'tag',
        { className: 'Sandbox', schedulingPolicy: 'default', imageName: 'app:latest' },
        'imageName',
      ],
      [
        'undeclared',
        { className: 'Missing', schedulingPolicy: 'default', imageName: IMAGE },
        'className',
      ],
      [
        'kv-class',
        { className: 'Legacy', schedulingPolicy: 'default', imageName: IMAGE },
        'className',
      ],
      [
        'instance',
        {
          className: 'Sandbox',
          schedulingPolicy: 'default',
          imageName: IMAGE,
          instance: { vcpuMicros: 1, memoryMib: 256, diskMb: 2000 },
        },
        'instance',
      ],
      [
        'do-image',
        { className: 'Sandbox', schedulingPolicy: 'durable_object', imageName: IMAGE },
        'imageName',
      ],
    ]
    for (const [label, container, detail] of cases) {
      const res = await call('POST', path, containerVersion(`bad-${label}-${suffix}`, [container]))
      expect(res.status, label).toBe(400)
      expect(res.body.error.message, label).toContain(detail)
    }
    const dup = await call(
      'POST',
      path,
      containerVersion(`bad-dup-${suffix}`, [
        { className: 'Sandbox', schedulingPolicy: 'default', imageName: IMAGE },
        { className: 'Sandbox', schedulingPolicy: 'default', imageName: IMAGE },
      ])
    )
    expect(dup.status).toBe(400)
    // Unknown fields fail closed at the schema boundary.
    const unknown = await call(
      'POST',
      path,
      containerVersion(`bad-unknown-${suffix}`, [
        { className: 'Sandbox', schedulingPolicy: 'default', imageName: IMAGE, privileged: true },
      ])
    )
    expect(unknown.status).toBe(400)
    expect(
      (
        await pool.query('select count(*)::int n from plane_versions where worker_id=$1', [
          `${team}:bad`,
        ])
      ).rows[0].n
    ).toBe(0)
  })

  it('stores, publishes and lists an active version’s containers', async () => {
    await createWorker(cell, team, 'sandbox')
    await createWorker(otherCell, team, 'elsewhere')
    const containers = [
      {
        className: 'Sandbox',
        schedulingPolicy: 'default',
        imageName: IMAGE,
        instance: { vcpuMicros: 1_000_000, memoryMib: 4096, diskMb: 8000 },
        maxInstances: 5,
      },
    ]
    const created = await call(
      'POST',
      versionsPath(cell, team, 'sandbox'),
      containerVersion(`ctr-${suffix}`, containers)
    )
    expect(created.status).toBe(201)
    // Not active yet: the list only follows active versions.
    expect((await call('GET', `/api/v1/cells/${cell}/containers`)).body.data.containers).toEqual([])

    const activated = await call(
      'POST',
      `${versionsPath(cell, team, 'sandbox')}/ctr-${suffix}/activate`,
      {}
    )
    expect(activated.status).toBe(200)

    const list = await call('GET', `/api/v1/cells/${cell}/containers`)
    expect(list.status).toBe(200)
    expect(list.body.data.containers).toEqual([
      {
        className: 'Sandbox',
        workerId: `${team}:sandbox`,
        workerName: 'sandbox',
        teamId: team,
        versionId: `ctr-${suffix}`,
        schedulingPolicy: 'default',
        image: IMAGE,
        namedImages: [],
        instance: { vcpuMicros: 1_000_000, memoryMib: 4096, diskMb: 8000 },
        maxInstances: 5,
        instances: null,
      },
    ])
    // Scoped by cell and by the optional team filter.
    expect(
      (await call('GET', `/api/v1/cells/${otherCell}/containers`)).body.data.containers
    ).toEqual([])
    expect(
      (await call('GET', `/api/v1/cells/${cell}/containers?teamId=${otherTeam}`)).body.data
        .containers
    ).toEqual([])
    expect(
      (await call('GET', `/api/v1/cells/${cell}/containers?teamId=${team}`)).body.data.containers
    ).toHaveLength(1)

    // The cell snapshot carries the normalized declaration.
    expect(
      (await call('POST', `/api/v1/cells/${cell}/publish`, { cause: 'containers' })).status
    ).toBe(201)
    const desired = await app.request(`/api/internal/clusters/${cell}/vrt/desired`, {
      headers: auth,
    })
    expect(desired.status).toBe(200)
    const served = ((await desired.json()) as any).payload.tenants
      .flatMap((tenant: any) => tenant.workers)
      .find((w: any) => w.workerId === `${team}:sandbox`)
    expect(served.containers).toEqual(containers)
  })

  it('keeps containers when a configuration edit derives a new version', async () => {
    const base = await call('GET', `/api/v1/cells/${cell}/teams/${team}/workers/sandbox`)
    expect(base.status).toBe(200)
    const baseVersionId = base.body.data.worker.activeVersionId
    // JSON variables need their own capability bit; the container bits keep
    // the inherited declaration admissible.
    await setCapabilities(cell, {
      cron: true,
      assets: true,
      jsonBindings: true,
      containers: true,
      containerInstanceTypes: true,
      containerMaxInstances: true,
    })
    const edited = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/sandbox/json-vars`,
      {
        baseVersionId,
        jsonVars: { FLAGS: { beta: true } },
      }
    ).finally(() => setCapabilities(cell, null))
    expect(edited.status, JSON.stringify(edited.body)).toBeLessThan(300)
    const list = await call('GET', `/api/v1/cells/${cell}/containers`)
    expect(list.body.data.containers).toHaveLength(1)
    expect(list.body.data.containers[0].versionId).not.toBe(baseVersionId)
    expect(list.body.data.containers[0].image).toBe(IMAGE)
  })

  it('gates deploy and activation on the cell’s container capabilities', async () => {
    await createWorker(cell, team, 'gated')
    const path = versionsPath(cell, team, 'gated')
    const durableObjectImages = [
      {
        className: 'Sandbox',
        schedulingPolicy: 'durable_object',
        namedImages: [{ name: 'runner', image: IMAGE, credentialRef: 'ghcr-pull' }],
      },
    ]
    try {
      await setCapabilities(cell, { cron: true, assets: true, containers: true })
      const denied = await call(
        'POST',
        path,
        containerVersion(`gated-${suffix}`, durableObjectImages)
      )
      expect(denied.status).toBe(409)
      expect(denied.body.error.message).toContain('containerRegistryCredentials')

      await setCapabilities(cell, {
        cron: true,
        assets: true,
        containers: true,
        containerRegistryCredentials: true,
      })
      const ok = await call('POST', path, containerVersion(`gated-${suffix}`, durableObjectImages))
      expect(ok.status).toBe(201)

      // A cell that loses the bit (downgrade) refuses to activate it.
      await setCapabilities(cell, { cron: true, assets: true })
      const activate = await call('POST', `${path}/gated-${suffix}/activate`, {})
      expect(activate.status).toBe(409)
      expect(activate.body.error.message).toContain('containers')
    } finally {
      await setCapabilities(cell, null)
    }
    const listed = (await call('GET', `/api/v1/cells/${cell}/containers`)).body.data.containers
    expect(listed.map((c: any) => c.workerName)).toEqual(['sandbox'])
  })

  it('leaves container-free versions byte-identical on the wire', async () => {
    await createWorker(cell, team, 'plain')
    const res = await call('POST', versionsPath(cell, team, 'plain'), {
      versionId: `plain-${suffix}`,
      bundleSha256: digest,
      bundleBytes: bundle.byteLength,
      bindings: [],
    })
    expect(res.status).toBe(201)
    const [row] = (
      await pool.query('select row from plane_versions where version_id=$1', [`plain-${suffix}`])
    ).rows
    expect('containers' in row.row).toBe(false)
  })
})
