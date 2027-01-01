/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Worker lifecycle e2e: bundle upload → deploy (create/activate/publish) →
 * status update → delete, plus the fail-closed bundle checks. The desired
 * envelope is read back from the cell channel to prove the update actually
 * changes what the runtime will serve.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'worker-lifecycle-token'
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(key.slice(key.lastIndexOf('/') + 1), body)
    return { key: key ?? bundleKeyFor(digest), sha256: digest }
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
  async has(key: string) {
    return this.objects.has(key.slice(key.lastIndexOf('/') + 1))
  }
}

maybe('worker lifecycle e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `life-${suffix}`
  const team = `team-${suffix}`
  const worker = 'edge'
  const id = `${team}:${worker}`
  const base = `/api/v1/cells/${cell}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }
  const provisionCellToken = async (cellId: string) => {
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cellId]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cellId, createHash('sha256').update(TOKEN).digest('hex')]
    )
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('worker-lifecycle-signing-secret-0123456789abcdef'),
      secrets: createSecretsCipher('worker-lifecycle-secrets-key'),
      activationAckTimeoutMs: 0,
    })
    await provisionCellToken(cell)
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function desiredWorkerIds(): Promise<string[]> {
    const res = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: auth,
    })
    expect(res.status).toBe(200)
    const envelope = await res.json()
    const tenants = envelope.payload?.tenants ?? []
    return tenants.flatMap((t: any) => (t.workers ?? []).map((w: any) => w.workerId))
  }

  it('uploads, deploys, suspends, updates and deletes a worker', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'E2E' })).status).toBe(201)
    expect((await call('POST', `${base}/workers`, { teamId: team, name: worker })).status).toBe(201)
    await pool.query(
      `insert into plane_hostnames (id, hostname, worker_id, status, kind)
       values ($1,$2,$3,'VERIFIED','MANAGED')`,
      [`host-${suffix}`, `edge-${suffix}.workers.example.com`, id]
    )

    // A deploy without an uploaded bundle fails closed.
    expect(
      (
        await call('POST', `${base}/teams/${team}/workers/${worker}/deploy`, {
          versionId: `missing-${suffix}`,
          bundleSha256: 'a'.repeat(64),
          vars: {},
        })
      ).status
    ).toBe(409)

    const bundle = new TextEncoder().encode('export default { fetch: () => new Response("ok") }')
    const digest = sha256(bundle)
    expect(
      (
        await app.request(`${base}/bundles/${digest}`, {
          method: 'PUT',
          headers: auth,
          body: bundle,
        })
      ).status
    ).toBe(201)

    // Wrong claimed size is rejected before any version row exists.
    expect(
      (
        await call('POST', `${base}/teams/${team}/workers/${worker}/deploy`, {
          versionId: `bad-size-${suffix}`,
          bundleSha256: digest,
          bundleBytes: bundle.byteLength + 1,
          vars: {},
        })
      ).status
    ).toBe(409)

    const deployed = await call('POST', `${base}/teams/${team}/workers/${worker}/deploy`, {
      versionId: `v1-${suffix}`,
      bundleSha256: digest,
      bundleBytes: bundle.byteLength,
      compatibilityDate: '2025-01-01',
      vars: { GREETING: 'hi' },
      bindings: [],
      activate: true,
      publish: true,
    })
    expect(deployed.status).toBe(201)
    expect(deployed.body.data).toMatchObject({ created: true, activated: true })
    expect(deployed.body.data.revision).toBeGreaterThan(0)
    const revision = deployed.body.data.revision as number
    const statePath = `${base}/teams/${team}/workers/${worker}/deployment-state?revision=${revision}`
    expect(deployed.body.data.deploymentState).toEqual({ revision, path: statePath })
    expect(await desiredWorkerIds()).toContain(id)

    const beforeAck = await call('GET', statePath)
    expect(beforeAck.status).toBe(200)
    expect(beforeAck.body.data).toMatchObject({
      workerId: id,
      activeVersionId: `v1-${suffix}`,
      publication: { revision, ackStatus: 'PENDING' },
      readiness: {
        publicationRevision: null,
        versionId: null,
        routeCount: 0,
        hostnameReady: false,
      },
    })
    const detailPub = await call('GET', `${base}/publications/${revision}`)
    expect(detailPub.status).toBe(200)
    const ack = await call('POST', `/api/internal/clusters/${cell}/of/desired/ack`, {
      revision,
      payloadDigest: detailPub.body.data.publication.payloadDigest,
      envelopeDigest: detailPub.body.data.publication.envelopeDigest,
      fenceRevision: revision,
      status: 'APPLIED',
    })
    expect(ack.status).toBe(200)
    const afterAck = await call('GET', statePath)
    expect(afterAck.body.data).toMatchObject({
      publication: { revision, ackStatus: 'APPLIED' },
      readiness: {
        publicationRevision: revision,
        versionId: `v1-${suffix}`,
        routeCount: 1,
        hostnameReady: true,
      },
    })
    const current = await call('GET', `${base}/teams/${team}/workers/${worker}/deployment-state`)
    expect(current.body.data).toMatchObject({
      publication: null,
      readiness: {
        publicationRevision: revision,
        versionId: `v1-${suffix}`,
        routeCount: 1,
        hostnameReady: true,
      },
    })
    await pool.query(
      'update plane_publications set ack_tenant_failures=$3::jsonb where cell_id=$1 and revision=$2',
      [cell, revision, JSON.stringify([{ tenant: team, code: 'config-load' }])]
    )
    const failedApply = await call('GET', statePath)
    expect(failedApply.body.data.readiness).toMatchObject({
      publicationRevision: revision,
      versionId: `v1-${suffix}`,
      routeCount: 1,
      hostnameReady: false,
    })
    await pool.query(
      "update plane_publications set ack_tenant_failures='[]'::jsonb where cell_id=$1 and revision=$2",
      [cell, revision]
    )
    await pool.query(
      "update plane_publications set ack_status='ACKED' where cell_id=$1 and revision=$2",
      [cell, revision]
    )
    const legacyAck = await call('GET', statePath)
    expect(legacyAck.body.data.readiness).toMatchObject({
      publicationRevision: null,
      versionId: null,
      routeCount: 0,
      hostnameReady: false,
    })
    await pool.query(
      "update plane_publications set ack_status='APPLIED' where cell_id=$1 and revision=$2",
      [cell, revision]
    )

    // Metadata update is visible, and status is honored by the desired builder
    // (a suspended worker must not be served).
    expect(
      (
        await call('PATCH', `${base}/teams/${team}/workers/${worker}`, {
          entrypoint: 'src/main.ts',
          status: 'SUSPENDED',
        })
      ).status
    ).toBe(200)
    expect(
      (await call('GET', `${base}/teams/${team}/workers/${worker}`)).body.data.worker.entrypoint
    ).toBe('src/main.ts')
    expect((await call('POST', `${base}/publish`, { cause: 'TEST' })).status).toBe(201)
    expect(await desiredWorkerIds()).not.toContain(id)

    expect(
      (await call('PATCH', `${base}/teams/${team}/workers/${worker}`, { status: 'ACTIVE' })).status
    ).toBe(200)
    expect((await call('POST', `${base}/publish`, { cause: 'TEST' })).status).toBe(201)
    expect(await desiredWorkerIds()).toContain(id)

    // A second upload/deploy with different content creates a new version.
    const bundle2 = new TextEncoder().encode('export default { fetch: () => new Response("v2") }')
    const digest2 = sha256(bundle2)
    expect(
      (
        await app.request(`${base}/bundles/${digest2}`, {
          method: 'PUT',
          headers: auth,
          body: bundle2,
        })
      ).status
    ).toBe(201)
    const deployed2 = await call('POST', `${base}/teams/${team}/workers/${worker}/deploy`, {
      versionId: `v2-${suffix}`,
      bundleSha256: digest2,
      bundleBytes: bundle2.byteLength,
      vars: { GREETING: 'hi' },
      activate: true,
      publish: true,
    })
    expect(deployed2.status).toBe(201)
    expect(deployed2.body.data.created).toBe(true)
    expect(
      (await call('GET', `${base}/teams/${team}/workers/${worker}`)).body.data.worker
        .activeVersionId
    ).toBe(`v2-${suffix}`)

    // Delete + publish removes the worker from the cell's desired state.
    expect((await call('DELETE', `${base}/teams/${team}/workers/${worker}`)).status).toBe(200)
    expect((await call('GET', `${base}/teams/${team}/workers/${worker}`)).status).toBe(404)
    expect((await call('POST', `${base}/publish`, { cause: 'TEST' })).status).toBe(201)
    expect(await desiredWorkerIds()).not.toContain(id)
  })

  it('refuses secret and var mutations on platform-managed and preview workers', async () => {
    // Regression: the config routes carried no assertNotSystemWorker, so a
    // workers:write key could overwrite the browser-run runner's token or a
    // preview worker's seeded secrets outside their owning lifecycle. The
    // platform provisions these workers internally, so the fixture inserts
    // the rows directly.
    const guardTeam = 'g-' + suffix
    expect((await call('POST', '/api/v1/teams', { teamId: guardTeam, name: 'G' })).status).toBe(201)
    for (const name of ['sys-browser-run-runner', 'pr-1--edge']) {
      await pool.query(
        `insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)
         on conflict (team_id, cluster_id, name) do nothing`,
        [`${guardTeam}:${name}`, guardTeam, cell, name]
      )
      const path = `${base}/teams/${guardTeam}/workers/${name}`
      for (const [method, suffixPath, body] of [
        ['PUT', '/secrets/BROWSER_RUN_TOKEN', { value: 'attacker-controlled-value' }],
        ['DELETE', '/secrets/BROWSER_RUN_TOKEN', undefined],
        ['PUT', '/vars/MODE', { value: 'x' }],
        ['DELETE', '/vars/MODE', undefined],
      ] as const) {
        const res = await call(method, path + suffixPath, body)
        expect(res.status, `${method} ${name}${suffixPath}`).toBe(403)
      }
    }

    // Reads stay available (the console renders these workers), and ordinary
    // worker mutations are unaffected — covered by the environments test.
    const normal = 'ordinary'
    expect(
      (await call('POST', base + '/workers', { teamId: guardTeam, name: normal })).status
    ).toBe(201)
    expect(
      (await call('PUT', `${base}/teams/${guardTeam}/workers/${normal}/vars/MODE`, { value: 'x' }))
        .status
    ).toBe(200)
  })

  it('groups independent environments and compares public settings without returning secret values', async () => {
    const projectTeam = 'p-' + suffix
    expect((await call('POST', '/api/v1/teams', { teamId: projectTeam, name: 'Web' })).status).toBe(
      201
    )
    const workerPath = (name: string) => `${base}/teams/${projectTeam}/workers/${name}`
    for (const env of ['staging', 'production']) {
      expect(
        (await call('POST', base + '/workers', { teamId: projectTeam, name: env })).status
      ).toBe(201)
      expect(
        (await call('PUT', workerPath(env) + '/environment', { project: 'web', environment: env }))
          .status
      ).toBe(200)
      expect((await call('PUT', workerPath(env) + '/vars/MODE', { value: env })).status).toBe(200)
    }
    expect(
      (await call('PUT', workerPath('staging') + '/secrets/TOKEN', { value: 'private-only' }))
        .status
    ).toBe(200)
    expect(
      (
        await call('PUT', workerPath('staging') + '/environment', {
          project: 'web',
          environment: 'production',
        })
      ).status
    ).toBe(200)
    // An environment now holds many resources; names stay unique per environment.
    expect(
      (
        await call('PUT', workerPath('staging') + '/environment', {
          project: 'web',
          environment: 'staging',
        })
      ).status
    ).toBe(200)
    const view = await call('GET', workerPath('staging') + '/environment')
    expect(view.body.data.members).toMatchObject([
      { environment: 'production', vars: { MODE: 'production' }, secretKeys: [] },
      { environment: 'staging', vars: { MODE: 'staging' }, secretKeys: ['TOKEN'] },
    ])
    expect(JSON.stringify(view.body)).not.toContain('private-only')
    expect(
      (await call('GET', workerPath('staging').replace(cell, 'missing-cell') + '/environment'))
        .status
    ).toBe(404)
    expect((await call('DELETE', workerPath('staging') + '/environment')).status).toBe(200)
    expect(
      (await call('GET', workerPath('production') + '/environment')).body.data.members
    ).toHaveLength(1)
    expect((await call('GET', workerPath('staging') + '/vars')).body.data.vars).toEqual([
      { key: 'MODE', value: 'staging' },
    ])
  })

  it('lists selected cross-Worker references and protects a referenced service through version changes', async () => {
    const cell = 'refs-' + suffix
    const base = '/api/v1/cells/' + cell
    await provisionCellToken(cell)
    const endpoint = (name: string) => base + '/teams/' + team + '/workers/' + name
    for (const name of ['caller', 'callee'])
      expect((await call('POST', base + '/workers', { teamId: team, name })).status).toBe(201)
    const source = {
      mainModule: 'main.js',
      modules: [
        {
          type: 'esModule',
          name: 'main.js',
          text: 'export default { fetch() { return new Response("ok") } }',
        },
      ],
    }
    const target = endpoint('callee')
    const caller = endpoint('caller')
    await pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [
      cell,
      { serviceEntrypoint: true, serviceProps: true, workflows: true, workflowsCrossWorker: true },
    ])
    const serving = await call('POST', target + '/deploy-source', {
      ...source,
      exportedClassNames: ['Counter'],
    })
    expect(serving.status, JSON.stringify(serving.body)).toBe(201)
    const stable = await call('POST', caller + '/deploy-source', source)
    expect(stable.status).toBe(201)
    const candidate = await call('POST', caller + '/deploy-source', {
      ...source,
      activate: false,
      bindings: [
        {
          type: 'SERVICE',
          name: 'BILLING',
          resourceId: team + ':callee',
          entrypoint: 'Billing',
          props: '{"credential":"private-fixture"}',
        },
        { type: 'DO', name: 'COUNTERS', resourceId: team + ':callee:Counter' },
      ],
    })
    expect(candidate.status, JSON.stringify(candidate.body)).toBe(201)
    const version = candidate.body.data.version.versionId
    const deps = async (path: string) =>
      (await call('GET', path + '/dependencies')).body.data.dependencies
    expect(await deps(target)).toEqual([])
    expect((await call('POST', caller + '/versions/' + version + '/activate', {})).status).toBe(202)
    const incoming = await deps(target)
    expect(incoming).toMatchObject([
      {
        direction: 'inbound',
        workerId: team + ':caller',
        kind: 'DO',
        binding: 'COUNTERS',
        entrypoint: 'Counter',
        versionId: version,
      },
      {
        direction: 'inbound',
        workerId: team + ':caller',
        kind: 'SERVICE',
        binding: 'BILLING',
        entrypoint: 'Billing',
        versionId: version,
      },
    ])
    expect((await deps(caller)).map((r: any) => r.direction)).toEqual(['outbound', 'outbound'])
    expect(JSON.stringify(incoming)).not.toContain('private-fixture')
    expect((await call('DELETE', target)).status).toBe(409)
    expect((await call('PATCH', target, { status: 'SUSPENDED' })).status).toBe(409)
    expect(
      (
        await call(
          'POST',
          caller + '/versions/' + stable.body.data.version.versionId + '/activate',
          {}
        )
      ).status
    ).toBe(202)
    expect(await deps(target)).toEqual([])
    const wf = await call('POST', caller + '/workflows', {
      name: 'RemoteFlow',
      binding: 'FLOW',
      className: 'RemoteFlow',
      scriptName: 'callee',
    })
    expect(wf.status, JSON.stringify(wf.body)).toBe(201)
    expect(await deps(target)).toMatchObject([
      {
        direction: 'inbound',
        binding: 'FLOW',
        kind: 'WORKFLOW',
        entrypoint: 'RemoteFlow',
        versionId: null,
      },
    ])
    expect((await call('DELETE', caller + '/workflows/RemoteFlow')).status).toBe(200)
    expect((await call('DELETE', target)).status).toBe(200)
    expect((await call('POST', caller + '/versions/' + version + '/activate', {})).status).toBe(409)
    expect((await call('GET', caller)).body.data.worker.activeVersionId).toBe(
      stable.body.data.version.versionId
    )
    expect((await call('GET', target + '/dependencies')).status).toBe(404)
  })

  it.each(['tail', 'service'])(
    'serializes a %s target delete against activation of a referencing version',
    async (kind) => {
      const target = `race-${kind}-target-${suffix}`
      const source = `race-${kind}-source-${suffix}`
      const targetId = `${team}:${target}`
      const sourceId = `${team}:${source}`
      // The source version carries a tail consumer for the tail kind; with
      // null capabilities failing closed (#911) the cell claims the bit.
      await pool.query(
        `update plane_cells set capabilities = coalesce(capabilities,'{}'::jsonb) || '{"tailConsumers":true,"streamingTailConsumers":true}'::jsonb where cell_id=$1`,
        [cell]
      )
      for (const name of [target, source]) {
        expect((await call('POST', `${base}/workers`, { teamId: team, name })).status).toBe(201)
      }
      const bytes = new TextEncoder().encode(`export default { fetch: () => new Response('race') }`)
      const digest = sha256(bytes)
      expect(
        (
          await app.request(`${base}/bundles/${digest}`, {
            method: 'PUT',
            headers: auth,
            body: bytes,
          })
        ).status
      ).toBe(201)

      const targetVersion = `race-${kind}-target-v-${suffix}`
      const targetDeploy = await call('POST', `${base}/teams/${team}/workers/${target}/deploy`, {
        versionId: targetVersion,
        bundleSha256: digest,
        bundleBytes: bytes.byteLength,
        vars: {},
        bindings: [],
        activate: true,
        publish: true,
      })
      expect(targetDeploy.status).toBe(201)

      const sourceVersion = `race-${kind}-source-v-${suffix}`
      const sourceDeploy = await call('POST', `${base}/teams/${team}/workers/${source}/deploy`, {
        versionId: sourceVersion,
        bundleSha256: digest,
        bundleBytes: bytes.byteLength,
        vars: {},
        bindings:
          kind === 'service' ? [{ name: 'TARGET', type: 'SERVICE', resourceId: targetId }] : [],
        tailConsumers: kind === 'tail' ? [targetId] : [],
        activate: false,
        publish: false,
      })
      expect(sourceDeploy.status).toBe(201)

      const [deleted, activated] = await Promise.all([
        call('DELETE', `${base}/teams/${team}/workers/${target}`),
        call(
          'POST',
          `${base}/teams/${team}/workers/${source}/versions/${sourceVersion}/activate`,
          {}
        ),
      ])
      // Exactly one externally visible ordering is legal: either the activation
      // commits first and deletion sees the tail reference, or deletion commits
      // first and activation's in-transaction target revalidation fails.
      if (activated.status === 202) {
        expect(deleted.status).toBe(409)
        expect(
          (await pool.query('select count(*)::int as n from plane_workers where id=$1', [targetId]))
            .rows[0]!.n
        ).toBe(1)
      } else {
        expect(activated.status).toBe(409)
        expect(deleted.status).toBe(200)
        expect(
          (await pool.query('select count(*)::int as n from plane_workers where id=$1', [targetId]))
            .rows[0]!.n
        ).toBe(0)
        expect(
          (await pool.query('select active_version_id from plane_workers where id=$1', [sourceId]))
            .rows[0]?.active_version_id
        ).toBeNull()
      }
    }
  )
  it('refuses to PATCH or DELETE a platform-managed sys- worker', async () => {
    // sys-* workers are created by platform features (r2 public buckets,
    // browser runner) through internal writes, never the management API.
    // Seed one directly the same way and drive the mutation endpoints.
    const sysName = 'sys-r2-fixture'
    const sysId = `${team}:${sysName}`
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, entrypoint, compatibility_date)
       values ($1,$2,$3,$4,'src/index.ts','2025-01-01')`,
      [sysId, team, cell, sysName]
    )
    try {
      const target = `${base}/teams/${team}/workers/${sysName}`
      for (const body of [
        { status: 'SUSPENDED' },
        { status: 'DELETED' },
        { entrypoint: 'src/evil.ts' },
        { compatibilityDate: '2020-01-01' },
      ]) {
        const res = await call('PATCH', target, body)
        expect(res.status).toBe(403)
        expect(JSON.stringify(res.body)).toContain('managed by the platform')
      }
      expect((await call('DELETE', target)).status).toBe(403)
      const row = await pool.query(
        'select status, entrypoint, compatibility_date from plane_workers where id=$1',
        [sysId]
      )
      expect(row.rows[0]).toEqual({
        status: 'ACTIVE',
        entrypoint: 'src/index.ts',
        compatibility_date: '2025-01-01',
      })
    } finally {
      await pool.query('delete from plane_workers where id=$1', [sysId])
    }
  })
  it('refuses SERVICE binding activation while the target container migrates', async () => {
    // Regression: binding admission must serialize with cross-cell container
    // migration creation. A worker bound to a container that is moving would
    // otherwise keep a same-cell service reference to a workload that is
    // about to leave this cell.
    const projectId = `migproj-${suffix}`
    const environmentId = `migenv-${suffix}`
    const containerId = `migctr-${suffix}`
    await pool.query('insert into plane_projects (project_id, team_id, name) values ($1,$2,$3)', [
      projectId,
      team,
      'migshop',
    ])
    await pool.query(
      'insert into plane_project_environments (environment_id, project_id, name) values ($1,$2,$3)',
      [environmentId, projectId, 'production']
    )
    const containerDeploymentId = `migdep-${suffix}`
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name, active_deployment_id)
       values ($1,$2,$3,$4,'migsvc',$5)`,
      [containerId, team, cell, environmentId, containerDeploymentId]
    )
    await pool.query(
      `insert into plane_container_deployments
         (deployment_id, container_id, spec, cause, created_by, status, source, activated_at)
       values ($1,$2,$3::jsonb,'CREATE','worker-lifecycle-test','ACTIVE','image',now())`,
      [
        containerDeploymentId,
        containerId,
        JSON.stringify({
          image: `example.test/app@sha256:${'f'.repeat(64)}`,
          env: [],
          ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
          instance: { vcpuMicros: 250_000, memoryMib: 1024, diskMb: 4000 },
          replicas: 1,
          volumes: [],
          restartPolicy: 'always',
        }),
      ]
    )
    await pool.query(
      `update plane_cells
          set capabilities=coalesce(capabilities,'{}'::jsonb) || '{"standaloneContainers":true}'::jsonb
        where cluster_id=$1`,
      [cell]
    )
    const workerName = 'migcaller'
    const wid = `${team}:${workerName}`
    const vid = `migver-${suffix}`
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, environment_id)
       values ($1,$2,$3,$4,$5)`,
      [wid, team, cell, workerName, environmentId]
    )
    await pool.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, row)
       values ($1,$2,$3,$4,$5)`,
      [
        vid,
        wid,
        '0'.repeat(64),
        createHash('sha256').update(vid).digest('hex'),
        {
          compatibilityDate: '2026-01-01',
          compatibilityFlags: [],
          bundleSha256: '0'.repeat(64),
          crons: [],
          quotas: { cpuMs: 50, memoryMb: 128, subrequests: 50, outboundConnections: 16 },
          bindings: [{ type: 'SERVICE', name: 'BACKEND', resourceId: `${team}:migsvc` }],
        },
      ]
    )
    const activate = () =>
      call('POST', `${base}/teams/${team}/workers/${workerName}/versions/${vid}/activate`, {})
    const unpublishedBundle = new TextEncoder().encode(
      'export default { fetch: () => new Response("migration-binding") }'
    )
    const unpublishedDigest = sha256(unpublishedBundle)
    expect(
      (
        await app.request(`${base}/bundles/${unpublishedDigest}`, {
          method: 'PUT',
          headers: auth,
          body: unpublishedBundle,
        })
      ).status
    ).toBe(201)
    const deployUnpublished = () =>
      call('POST', `${base}/teams/${team}/workers/${workerName}/deploy`, {
        versionId: `migver-unpublished-${suffix}`,
        bundleSha256: unpublishedDigest,
        bundleBytes: unpublishedBundle.byteLength,
        compatibilityDate: '2026-01-01',
        vars: {},
        bindings: [{ type: 'SERVICE', name: 'BACKEND', resourceId: `${team}:migsvc` }],
        activate: true,
        publish: false,
      })
    const migrationId = `cmig-${suffix}`
    await pool.query(
      `insert into plane_container_migrations
        (migration_id, container_id, team_id, environment_id, source_cell_id, target_cell_id,
         state, deployment_id, image_digest, spec_sha256, caller_key)
       values ($1,$2,$3,$4,$5,$6,'moving-data',$7,$8,$9,$10)`,
      [
        migrationId,
        containerId,
        team,
        environmentId,
        cell,
        `${cell}-target`,
        `dep-${suffix}`,
        'a'.repeat(64),
        'b'.repeat(64),
        `service-bind-${suffix}`,
      ]
    )
    try {
      const migrating = await activate()
      expect(migrating.status).toBe(409)
      expect(JSON.stringify(migrating.body)).toContain('OF_CONTAINER_MIGRATION_ACTIVE_EXISTS')
      // `publish: false` still activates the version row. It must serialize
      // with migration creation as well, because a later publication would
      // serve this binding while the target container is moving.
      const unpublished = await deployUnpublished()
      expect(unpublished.status, JSON.stringify(unpublished.body)).toBe(409)
      expect(JSON.stringify(unpublished.body)).toContain('OF_CONTAINER_MIGRATION_ACTIVE_EXISTS')
    } finally {
      // The database enforces the migration transition machine, so walk the
      // legal rollback path instead of jumping straight to a terminal state.
      await pool.query(
        `update plane_container_migrations set state='rolling-back' where migration_id=$1`,
        [migrationId]
      )
      await pool.query(
        `update plane_container_migrations set state='rolled-back', terminal_at=now()
          where migration_id=$1`,
        [migrationId]
      )
    }
    // Once the migration is terminal the same unpublished deploy and the
    // original activation are admitted: the refusals above were caused by
    // the active migration, not the binding.
    expect((await deployUnpublished()).status).toBe(201)
    expect((await activate()).status).toBe(202)
  })
})
