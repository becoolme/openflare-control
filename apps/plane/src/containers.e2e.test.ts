/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Workers Containers declarations: accepted on a version, validated with the
 * same normalizer publication uses, carried to the cell snapshot, gated on
 * the cell's container capability bits and listed per cell.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { collectRenderInputs } from './renderInputs.js'
import type { BundleStore } from 'openflare-control'
import { TEMPLATE_CONTAINER_IMAGE } from './workerTemplates.js'
import { testMetricsStore } from './metrics/testing.js'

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
  const cipher = createSecretsCipher('test-secrets-cipher-key-0001')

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
  // What the fixture cells have acked with: null capabilities fail closed
  // (#911), so a container-declaring version needs the reported bits.
  const BASE_CAPS = {
    cron: true,
    assets: true,
    containers: true,
    containerInstanceTypes: true,
    containerMaxInstances: true,
  }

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
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: cipher,
      signing: resolvePlaneSigningKey('containers-signing-secret-0123456789abcdef'),
      activationAckTimeoutMs: 0,
    })
    await provisionCell(cell)
    await provisionCell(otherCell)
    await setCapabilities(cell, BASE_CAPS)
    await setCapabilities(otherCell, BASE_CAPS)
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

  it('refuses container images outside their registry credential scope (#912)', async () => {
    // Null capabilities fail closed (#911): credential-carrying images also
    // need the containerRegistryCredentials bit before scope is checked.
    await setCapabilities(cell, { ...BASE_CAPS, containerRegistryCredentials: true })
    try {
      await createWorker(cell, team, 'scoped')
      const path = versionsPath(cell, team, 'scoped')
      const created = await call('POST', `/api/v1/teams/${team}/registry-credentials`, {
        name: 'hub',
        registry: 'registry.example.com',
        username: 'bot',
        password: 'pat-1',
        repositoryPrefix: 'team/',
      })
      expect(created.status).toBe(201)
      const ref = created.body.data.credentialRef as string

      // Out-of-prefix image naming the credential: refused at admission.
      const escaped = await call(
        'POST',
        path,
        containerVersion(`sc-escape-${suffix}`, [
          {
            className: 'Sandbox',
            schedulingPolicy: 'default',
            imageName: `registry.example.com/other/app@sha256:${'a'.repeat(64)}`,
            imageCredentialRef: ref,
          },
        ])
      )
      expect(escaped.status).toBe(422)
      expect(escaped.body.error.code).toBe('OF_REGISTRY_CREDENTIAL_SCOPE')

      // Unknown refs are refused rather than silently carried unsigned.
      const unknown = await call(
        'POST',
        path,
        containerVersion(`sc-unknown-${suffix}`, [
          {
            className: 'Sandbox',
            schedulingPolicy: 'default',
            imageName: IMAGE,
            imageCredentialRef: 'rc_000000000000000000000000',
          },
        ])
      )
      expect(unknown.status).toBe(422)
      expect(unknown.body.error.code).toBe('OF_REGISTRY_CREDENTIAL_NOT_FOUND')

      // namedImages on the durable_object policy go through the same gate.
      const named = await call(
        'POST',
        path,
        containerVersion(`sc-named-${suffix}`, [
          {
            className: 'Sandbox',
            schedulingPolicy: 'durable_object',
            namedImages: [
              {
                name: 'sidecar',
                image: `registry.example.com/other/sidecar@sha256:${'b'.repeat(64)}`,
                credentialRef: ref,
              },
            ],
          },
        ])
      )
      expect(named.status).toBe(422)
      expect(named.body.error.code).toBe('OF_REGISTRY_CREDENTIAL_SCOPE')

      // In-scope images pass admission with the credential attached.
      const admitted = await call(
        'POST',
        path,
        containerVersion(`sc-ok-${suffix}`, [
          {
            className: 'Sandbox',
            schedulingPolicy: 'default',
            imageName: IMAGE,
            imageCredentialRef: ref,
          },
        ])
      )
      expect(admitted.status).toBe(201)

      // Activation revalidates: narrow the credential scope after admission and
      // the stored version can no longer activate.
      await pool.query(
        `update plane_registry_credentials set repository_prefix='team/sub/' where credential_ref=$1`,
        [ref]
      )
      const activate = await call(
        'POST',
        `/api/v1/cells/${cell}/teams/${team}/workers/scoped/versions/sc-ok-${suffix}/activate`,
        {}
      )
      expect(activate.status).toBe(422)
      expect(activate.body.error.code).toBe('OF_REGISTRY_CREDENTIAL_SCOPE')
    } finally {
      await setCapabilities(cell, BASE_CAPS)
    }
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
    expect(activated.status).toBe(202)

    const list = await call('GET', `/api/v1/cells/${cell}/containers`)
    expect(list.status).toBe(200)
    expect(list.body.data.containers).toEqual([
      {
        kind: 'worker',
        name: 'Sandbox',
        status: 'ACTIVE',
        hostnames: [],
        projectName: null,
        environmentName: null,
        className: 'Sandbox',
        workerId: `${team}:sandbox`,
        workerName: 'sandbox',
        teamId: team,
        versionId: `ctr-${suffix}`,
        schedulingPolicy: 'default',
        image: IMAGE,
        registryCredential: false,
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
    const desired = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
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
    ).finally(() => setCapabilities(cell, BASE_CAPS))
    expect(edited.status, JSON.stringify(edited.body)).toBeLessThan(300)
    const list = await call('GET', `/api/v1/cells/${cell}/containers`)
    expect(list.body.data.containers).toHaveLength(1)
    expect(list.body.data.containers[0].versionId).not.toBe(baseVersionId)
    expect(list.body.data.containers[0].image).toBe(IMAGE)
  })

  it('gates deploy and activation on the cell’s container capabilities', async () => {
    await createWorker(cell, team, 'gated')
    const path = versionsPath(cell, team, 'gated')
    // Credential-carrying images must now resolve against a real team
    // credential (#912): mint one scoped to the IMAGE fixture's repository.
    const cred = await call('POST', `/api/v1/teams/${team}/registry-credentials`, {
      name: 'gate-fixture',
      registry: 'registry.example.com',
      username: 'bot',
      password: 'pat-fixture',
      repositoryPrefix: 'team/',
    })
    expect(cred.status).toBe(201)
    const durableObjectImages = [
      {
        className: 'Sandbox',
        schedulingPolicy: 'durable_object',
        namedImages: [
          { name: 'runner', image: IMAGE, credentialRef: cred.body.data.credentialRef },
        ],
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
      await setCapabilities(cell, BASE_CAPS)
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
  it('serves a container detail with its DO class and version history', async () => {
    const detailPath = `/api/v1/cells/${cell}/containers`
    const one = await call('GET', `${detailPath}/Sandbox`)
    expect(one.status, JSON.stringify(one.body)).toBe(200)
    const { container, durableObjectClass, history } = one.body.data
    expect(container).toMatchObject({
      className: 'Sandbox',
      workerId: `${team}:sandbox`,
      workerName: 'sandbox',
      teamId: team,
      schedulingPolicy: 'default',
      image: IMAGE,
      registryCredential: false,
      instance: { vcpuMicros: 1_000_000, memoryMib: 4096, diskMb: 8000 },
      maxInstances: 5,
      instances: null,
    })
    expect(typeof container.activatedVersionCreatedAt).toBe('string')
    expect(durableObjectClass).toEqual({ className: 'Sandbox', enableSql: true })
    // json-vars derived a second version; newest first, only the head is active.
    expect(history.map((v: any) => v.active)).toEqual([true, false])
    expect(history[0].versionId).toBe(container.versionId)
    expect(history[1].versionId).toBe(`ctr-${suffix}`)
    expect(history.every((v: any) => v.container?.image === IMAGE)).toBe(true)

    expect((await call('GET', `${detailPath}/Nope`)).status).toBe(404)
    expect((await call('GET', `${detailPath}/Sandbox?workerId=${team}:plain`)).status).toBe(404)
    expect((await call('GET', `/api/v1/cells/${otherCell}/containers/Sandbox`)).status).toBe(404)

    // A second worker declaring the same class makes the bare lookup ambiguous.
    try {
      await setCapabilities(cell, {
        cron: true,
        assets: true,
        containers: true,
        containerRegistryCredentials: true,
        containerInstanceTypes: true,
        containerMaxInstances: true,
        jsonBindings: true,
      })
      const activated = await call(
        'POST',
        `${versionsPath(cell, team, 'gated')}/gated-${suffix}/activate`,
        {}
      )
      expect(activated.status, JSON.stringify(activated.body)).toBe(202)
    } finally {
      await setCapabilities(cell, BASE_CAPS)
    }
    const ambiguous = await call('GET', `${detailPath}/Sandbox`)
    expect(ambiguous.status).toBe(409)
    expect(ambiguous.body.error.message).toContain('workerId')
    const gated = await call('GET', `${detailPath}/Sandbox?workerId=${team}:gated`)
    expect(gated.status).toBe(200)
    expect(gated.body.data.container).toMatchObject({
      schedulingPolicy: 'durable_object',
      image: null,
      namedImages: [{ name: 'runner', image: IMAGE, registryCredential: true }],
    })
    expect(JSON.stringify(gated.body)).not.toMatch(/rc_[0-9a-f]{24}/)
    const listed = await call('GET', detailPath)
    expect(JSON.stringify(listed.body)).not.toMatch(/rc_[0-9a-f]{24}/)
  })

  it('projects worker container registry credentials with their owning tenant', async () => {
    const renderCell = `ctr-render-${suffix}`
    await provisionCell(renderCell)
    await setCapabilities(renderCell, { ...BASE_CAPS, containerRegistryCredentials: true })
    await createWorker(renderCell, team, 'rendercred')
    const credential = async (name: string, password: string) => {
      const created = await call('POST', `/api/v1/teams/${team}/registry-credentials`, {
        name,
        registry: 'registry.example.com',
        username: 'bot',
        password,
        repositoryPrefix: 'team/',
      })
      expect(created.status).toBe(201)
      return created.body.data.credentialRef as string
    }
    const directRef = await credential('render-direct', 'pat-direct')
    const namedRef = await credential('render-named', 'pat-named')
    const path = versionsPath(renderCell, team, 'rendercred')
    const version = `rendercred-${suffix}`
    const created = await call(
      'POST',
      path,
      containerVersion(
        version,
        [
          {
            className: 'Sandbox',
            schedulingPolicy: 'default',
            imageName: IMAGE,
            imageCredentialRef: directRef,
          },
          {
            className: 'Legacy',
            schedulingPolicy: 'durable_object',
            namedImages: [{ name: 'runner', image: IMAGE, credentialRef: namedRef }],
          },
        ],
        {
          durableObjectClasses: [
            { className: 'Sandbox', enableSql: true },
            { className: 'Legacy', enableSql: true },
          ],
        }
      )
    )
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const activated = await call('POST', `${path}/${version}/activate`, {})
    expect(activated.status, JSON.stringify(activated.body)).toBe(202)

    const render = await collectRenderInputs(pool, renderCell, cipher)
    expect(render.containerRegistry).toEqual({
      [directRef]: {
        schema: 'of-container-registry-credential/v1',
        tenantId: team,
        registry: 'registry.example.com',
        username: 'bot',
        password: 'pat-direct',
        repositoryPrefix: 'team/',
        credentialRevision: 1,
      },
      [namedRef]: {
        schema: 'of-container-registry-credential/v1',
        tenantId: team,
        registry: 'registry.example.com',
        username: 'bot',
        password: 'pat-named',
        repositoryPrefix: 'team/',
        credentialRevision: 1,
      },
    })
  })

  it('deploys the container template on a cell with the containers capability', async () => {
    const tplCell = `ctr-tpl-${suffix}`
    const root = `/api/v1/cells/${tplCell}`
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [tplCell]
    )
    const create = (name: string) =>
      call('POST', `${root}/workers`, {
        teamId: team,
        name,
        creationKey: randomUUID(),
        template: 'container',
      })
    const deploy = (name: string, attemptId: string) =>
      call('POST', `${root}/teams/${team}/workers/${name}/template-deployment`, { attemptId })

    // A cell without the bit refuses the template at creation, before any
    // Worker row exists, with a reason the console can show.
    await setCapabilities(tplCell, { cron: true, assets: true })
    const refused = await create('box-denied')
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(refused.body.error.message).toContain('containers')
    const leftover = await pool.query('select 1 from plane_workers where id=$1', [
      `${team}:box-denied`,
    ])
    expect(leftover.rowCount).toBe(0)

    // The deploy step still re-checks: the bit can disappear after creation.
    await setCapabilities(tplCell, { cron: true, assets: true, containers: true })
    const lost = await create('box-lost')
    expect(lost.status).toBe(201)
    await setCapabilities(tplCell, { cron: true, assets: true })
    const denied = await deploy('box-lost', lost.body.data.worker.pendingTemplate.attemptId)
    expect(denied.status).toBe(409)
    expect(denied.body.error.message).toContain('containers')

    await setCapabilities(tplCell, { cron: true, assets: true, containers: true })
    const created = await create('box')
    expect(created.status).toBe(201)
    const deployed = await deploy('box', created.body.data.worker.pendingTemplate.attemptId)
    expect(deployed.status).toBeLessThan(300)
    const version = await pool.query('select row from plane_versions where worker_id=$1', [
      `${team}:box`,
    ])
    expect(version.rows[0]?.row?.compatibilityFlags).toEqual(['containers_pid_namespace'])

    const listed = (await call('GET', `${root}/containers?teamId=${team}`)).body.data.containers
    expect(listed).toEqual([
      expect.objectContaining({
        workerName: 'box',
        className: 'Sandbox',
        schedulingPolicy: 'default',
        image: TEMPLATE_CONTAINER_IMAGE,
        registryCredential: false,
      }),
    ])
    const detail = await call('GET', `${root}/containers/Sandbox?workerId=${team}:box`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.durableObjectClass).toEqual({ className: 'Sandbox', enableSql: true })
  })
})
