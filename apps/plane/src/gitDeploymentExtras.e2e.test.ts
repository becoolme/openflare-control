/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Postgres-backed integration coverage for Git artifact optional deployment
 * declarations (workflows, Durable Objects, hostnames and Flagship apps): resolve-or-create semantics, idempotency,
 * cross-team/cell isolation, fail-closed binding validation, lease/state/
 * cancellation fencing, durable creation across later deployment failure,
 * and the end-to-end resolve-then-deploy flow.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import {
  buildRuntimeBundle,
  bundleKeyFor,
  type BundleStore,
  type RuntimeModuleType,
} from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { resolvePlaneSigningKey } from './signing.js'
import { MemoryAssetStore } from './assetStore.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'resolve-plane-admin-token'
const RUNNER_TOKEN = 'resolve-plane-scoped-runner-token-0123456789abcdef'
const RUNNER_ID = 'resolve-runner-test-1'
const cipher = createSecretsCipher('resolve-test-secrets-cipher-key-0001')
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')
const hex32 = () => randomBytes(32).toString('hex')
const id26 = () => randomBytes(16).toString('hex').slice(0, 26)
const commitSha = () => randomBytes(20).toString('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    this.objects.set(key.slice(key.lastIndexOf('/') + 1), body)
    return { key, sha256: sha256(body) }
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
  async has(key: string): Promise<boolean> {
    return this.objects.has(key.slice(key.lastIndexOf('/') + 1))
  }
}

interface Fixture {
  suffix: string
  cell: string
  team: string
  worker: string
  workerId: string
  installationId: string
  bindingId: string
  jobId: string
}

interface ArtifactBundleFixture {
  digest: string
  bytes: Uint8Array
  modules: { name: string; type: RuntimeModuleType; size: number; sha256: string }[]
}

let installationCounter = 4_000_000_000 + (randomBytes(2).readUInt16BE(0) % 1000)

maybe('trusted-runner resource resolution API', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const bundles = new MemoryBundles()
  const assetStore = new MemoryAssetStore()
  const adminJson = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  const runnerJson = {
    authorization: `Bearer ${RUNNER_TOKEN}`,
    'content-type': 'application/json',
  }
  const runnerUpload = {
    authorization: `Bearer ${RUNNER_TOKEN}`,
    'x-git-runner-id': RUNNER_ID,
    'content-type': 'application/octet-stream',
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const deps = {
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: bundles,
      assetStore,
      adminToken: TOKEN,
      secrets: cipher,
      signing: resolvePlaneSigningKey('resolve-deploy-signing-secret-0123456789abcdef'),
      gitRunnerLeaseMs: 30_000,
    }
    app = createApp({ ...deps, gitRunnerToken: RUNNER_TOKEN })
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('delete from plane_git_commit_statuses')
    await pool.query('delete from plane_git_deployment_events')
    await pool.query('delete from plane_git_deployments')
    await pool.query('delete from plane_git_repositories')
    await pool.query('delete from plane_github_installations')
    await pool.query('delete from plane_git_previews')
    await pool.query('delete from plane_workflows')
    await pool.query('delete from plane_flagship_apps')
    await pool.query('delete from plane_hostnames')
    await pool.query('delete from plane_hostname_challenges')
    await pool.query('delete from plane_do_migrations')
    await pool.query('delete from plane_do_tombstones')
    await pool.query('delete from plane_do_classes')
    // Logical resource names are deterministic rather than uuid-random, so
    // wipe the resource tables too: a previous run's rows would otherwise
    // collide (R2 names are plane-global) or shadow name-based resolution.
    await pool.query('delete from plane_kv_namespaces')
    await pool.query('delete from plane_r2_buckets')
    await pool.query('delete from plane_d1_databases')
    await pool.query('delete from plane_queues')
  })

  async function api(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ): Promise<{ status: number; body: any; text: string }> {
    const res = await app.request(path, {
      method,
      headers: headers ?? (path.startsWith('/api/internal/git-deploy') ? runnerJson : adminJson),
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null, text }
  }

  async function raw(
    method: string,
    path: string,
    body: Uint8Array,
    headers: Record<string, string> = runnerUpload
  ): Promise<{ status: number; body: any; text: string }> {
    const copy = new Uint8Array(new ArrayBuffer(body.byteLength))
    copy.set(body)
    const res = await app.request(path, { method, headers, body: new Blob([copy]) })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null, text }
  }

  async function createFixture(): Promise<Fixture> {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const cell = `ra${suffix}`
    const team = `rt${suffix}`
    const worker = `rw${suffix}`
    const workerId = `${team}:${worker}`
    const installationId = String(installationCounter++)
    const bindingId = id26()
    const jobId = id26()
    // The fixture cell has acked with its inventory: null capabilities fail
    // closed (#911), so resolved resource bindings need reported bits.
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id, capabilities) values ($1,$1,$2)',
      [
        cell,
        {
          cron: true,
          assets: true,
          kv: true,
          r2: true,
          d1: true,
          queue: true,
          queueDeliveryDelay: true,
          serviceProps: true,
          analyticsEngine: true,
          tailConsumers: true,
          storagePurge: true,
          workflows: true,
          workflowsCrossWorker: true,
          flagship: true,
        },
      ]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [
      team,
      'Resource Resolve',
    ])
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, team, cell, worker]
    )
    await pool.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type, private_key_secret_ref, webhook_secret_ref)
       values ($1,'123456','resolve-test','Organization','env-file:GITHUB_APP_PRIVATE_KEY_FILE','env-file:GITHUB_WEBHOOK_SECRET_FILE')`,
      [installationId]
    )
    await pool.query(
      `insert into plane_git_repositories
         (binding_id, installation_id, team_id, cell_id, worker_id, worker_name,
          repo_owner, repo_name, branch, root_directory)
       values ($1,$2,$3,$4,$5,$6,'OpenFlare-Test',$7,'main','.')`,
      [bindingId, installationId, team, cell, workerId, worker, `repo-${suffix}`]
    )
    await pool.query(
      `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id, team_id, cell_id,
          worker_id, worker_name, repo_owner, repo_name, branch, ref, commit_sha, root_directory)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'OpenFlare-Test',$9,'main','refs/heads/main',$10,'.')`,
      [
        jobId,
        bindingId,
        randomUUID(),
        installationId,
        team,
        cell,
        workerId,
        worker,
        `repo-${suffix}`,
        commitSha(),
      ]
    )
    return { suffix, cell, team, worker, workerId, installationId, bindingId, jobId }
  }

  async function transition(jobId: string, state: 'BUILDING' | 'UPLOADING' | 'DEPLOYING') {
    const res = await api('POST', `/api/internal/git-deploy/jobs/${jobId}/state`, {
      runnerId: RUNNER_ID,
      state,
      step: state.toLowerCase(),
    })
    expect(res.status).toBe(200)
    return res
  }

  async function claimAndAdvance(
    jobId: string,
    target: 'CLONING' | 'BUILDING' | 'UPLOADING' | 'DEPLOYING'
  ): Promise<void> {
    const claim = await api('POST', '/api/internal/git-deploy/jobs/claim', { runnerId: RUNNER_ID })
    expect(claim.status).toBe(200)
    expect(claim.body.data.job.deploymentId).toBe(jobId)
    if (target === 'CLONING') return
    await transition(jobId, 'BUILDING')
    if (target === 'BUILDING') return
    await transition(jobId, 'UPLOADING')
    if (target === 'UPLOADING') return
    await transition(jobId, 'DEPLOYING')
  }

  function makeBundle(label: string): ArtifactBundleFixture {
    const built = buildRuntimeBundle({
      mainModule: 'main.js',
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: `// ${label}\nexport default { fetch() { return new Response('ok') } }\n`,
        },
      ],
      compatibilityDate: '2025-01-01',
      compatibilityFlags: [],
    })
    const stored = JSON.parse(Buffer.from(built.bytes).toString('utf8')) as {
      modules: {
        name: string
        type: RuntimeModuleType
        text?: string
        dataBase64?: string
      }[]
    }
    const modules = stored.modules.map((module) => {
      const content =
        module.text !== undefined
          ? Buffer.from(module.text, 'utf8')
          : Buffer.from(module.dataBase64 ?? '', 'base64')
      return {
        name: module.name,
        type: module.type,
        size: content.byteLength,
        sha256: sha256(content),
      }
    })
    return { digest: built.digest, bytes: new Uint8Array(built.bytes), modules }
  }

  function versionInput(
    bundle: ArtifactBundleFixture,
    versionId: string,
    overrides: Record<string, unknown> = {}
  ): Record<string, unknown> {
    return {
      versionId,
      bundleSha256: bundle.digest,
      bundleBytes: bundle.bytes.byteLength,
      mainModule: 'main.js',
      modules: bundle.modules,
      compatibilityDate: '2025-01-01',
      compatibilityFlags: [],
      crons: [],
      vars: {},
      bindings: [],
      ...overrides,
    }
  }

  function deployBody(
    bundle: ArtifactBundleFixture,
    versionId: string,
    versionOverrides: Record<string, unknown> = {},
    bodyOverrides: Record<string, unknown> = {}
  ): Record<string, unknown> {
    return {
      runnerId: RUNNER_ID,
      artifactDigest: hex32(),
      version: versionInput(bundle, versionId, versionOverrides),
      secretBindings: [],
      ...bodyOverrides,
    }
  }

  async function uploadBundle(jobId: string, bundle: ArtifactBundleFixture) {
    return raw(
      'PUT',
      `/api/internal/git-deploy/jobs/${jobId}/artifacts/bundles/${bundle.digest}`,
      bundle.bytes
    )
  }

  async function deploy(jobId: string, body: Record<string, unknown>) {
    return api('POST', `/api/internal/git-deploy/jobs/${jobId}/deploy`, body)
  }

  interface ResolveInput {
    bindings?: Record<string, unknown>
    queueConsumers?: unknown[]
    tailConsumers?: unknown[]
    streamingTailConsumers?: unknown[]
    workflows?: unknown[]
    durableObjectBindings?: unknown[]
    durableObjectMigrations?: unknown[]
    hostnames?: Record<string, unknown>
    flagshipApps?: unknown[]
    runnerId?: string
  }

  async function resolve(jobId: string, input: ResolveInput) {
    const body: Record<string, unknown> = {
      runnerId: input.runnerId ?? RUNNER_ID,
      bindings: input.bindings ?? {},
      queueConsumers: input.queueConsumers ?? [],
      tailConsumers: input.tailConsumers ?? [],
      streamingTailConsumers: input.streamingTailConsumers ?? [],
    }
    for (const key of [
      'workflows',
      'durableObjectBindings',
      'durableObjectMigrations',
      'hostnames',
      'flagshipApps',
    ] as const) {
      if (input[key] !== undefined) body[key] = input[key]
    }
    return api('POST', `/api/internal/git-deploy/jobs/${jobId}/resources/resolve`, body)
  }

  async function insertSecondWorker(fixture: Fixture, name: string): Promise<string> {
    const workerId = `${fixture.team}:${name}`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, fixture.team, fixture.cell, name]
    )
    return workerId
  }

  /** Deploy a worker through the management API so it is a serving tail/service target. */
  async function deployServingWorker(
    fixture: Fixture,
    name: string,
    bundle: ArtifactBundleFixture,
    versionOverrides: Record<string, unknown> = {}
  ): Promise<void> {
    await insertSecondWorker(fixture, name)
    await pool.query(
      'insert into plane_bundle_objects (digest, bytes) values ($1,$2) on conflict do nothing',
      [bundle.digest, bundle.bytes.byteLength]
    )
    await bundles.put(bundleKeyFor(bundle.digest), bundle.bytes)
    const res = await api(
      'POST',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${name}/deploy`,
      {
        ...versionInput(bundle, `vs-${name}-${fixture.suffix}`, versionOverrides),
        activate: true,
        publish: true,
      }
    )
    expect(res.status, JSON.stringify(res.body)).toBe(201)
  }

  it('resolves and applies workflow declarations with management validation', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const declaration = {
      name: 'order-flow',
      binding: 'ORDER_FLOW',
      className: 'OrderFlow',
      limitsSteps: 10,
    }
    const resolved = await resolve(fixture.jobId, { workflows: [declaration] })
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
    expect(resolved.body.data.workflows).toEqual([declaration])
    // Resolve validates but does not persist declaration rows before deploy.
    expect(
      (
        await pool.query('select count(*)::int as n from plane_workflows where worker_id=$1', [
          fixture.workerId,
        ])
      ).rows[0].n
    ).toBe(0)

    for (const workflows of [
      [{ name: 'bad name', binding: 'WF', className: 'OrderFlow' }],
      [{ name: 'wf', binding: '1BAD', className: 'OrderFlow' }],
      [{ name: 'wf', binding: 'WF', className: 'OrderFlow', limitsSteps: 0 }],
      [{ name: 'wf', binding: 'WF', className: 'OrderFlow', extra: true }],
      [
        { name: 'dup', binding: 'WF1', className: 'OrderFlow' },
        { name: 'dup', binding: 'WF2', className: 'OrderFlow' },
      ],
    ]) {
      const res = await resolve(fixture.jobId, { workflows })
      expect(res.status, JSON.stringify(res.body)).toBe(400)
    }
    // A scriptName worker that exists only under another team is not visible.
    const otherTeam = `wtother${fixture.suffix}`
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [otherTeam, 'Other'])
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [`${otherTeam}:foreign-flow-worker`, otherTeam, fixture.cell, 'foreign-flow-worker']
    )
    const foreign = await resolve(fixture.jobId, {
      workflows: [
        {
          name: 'foreign-flow',
          binding: 'FOREIGN_FLOW',
          className: 'ForeignFlow',
          scriptName: 'foreign-flow-worker',
        },
      ],
    })
    expect(foreign.status).toBe(404)

    const bundle = makeBundle(`workflow-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    const versionId = `v-${fixture.suffix}`
    const deployed = await deploy(
      fixture.jobId,
      deployBody(bundle, versionId, {}, { workflows: resolved.body.data.workflows })
    )
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    const [row] = (
      await pool.query(
        `select name, binding, class_name, limits_steps, service_worker_id
           from plane_workflows where worker_id=$1 and name=$2`,
        [fixture.workerId, 'order-flow']
      )
    ).rows
    expect(row).toEqual({
      name: 'order-flow',
      binding: 'ORDER_FLOW',
      class_name: 'OrderFlow',
      limits_steps: 10,
      service_worker_id: null,
    })

    // Cell capability checks match the management workflow route.
    const second = await createFixture()
    await claimAndAdvance(second.jobId, 'UPLOADING')
    await pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [
      second.cell,
      JSON.stringify({ cron: true, assets: true }),
    ])
    const missingCap = await resolve(second.jobId, { workflows: [declaration] })
    expect(missingCap.status).toBe(409)
    expect(missingCap.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
  })

  it('resolves and applies additive Durable Object migrations and bindings', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const migrations = [
      { tag: 'v1', newSqliteClasses: ['Counter'] },
      { tag: 'v2', newClasses: ['KvCounter'] },
    ]
    const bindings = [
      { name: 'COUNTER', className: 'Counter' },
      { name: 'KV_COUNTER', className: 'KvCounter' },
    ]
    const resolved = await resolve(fixture.jobId, {
      durableObjectBindings: bindings,
      durableObjectMigrations: migrations,
    })
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
    expect(resolved.body.data.durableObjectClasses).toEqual([
      { className: 'Counter', enableSql: true },
      { className: 'KvCounter', enableSql: false },
    ])
    const byName = Object.fromEntries(
      resolved.body.data.bindings.map((binding: any) => [binding.name, binding])
    )
    expect(byName.COUNTER).toMatchObject({
      type: 'DO',
      resourceId: `${fixture.team}:${fixture.worker}:Counter`,
      permissionRead: true,
      permissionWrite: true,
    })
    expect(byName.KV_COUNTER).toMatchObject({
      type: 'DO',
      resourceId: `${fixture.team}:${fixture.worker}:KvCounter`,
    })
    expect(
      (
        await pool.query('select count(*)::int as n from plane_do_classes where worker_id=$1', [
          fixture.workerId,
        ])
      ).rows[0].n
    ).toBe(0)

    for (const input of [
      { durableObjectMigrations: [{ renamedClasses: [{ from: 'A', to: 'B' }] }] },
      { durableObjectMigrations: [{ deletedClasses: ['A'] }] },
      { durableObjectMigrations: [{ newClasses: ['Dup'] }, { newSqliteClasses: ['Dup'] }] },
      { durableObjectBindings: [{ name: 'BAD', className: 'MissingClass' }] },
      { durableObjectBindings: [{ name: '1BAD', className: 'Counter' }] },
      { durableObjectBindings: [{ name: 'DO', className: 'bad class' }] },
      { durableObjectBindings: [{ name: 'DO', className: 'Counter', scriptName: 'Bad_Worker' }] },
    ]) {
      const res = await resolve(fixture.jobId, input)
      expect(res.status, JSON.stringify(res.body)).toBe(400)
    }
    // A scriptName worker in another team is not visible in this scope.
    const otherTeam = `doother${fixture.suffix}`
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [otherTeam, 'Other'])
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [`${otherTeam}:foreign-do`, otherTeam, fixture.cell, 'foreign-do']
    )
    const foreign = await resolve(fixture.jobId, {
      durableObjectBindings: [{ name: 'DO', className: 'Counter', scriptName: 'foreign-do' }],
    })
    expect(foreign.status).toBe(409)
    expect(foreign.body.error.code).toBe('OF_GIT_RESOURCE_NOT_FOUND')

    const bundle = makeBundle(`do-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    const versionId = `v-${fixture.suffix}`
    const deployed = await deploy(
      fixture.jobId,
      deployBody(bundle, versionId, {
        bindings: resolved.body.data.bindings,
        durableObjectClasses: resolved.body.data.durableObjectClasses,
      })
    )
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    const classes = (
      await pool.query(
        'select class_name, enable_sql from plane_do_classes where worker_id=$1 order by class_name',
        [fixture.workerId]
      )
    ).rows
    expect(classes).toEqual([
      { class_name: 'Counter', enable_sql: true },
      { class_name: 'KvCounter', enable_sql: false },
    ])

    // Storage mode is immutable for an existing class.
    const second = await createFixture()
    await claimAndAdvance(second.jobId, 'UPLOADING')
    await pool.query(
      `insert into plane_do_classes (worker_id, class_name, unique_key, enable_sql)
       values ($1,'ExistingDO',$2,true)`,
      [second.workerId, hex32()]
    )
    const mismatch = await resolve(second.jobId, {
      durableObjectMigrations: [{ newClasses: ['ExistingDO'] }],
    })
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error.message).toContain('immutable')

    // A binding may target an active same-team/cell worker's declared class.
    const target = `dt${second.suffix}`
    await deployServingWorker(second, target, makeBundle(`do-target-${second.suffix}`), {
      durableObjectClasses: [{ className: 'SharedDO', enableSql: false }],
    })
    const external = await resolve(second.jobId, {
      durableObjectBindings: [{ name: 'SHARED', className: 'SharedDO', scriptName: target }],
    })
    expect(external.status, JSON.stringify(external.body)).toBe(200)
    expect(external.body.data.bindings.find((b: any) => b.name === 'SHARED')).toMatchObject({
      type: 'DO',
      resourceId: `${second.team}:${target}:SharedDO`,
    })
  })

  it('validates and applies declared hostnames and rejects foreign or drifted names', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const hostname = `app-${fixture.suffix}.example.com`
    const hostnames = { hostnames: [hostname], routeHostnames: [], customDomains: [] }
    const resolved = await resolve(fixture.jobId, { hostnames })
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
    expect(resolved.body.data.hostnames).toEqual(hostnames)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_hostnames where worker_id=$1', [
          fixture.workerId,
        ])
      ).rows[0].n
    ).toBe(0)

    for (const bad of [
      { hostnames: ['not a host'], routeHostnames: [], customDomains: [] },
      { hostnames: [], routeHostnames: 'nope', customDomains: [] },
      { hostnames: ['Upper.Example.com'], routeHostnames: [], customDomains: [] },
      { hostnames: [], routeHostnames: ['route.example.com'], customDomains: [] },
      { hostnames: ['localhost'], routeHostnames: [], customDomains: [] },
    ]) {
      const res = await resolve(fixture.jobId, { hostnames: bad })
      expect(res.status, JSON.stringify(res.body)).toBe(400)
    }

    // A hostname owned by another team fails closed before any claim.
    const otherTeam = `hostother${fixture.suffix}`
    const otherWorkerId = `${otherTeam}:owner`
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [otherTeam, 'Other'])
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [otherWorkerId, otherTeam, fixture.cell, 'owner']
    )
    const foreignHostname = `foreign-${fixture.suffix}.example.com`
    await pool.query(
      `insert into plane_hostnames (id, hostname, worker_id, status, kind)
       values ($1,$2,$3,'VERIFIED','CUSTOM')`,
      [randomUUID(), foreignHostname, otherWorkerId]
    )
    const conflict = await resolve(fixture.jobId, {
      hostnames: { hostnames: [foreignHostname], routeHostnames: [], customDomains: [] },
    })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('OF_HOSTNAME_TAKEN')
    const routeConflict = await resolve(fixture.jobId, {
      hostnames: { hostnames: [], routeHostnames: [foreignHostname], customDomains: [] },
    })
    expect(routeConflict.status).toBe(409)
    expect(routeConflict.body.error.code).toBe('OF_HOSTNAME_TAKEN')

    const bundle = makeBundle(`host-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    const deployed = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-${fixture.suffix}`, {}, { hostnames: resolved.body.data.hostnames })
    )
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    const [claimed] = (
      await pool.query(
        `select hostname, status, kind, verification_token, verification_expires_at
           from plane_hostnames where worker_id=$1 and hostname=$2`,
        [fixture.workerId, hostname]
      )
    ).rows
    expect(claimed).toMatchObject({ hostname, status: 'PENDING', kind: 'CUSTOM' })
    expect(claimed.verification_token).toBeTruthy()
    expect(claimed.verification_expires_at).toBeTruthy()

    // Undeclared custom hostnames on the worker are refused as drift.
    const driftFixture = await createFixture()
    await claimAndAdvance(driftFixture.jobId, 'UPLOADING')
    await pool.query(
      `insert into plane_hostnames (id, hostname, worker_id, status, kind)
       values ($1,$2,$3,'VERIFIED','CUSTOM')`,
      [randomUUID(), `drift-${driftFixture.suffix}.example.com`, driftFixture.workerId]
    )
    const drift = await resolve(driftFixture.jobId, {
      hostnames: {
        hostnames: [`fresh-${driftFixture.suffix}.example.com`],
        routeHostnames: [],
        customDomains: [],
      },
    })
    expect(drift.status).toBe(400)
    expect(drift.body.error.message).toContain('not declared')
  })

  it('validates and applies Flagship apps and bindings', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const config = JSON.stringify({ appId: 'checkout', flags: {} })
    const flagshipApps = [{ appId: 'checkout', config }]
    const resolved = await resolve(fixture.jobId, {
      bindings: { flagship: { FLAGS: 'checkout' } },
      flagshipApps,
    })
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
    expect(resolved.body.data.flagshipApps).toEqual([{ appId: 'checkout', config }])
    expect(resolved.body.data.bindings).toContainEqual({
      name: 'FLAGS',
      type: 'FLAGSHIP',
      resourceId: 'checkout',
    })
    expect(
      (
        await pool.query('select count(*)::int as n from plane_flagship_apps where team_id=$1', [
          fixture.team,
        ])
      ).rows[0].n
    ).toBe(0)

    for (const bad of [
      [{ appId: 'bad$app', config }],
      [{ appId: 'checkout', config: 'not json' }],
      [{ appId: 'checkout', config: JSON.stringify({ appId: 'other', flags: {} }) }],
      [{ appId: 'checkout', config: JSON.stringify({ appId: 'checkout', flags: [] }) }],
      [
        { appId: 'b', config: JSON.stringify({ appId: 'b', flags: {} }) },
        { appId: 'a', config: JSON.stringify({ appId: 'a', flags: {} }) },
      ],
    ]) {
      const res = await resolve(fixture.jobId, { flagshipApps: bad })
      expect(res.status, JSON.stringify(res.body)).toBe(400)
    }

    // A Flagship app that exists only under another team is not declared here.
    const otherTeam = `flagother${fixture.suffix}`
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [otherTeam, 'Other'])
    await pool.query(
      `insert into plane_flagship_apps (team_id, app_id, config) values ($1,'other-app',$2)`,
      [otherTeam, JSON.stringify({ appId: 'other-app', flags: {} })]
    )
    const foreign = await resolve(fixture.jobId, {
      bindings: { flagship: { FLAGS: 'other-app' } },
    })
    expect(foreign.status).toBe(409)
    expect(foreign.body.error.code).toBe('OF_GIT_RESOURCE_NOT_FOUND')

    const bundle = makeBundle(`flagship-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    const versionId = `v-${fixture.suffix}`
    const deployed = await deploy(
      fixture.jobId,
      deployBody(
        bundle,
        versionId,
        { bindings: resolved.body.data.bindings },
        { flagshipApps: resolved.body.data.flagshipApps }
      )
    )
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    const [app] = (
      await pool.query(
        'select app_id, config from plane_flagship_apps where team_id=$1 and app_id=$2',
        [fixture.team, 'checkout']
      )
    ).rows
    expect(app).toEqual({ app_id: 'checkout', config })
    const [version] = (
      await pool.query('select row from plane_versions where version_id=$1', [versionId])
    ).rows as any[]
    expect(version.row.bindings.find((binding: any) => binding.name === 'FLAGS')).toMatchObject({
      type: 'FLAGSHIP',
      resourceId: 'checkout',
    })

    const second = await createFixture()
    await claimAndAdvance(second.jobId, 'UPLOADING')
    await pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [
      second.cell,
      JSON.stringify({ cron: true, assets: true }),
    ])
    const missingCap = await resolve(second.jobId, { flagshipApps })
    expect(missingCap.status).toBe(409)
    expect(missingCap.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
  })

  it('keeps preview restrictions over hostnames, workflows, Flagship apps and foreign Durable Objects', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const previewName = `pr-1--${fixture.worker}`
    const previewWorkerId = `${fixture.team}:${previewName}`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [previewWorkerId, fixture.team, fixture.cell, previewName]
    )
    await pool.query(
      `update plane_git_deployments set worker_id=$1, worker_name=$2 where deployment_id=$3`,
      [previewWorkerId, previewName, fixture.jobId]
    )
    await pool.query(
      `insert into plane_git_previews
         (preview_id, binding_id, base_worker_id, team_id, cell_id, provider, pr_number,
          is_fork, head_sha, worker_id, worker_name, target_type, hostname, access_mode,
          access_token_sha256, status, expires_at, worker_created)
       values ($1,$2,$3,$4,$5,'github',1,false,$6,$7,$8,'worker',$9,'TOKEN',
               $10,'ACTIVE', now() + interval '1 day',false)`,
      [
        id26(),
        fixture.bindingId,
        fixture.workerId,
        fixture.team,
        fixture.cell,
        commitSha(),
        previewWorkerId,
        previewName,
        `${previewName}.example.test`,
        hex32(),
      ]
    )

    const workflow = { name: 'preview-flow', binding: 'WF', className: 'PreviewFlow' }
    const hostnames = {
      hostnames: [`preview-prod-${fixture.suffix}.example.com`],
      routeHostnames: [],
      customDomains: [],
    }
    const flagshipApps = [
      { appId: 'preview-app', config: JSON.stringify({ appId: 'preview-app', flags: {} }) },
    ]
    for (const input of [
      { workflows: [workflow] },
      { hostnames },
      { flagshipApps },
      {
        durableObjectBindings: [
          { name: 'PROD_DO', className: 'Counter', scriptName: fixture.worker },
        ],
      },
    ]) {
      const res = await resolve(fixture.jobId, input)
      expect(res.status).toBe(409)
      expect(res.body.error.code).toBe('OF_PREVIEW_BINDING_DENIED')
    }

    const bundle = makeBundle(`preview-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    const previewCases: {
      bodyOverrides?: Record<string, unknown>
      versionOverrides?: Record<string, unknown>
    }[] = [
      { bodyOverrides: { workflows: [workflow] } },
      { bodyOverrides: { hostnames } },
      {
        versionOverrides: {
          bindings: [
            {
              name: 'PROD_DO',
              type: 'DO',
              resourceId: `${fixture.team}:${fixture.worker}:Counter`,
            },
          ],
        },
      },
    ]
    for (const input of previewCases) {
      const deployed = await deploy(
        fixture.jobId,
        deployBody(
          bundle,
          `vp-${fixture.suffix}`,
          input.versionOverrides ?? {},
          input.bodyOverrides ?? {}
        )
      )
      expect(deployed.status, JSON.stringify(deployed.body)).toBe(409)
      expect(deployed.body.error.code).toBe('OF_PREVIEW_BINDING_DENIED')
    }
    expect(
      (
        await pool.query('select count(*)::int as n from plane_workflows where worker_id=$1', [
          previewWorkerId,
        ])
      ).rows[0].n
    ).toBe(0)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_hostnames where worker_id=$1', [
          previewWorkerId,
        ])
      ).rows[0].n
    ).toBe(0)
  })
})
