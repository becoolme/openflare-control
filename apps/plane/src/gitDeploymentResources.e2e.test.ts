/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Postgres-backed integration coverage for the scoped trusted-runner logical
 * resource resolution API: resolve-or-create semantics, idempotency,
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
import { secretContexts } from './secretContexts.js'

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

  // Storage deletion is asynchronous: the plane returns 202 with the purge
  // op, and the catalog row retires only when the cell acknowledges
  // completion. These tests play the cell's half so the tombstone state the
  // deploy closure distinguishes actually exists.
  async function completeStoragePurge(
    cell: string,
    started: { status: number; body: any }
  ): Promise<void> {
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    const ack = await api('POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      acks: [
        {
          seq: Number(started.body.data.seq),
          status: 'DONE',
          result: { complete: true, deletedKeys: 0 },
        },
      ],
    })
    expect(ack.status, JSON.stringify(ack.body)).toBe(200)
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
    runnerId?: string
  }

  async function resolve(jobId: string, input: ResolveInput) {
    return api('POST', `/api/internal/git-deploy/jobs/${jobId}/resources/resolve`, {
      runnerId: input.runnerId ?? RUNNER_ID,
      bindings: input.bindings ?? {},
      queueConsumers: input.queueConsumers ?? [],
      tailConsumers: input.tailConsumers ?? [],
      streamingTailConsumers: input.streamingTailConsumers ?? [],
    })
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
    bundle: ArtifactBundleFixture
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
      { ...versionInput(bundle, `vs-${name}-${fixture.suffix}`), activate: true, publish: true }
    )
    expect(res.status).toBe(201)
  }

  it('resolves and creates logical resources, reporting created/existing with sorted bindings', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const targetBundle = makeBundle(`target-${fixture.suffix}`)
    const serviceTarget = `rs${fixture.suffix}`
    const tailTarget = `rx${fixture.suffix}`
    await deployServingWorker(fixture, serviceTarget, targetBundle)
    await deployServingWorker(fixture, tailTarget, targetBundle)
    await pool.query(
      `insert into plane_secrets_store (team_id, store_id, secret_name, value, updated_at)
       values ($1,'default','STORE_KEY',$2,now())`,
      [
        fixture.team,
        cipher.encrypt(
          'store-value',
          secretContexts.secretsStoreValue(fixture.team, 'default', 'STORE_KEY')
        ),
      ]
    )

    const res = await resolve(fixture.jobId, {
      bindings: {
        kv: { CACHE: 'cache-ns' },
        r2: { BUCKET: 'resolve-bucket' },
        d1: { DB: 'resolve-db' },
        queue: { OUTBOX: 'outbox-q', DELAYED: { queue: 'delayed-q', deliveryDelaySeconds: 30 } },
        service: {
          SVC: { service: serviceTarget, entrypoint: 'rpc', props: { b: 1, a: 'x' } },
          PLAIN: serviceTarget,
        },
        secretsStore: { STORE: { storeId: 'default', secretName: 'STORE_KEY' } },
        sendEmail: { MAIL: { destinationAddress: 'a@example.com' } },
        ratelimit: { RL: { namespaceId: '1001', limit: 100, period: 60 } },
        analyticsEngine: { AE: 'dataset_1' },
        workerLoaders: ['LOADER'],
        unsafeEvals: ['EVAL'],
        images: ['IMG'],
        browser: ['BR'],
        ai: ['AI'],
        versionMetadata: 'VERSION_META',
      },
      queueConsumers: [
        {
          queue: 'outbox-q',
          deadLetterQueue: 'dlq-q',
          maxBatchSize: 10,
          maxBatchTimeoutMs: 5000,
          maxRetries: 3,
          retryDelaySeconds: 60,
          maxConcurrency: 5,
        },
      ],
      tailConsumers: [{ service: tailTarget }],
      streamingTailConsumers: [],
    })
    expect(res.status).toBe(200)
    const data = res.body.data
    const bindingNames = data.bindings.map((b: any) => b.name)
    expect([...bindingNames].sort()).toEqual(bindingNames)
    const byName = Object.fromEntries(data.bindings.map((b: any) => [b.name, b]))

    // Resolved resource ids are the deterministic plane ids.
    const kvRow = (
      await pool.query('select namespace_id, title from plane_kv_namespaces where title=$1', [
        'cache-ns',
      ])
    ).rows[0]
    expect(kvRow).toBeTruthy()
    expect(byName.CACHE).toMatchObject({ type: 'KV', resourceId: kvRow.namespace_id })
    const d1Row = (
      await pool.query('select database_id from plane_d1_databases where name=$1', ['resolve-db'])
    ).rows[0]
    expect(byName.DB).toMatchObject({ type: 'D1', resourceId: d1Row.database_id })
    const queueRow = (
      await pool.query('select queue_id from plane_queues where name=$1', ['outbox-q'])
    ).rows[0]
    expect(byName.OUTBOX).toMatchObject({ type: 'QUEUE', resourceId: queueRow.queue_id })
    expect(byName.DELAYED).toMatchObject({ type: 'QUEUE', deliveryDelaySeconds: 30 })
    expect(byName.BUCKET).toMatchObject({ type: 'R2', resourceId: 'resolve-bucket' })
    expect(byName.SVC).toMatchObject({
      type: 'SERVICE',
      resourceId: `${fixture.team}:${serviceTarget}`,
      entrypoint: 'rpc',
    })
    // Service props are canonical JSON text (sorted keys, no whitespace).
    expect(byName.SVC.props).toBe('{"a":"x","b":1}')
    expect(byName.PLAIN).toMatchObject({
      type: 'SERVICE',
      resourceId: `${fixture.team}:${serviceTarget}`,
    })
    expect(byName.PLAIN.entrypoint).toBeUndefined()
    expect(byName.STORE).toMatchObject({
      type: 'SECRETS_STORE',
      resourceId: 'default:STORE_KEY',
      storeId: 'default',
      secretName: 'STORE_KEY',
    })
    expect(byName.MAIL).toMatchObject({
      type: 'SEND_EMAIL',
      resourceId: 'MAIL',
      destinationAddress: 'a@example.com',
    })
    expect(byName.RL).toMatchObject({ type: 'RATELIMIT', resourceId: '1001:100:60' })
    expect(byName.AE).toMatchObject({ type: 'ANALYTICS_ENGINE', resourceId: 'dataset_1' })
    expect(byName.LOADER).toMatchObject({ type: 'WORKER_LOADER', resourceId: 'loader' })
    expect(byName.EVAL).toMatchObject({ type: 'UNSAFE_EVAL', resourceId: 'unsafe-eval' })
    expect(byName.IMG).toMatchObject({ type: 'IMAGES', resourceId: 'images' })
    expect(byName.BR).toMatchObject({ type: 'BROWSER', resourceId: 'browser' })
    expect(byName.AI).toMatchObject({ type: 'AI', resourceId: 'ai' })
    // versionMetadata is not a resource binding.
    expect(byName.VERSION_META).toBeUndefined()

    // Queue consumers resolve to ids + true queue names in input order.
    expect(data.queueConsumers).toHaveLength(1)
    expect(data.queueConsumers[0]).toMatchObject({
      queueId: queueRow.queue_id,
      queueName: 'outbox-q',
      maxBatchSize: 10,
      maxBatchTimeoutMs: 5000,
      maxRetries: 3,
      retryDelaySeconds: 60,
      maxConcurrency: 5,
    })
    const dlqRow = (await pool.query('select queue_id from plane_queues where name=$1', ['dlq-q']))
      .rows[0]
    expect(data.queueConsumers[0].deadLetterQueueId).toBe(dlqRow.queue_id)
    expect(data.tailConsumers).toEqual([`${fixture.team}:${tailTarget}`])
    expect(data.streamingTailConsumers).toEqual([])

    // The created report covers every auto-provisioned resource exactly once
    // (outbox-q is shared by the producer binding and the consumer).
    const createdKeys = data.resources.created.map((r: any) => `${r.type}:${r.name}`)
    expect(createdKeys).toContain('KV:cache-ns')
    expect(createdKeys).toContain('R2:resolve-bucket')
    expect(createdKeys).toContain('D1:resolve-db')
    expect(createdKeys).toContain('QUEUE:outbox-q')
    expect(createdKeys).toContain('QUEUE:delayed-q')
    expect(createdKeys).toContain('QUEUE:dlq-q')
    expect(new Set(createdKeys).size).toBe(createdKeys.length)
    expect(data.resources.existing).toEqual([])

    // Creation is visible through the ordinary management listings.
    const kvList = await api(
      'GET',
      `/api/v1/cells/${fixture.cell}/kv/namespaces?teamId=${fixture.team}`
    )
    expect(kvList.body.data.namespaces.map((ns: any) => ns.title)).toContain('cache-ns')

    // The job event log records the creation for audit.
    const events = (
      await pool.query(
        `select step, state, metadata from plane_git_deployment_events
          where deployment_id=$1 and step='resolve-resources'`,
        [fixture.jobId]
      )
    ).rows
    expect(events).toHaveLength(1)
    expect(events[0].state).toBe('UPLOADING')
    expect(events[0].metadata.createdTotal).toBe(createdKeys.length)
  })

  it('is idempotent: re-resolution reuses resources, reports nothing new, and appends no extra event', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const input = {
      bindings: { kv: { CACHE: 'cache-ns' }, queue: { Q: 'qq' } },
      queueConsumers: [{ queue: 'qq' }],
    }
    const first = await resolve(fixture.jobId, input)
    expect(first.status).toBe(200)
    expect(first.body.data.resources.created.length).toBeGreaterThan(0)

    const second = await resolve(fixture.jobId, input)
    expect(second.status).toBe(200)
    expect(second.body.data.bindings).toEqual(first.body.data.bindings)
    expect(second.body.data.queueConsumers).toEqual(first.body.data.queueConsumers)
    expect(second.body.data.resources.created).toEqual([])
    expect(second.body.data.resources.existing.length).toBeGreaterThan(0)

    expect(
      (
        await pool.query(
          'select count(*)::int as n from plane_kv_namespaces where title=$1 and team_id=$2',
          ['cache-ns', fixture.team]
        )
      ).rows[0].n
    ).toBe(1)
    const events = (
      await pool.query(
        `select count(*)::int as n from plane_git_deployment_events
          where deployment_id=$1 and step='resolve-resources'`,
        [fixture.jobId]
      )
    ).rows
    expect(events[0].n).toBe(1)
  })

  it('resolves existing resources by explicit id and never creates id-shaped references', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    // Pre-create a namespace through the management API and reference it by id.
    const created = await api('POST', `/api/v1/cells/${fixture.cell}/kv/namespaces`, {
      teamId: fixture.team,
      title: 'existing-ns',
    })
    expect(created.status).toBe(201)
    const namespaceId = created.body.data.namespace.namespaceId

    const byId = await resolve(fixture.jobId, { bindings: { kv: { CACHE: namespaceId } } })
    expect(byId.status).toBe(200)
    expect(byId.body.data.bindings[0]).toMatchObject({ type: 'KV', resourceId: namespaceId })
    expect(byId.body.data.resources.created).toEqual([])
    expect(byId.body.data.resources.existing).toEqual([
      { type: 'KV', name: 'existing-ns', resourceId: namespaceId },
    ])

    // A missing id-shaped reference fails closed instead of creating a
    // namespace whose title happens to look like a server-minted id.
    const missingId = id26()
    const missing = await resolve(fixture.jobId, { bindings: { kv: { OTHER: missingId } } })
    expect(missing.status).toBe(409)
    expect(missing.body.error.code).toBe('OF_GIT_RESOURCE_NOT_FOUND')
    expect(
      (
        await pool.query('select count(*)::int as n from plane_kv_namespaces where title=$1', [
          missingId,
        ])
      ).rows[0].n
    ).toBe(0)
  })

  it('fails closed for a missing secrets-store secret without partial resource creation', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const res = await resolve(fixture.jobId, {
      bindings: {
        kv: { CACHE: 'must-not-persist' },
        secretsStore: { STORE: { storeId: 'default', secretName: 'MISSING' } },
      },
    })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('OF_GIT_RESOURCE_NOT_FOUND')
    // The whole resolution is one transaction: the KV namespace that would
    // have been created earlier in the same call is rolled back.
    expect(
      (
        await pool.query('select count(*)::int as n from plane_kv_namespaces where title=$1', [
          'must-not-persist',
        ])
      ).rows[0].n
    ).toBe(0)
    const events = (
      await pool.query(
        `select count(*)::int as n from plane_git_deployment_events
          where deployment_id=$1 and step='resolve-resources'`,
        [fixture.jobId]
      )
    ).rows
    expect(events[0].n).toBe(0)
  })

  it('activates a secrets-store binding end to end once the secret exists', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    await pool.query(
      `insert into plane_secrets_store (team_id, store_id, secret_name, value, updated_at)
       values ($1,'default','STORE_KEY',$2,now())`,
      [
        fixture.team,
        cipher.encrypt(
          'store-value',
          secretContexts.secretsStoreValue(fixture.team, 'default', 'STORE_KEY')
        ),
      ]
    )
    const res = await resolve(fixture.jobId, {
      bindings: { secretsStore: { STORE: { storeId: 'default', secretName: 'STORE_KEY' } } },
    })
    expect(res.status).toBe(200)
    expect(res.body.data.bindings[0]).toMatchObject({
      type: 'SECRETS_STORE',
      storeId: 'default',
      secretName: 'STORE_KEY',
    })
  })

  it('isolates cross-team/cell references: foreign R2 buckets conflict, foreign workers are missing, same-named foreign resources are shadowed in scope', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    // Another team with a same-named KV namespace, queue, and an R2 bucket.
    const otherTeam = `rtother${fixture.suffix}`
    const otherCell = fixture.cell
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [otherTeam, 'Other'])
    await pool.query(
      `insert into plane_kv_namespaces (namespace_id, physical_id, team_id, cluster_id, title)
       values ($1,$2,$3,$4,'shared-title')`,
      [`ff${id26().slice(0, 24)}`, `ofkv_ff${id26().slice(0, 24)}`, otherTeam, otherCell]
    )
    await pool.query(
      `insert into plane_r2_buckets (bucket_name, bucket_id, team_id, cluster_id)
       values ('foreign-bucket', $1, $2, $3)`,
      [`of-ff${id26().slice(0, 22)}`, otherTeam, otherCell]
    )
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [`${otherTeam}:foreign-worker`, otherTeam, otherCell, 'foreign-worker']
    )

    // A foreign-owned R2 bucket name is a conflict, never a silent bind.
    const r2Conflict = await resolve(fixture.jobId, {
      bindings: { r2: { BUCKET: 'foreign-bucket' } },
    })
    expect(r2Conflict.status).toBe(409)
    expect(r2Conflict.body.error.code).toBe('OF_GIT_RESOURCE_CONFLICT')

    // A service target that exists only in another team is not found.
    const foreignService = await resolve(fixture.jobId, {
      bindings: { service: { SVC: 'foreign-worker' } },
    })
    expect(foreignService.status).toBe(409)
    expect(foreignService.body.error.code).toBe('OF_GIT_RESOURCE_NOT_FOUND')

    // The same KV title in another team does not satisfy the reference; a
    // scoped resource is created instead and the foreign row is untouched.
    const resolved = await resolve(fixture.jobId, { bindings: { kv: { CACHE: 'shared-title' } } })
    expect(resolved.status).toBe(200)
    expect(resolved.body.data.resources.created).toEqual([
      expect.objectContaining({ type: 'KV', name: 'shared-title' }),
    ])
    const rows = (
      await pool.query('select team_id from plane_kv_namespaces where title=$1 order by team_id', [
        'shared-title',
      ])
    ).rows
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.team_id)).toContain(fixture.team)
    expect(rows.map((row) => row.team_id)).toContain(otherTeam)
    const ownId = resolved.body.data.bindings[0].resourceId
    const foreignRow = (
      await pool.query(
        'select namespace_id from plane_kv_namespaces where title=$1 and team_id=$2',
        ['shared-title', otherTeam]
      )
    ).rows[0]
    expect(ownId).not.toBe(foreignRow.namespace_id)
  })

  it('rejects unknown and unsupported binding families closed', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    for (const bindings of [
      { unknownFamily: { X: 'y' } },
      { k2: { STREAM: 'stream' } },
      { pg: { DB: 'tenant' } },
      { hyperdrive: { HD: 'tenant' } },
      { vectorize: { VX: { index_name: 'i' } } },
      { flagship: { FLAGS: 'app' } },
      { assets: { ASSETS: 'x' } },
    ]) {
      const res = await resolve(fixture.jobId, { bindings })
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('OF_GIT_RESOURCE_RESOLUTION_INVALID')
    }
    // Empty unsupported-family objects are tolerated (no behavior to drop).
    const empty = await resolve(fixture.jobId, { bindings: { k2: {} } })
    expect(empty.status).toBe(200)
  })

  it('enforces the 64-binding cap before any per-entry lookup or creation', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')

    // 65 entries whose FIRST entry can never resolve: an id-shaped value
    // fails closed with OF_GIT_RESOURCE_NOT_FOUND rather than creating a
    // lookalike. If translation ran before the cap, that not-found error
    // would surface instead — so the cap error proves the count fired
    // before any per-entry lookup or creation.
    const kv: Record<string, string> = {}
    for (let index = 0; index < 65; index += 1) {
      kv[`NS${index}`] = index === 0 ? 'a'.repeat(26) : `ns-${fixture.suffix}-${index}`
    }
    const overCap = await resolve(fixture.jobId, { bindings: { kv } })
    expect(overCap.status).toBe(400)
    expect(overCap.body.error.code).toBe('OF_GIT_RESOURCE_RESOLUTION_INVALID')
    expect(overCap.body.error.message).toContain('at most 64')

    // Capability-array items count toward the same total: 64 valid object
    // entries plus one loader name are over the cap even though no single
    // family is. The first KV entry again fails closed if reached.
    const mixed = await resolve(fixture.jobId, {
      bindings: {
        kv: Object.fromEntries(
          Array.from({ length: 64 }, (_, index) => [
            `MX${index}`,
            index === 0 ? 'b'.repeat(26) : `mx-${fixture.suffix}-${index}`,
          ])
        ),
        workerLoaders: ['LOADER'],
      },
    })
    expect(mixed.status).toBe(400)
    expect(mixed.body.error.message).toContain('at most 64')

    // Boundary positive control: exactly 64 valid entries resolve.
    const atCap = await resolve(fixture.jobId, {
      bindings: {
        kv: Object.fromEntries(
          Array.from({ length: 64 }, (_, index) => [`OK${index}`, `ok-${fixture.suffix}-${index}`])
        ),
      },
    })
    expect(atCap.status).toBe(200)
    expect(atCap.body.data.bindings).toHaveLength(64)
  })

  it('rejects malformed, ambiguous, or duplicate logical references', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const targetBundle = makeBundle(`shapes-${fixture.suffix}`)
    const serviceTarget = `rs${fixture.suffix}`
    await deployServingWorker(fixture, serviceTarget, targetBundle)

    const cases: Record<string, unknown>[] = [
      // invalid binding names
      { kv: { 'not a name': 'ns' } },
      // non-string kv target
      { kv: { CACHE: 5 } },
      // invalid r2 bucket names never create
      { r2: { BUCKET: 'Invalid_Bucket' } },
      { r2: { BUCKET: 'ab' } },
      // invalid d1/queue names never create
      { d1: { DB: 'Invalid-Db' } },
      { queue: { Q: 'Invalid_Queue' } },
      // duplicate binding names across families
      { kv: { SAME: 'a' }, r2: { SAME: 'bbb-bucket' } },
      // service validation
      { service: { SVC: 'NoSpaces' } },
      { service: { SVC: { service: serviceTarget, entrypoint: 'default' } } },
      { service: { SVC: { service: serviceTarget, entrypoint: 'OfInternal' } } },
      { service: { SVC: { service: serviceTarget, props: null } } },
      { service: { SVC: { service: serviceTarget, props: [1, 2] } } },
      { service: { SVC: { service: serviceTarget, unknown: 1 } } },
      // send-email validation
      { sendEmail: { M: { destinationAddress: 'not-an-email' } } },
      {
        sendEmail: {
          M: {
            destinationAddress: 'a@example.com',
            allowedDestinationAddresses: ['b@example.com'],
          },
        },
      },
      // ratelimit validation
      { ratelimit: { R: { namespaceId: 'x', limit: 1, period: 10 } } },
      { ratelimit: { R: { namespaceId: '1', limit: 0, period: 10 } } },
      { ratelimit: { R: { namespaceId: '1', limit: 1, period: 30 } } },
      // analytics dataset shape
      { analyticsEngine: { AE: 'bad-dataset!' } },
      // queue binding shapes
      { queue: { Q: { queue: 'ok-q', deliveryDelaySeconds: 86401 } } },
      { queue: { Q: { queue: 'ok-q', deliveryDelaySeconds: 1.5 } } },
      { queue: { Q: { queue: 'ok-q', stray: 1 } } },
      // capability array shapes
      { workerLoaders: ['ok', 5] },
      // versionMetadata shape
      { versionMetadata: 5 },
    ]
    for (const bindings of cases) {
      const res = await resolve(fixture.jobId, { bindings })
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('OF_GIT_RESOURCE_RESOLUTION_INVALID')
    }
    // None of the rejected inputs created resources in this fixture's scope.
    expect(
      (
        await pool.query('select count(*)::int as n from plane_kv_namespaces where team_id=$1', [
          fixture.team,
        ])
      ).rows[0].n
    ).toBe(0)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_r2_buckets where team_id=$1', [
          fixture.team,
        ])
      ).rows[0].n
    ).toBe(0)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_queues where team_id=$1', [
          fixture.team,
        ])
      ).rows[0].n
    ).toBe(0)
  })

  it('rejects invalid queue consumer shapes and relationships', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    for (const queueConsumers of [
      [{ queue: 'same-q', deadLetterQueue: 'same-q' }],
      [{ queue: 'dup-q' }, { queue: 'dup-q' }],
      [{ queue: '' }],
      [{ queue: 'ok-q', maxBatchSize: 0 }],
      [{ queue: 'ok-q', maxBatchSize: 101 }],
      [{ queue: 'ok-q', maxBatchTimeoutMs: 1500 }],
      [{ queue: 'ok-q', maxRetries: 101 }],
      [{ queue: 'ok-q', retryDelaySeconds: 86401 }],
      [{ queue: 'ok-q', maxConcurrency: 0 }],
      [{ queue: 'ok-q', unknownKey: 1 }],
    ]) {
      const res = await resolve(fixture.jobId, { queueConsumers })
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('OF_GIT_RESOURCE_RESOLUTION_INVALID')
    }
    // Duplicate detection is post-resolution: a name and its own id collide.
    const first = await resolve(fixture.jobId, { queueConsumers: [{ queue: 'named-q' }] })
    expect(first.status).toBe(200)
    const queueId = first.body.data.queueConsumers[0].queueId
    const colliding = await resolve(fixture.jobId, {
      queueConsumers: [{ queue: 'named-q' }, { queue: queueId }],
    })
    expect(colliding.status).toBe(400)
    expect(colliding.body.error.code).toBe('OF_GIT_RESOURCE_RESOLUTION_INVALID')
  })

  it('enforces tail consumer existence, self-targeting, and uniqueness rules', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const targetBundle = makeBundle(`tails-${fixture.suffix}`)
    const tailTarget = `rx${fixture.suffix}`
    await deployServingWorker(fixture, tailTarget, targetBundle)
    // A worker that exists but has never been deployed is not a serving target.
    await insertSecondWorker(fixture, `rn${fixture.suffix}`)

    const ok = await resolve(fixture.jobId, { tailConsumers: [{ service: tailTarget }] })
    expect(ok.status).toBe(200)
    expect(ok.body.data.tailConsumers).toEqual([`${fixture.team}:${tailTarget}`])

    for (const input of [
      { tailConsumers: [{ service: fixture.worker }] },
      { tailConsumers: [{ service: `rn${fixture.suffix}` }] },
      { tailConsumers: [{ service: 'missing-worker' }] },
      { tailConsumers: [{ service: 'NoSpaces' }] },
      { tailConsumers: [{ service: tailTarget, extra: 1 }] },
      {
        tailConsumers: [{ service: tailTarget }],
        streamingTailConsumers: [{ service: tailTarget }],
      },
      { tailConsumers: [{ service: tailTarget }, { service: tailTarget }] },
    ]) {
      const res = await resolve(fixture.jobId, input)
      expect([400, 409]).toContain(res.status)
    }
  })

  it('fences resolution by job state, runner ownership, lease, and cancellation', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'BUILDING')
    const input = { bindings: { kv: { CACHE: 'fence-ns' } } }

    // BUILDING is too early: resource creation is an externally visible
    // deployment side effect and belongs to the upload/deploy phases.
    const building = await resolve(fixture.jobId, input)
    expect(building.status).toBe(409)
    expect(building.body.error.code).toBe('OF_GIT_DEPLOYMENT_INVALID_STATE')

    await transition(fixture.jobId, 'UPLOADING')
    const wrongRunner = await resolve(fixture.jobId, { ...input, runnerId: 'other-runner' })
    expect(wrongRunner.status).toBe(409)
    expect(wrongRunner.body.error.code).toBe('OF_GIT_DEPLOYMENT_RUNNER_MISMATCH')

    await pool.query(
      `update plane_git_deployments set lease_expires_at=now()-interval '1 second'
        where deployment_id=$1`,
      [fixture.jobId]
    )
    const expired = await resolve(fixture.jobId, input)
    expect(expired.status).toBe(409)
    expect(expired.body.error.code).toBe('OF_GIT_DEPLOYMENT_LEASE_EXPIRED')

    await pool.query(
      `update plane_git_deployments
          set lease_expires_at=now()+interval '10 minutes', cancel_requested_at=now()
        where deployment_id=$1`,
      [fixture.jobId]
    )
    const canceled = await resolve(fixture.jobId, input)
    expect(canceled.status).toBe(409)
    expect(canceled.body.error.code).toBe('OF_GIT_DEPLOYMENT_CANCEL_REQUESTED')

    // Nothing was ever created by the fenced-out calls.
    expect(
      (
        await pool.query('select count(*)::int as n from plane_kv_namespaces where title=$1', [
          'fence-ns',
        ])
      ).rows[0].n
    ).toBe(0)

    // Terminal jobs reject resolution entirely.
    await pool.query(
      `update plane_git_deployments
          set status='CANCELED', error_code='CANCELED', finished_at=now()
        where deployment_id=$1`,
      [fixture.jobId]
    )
    const terminal = await resolve(fixture.jobId, input)
    expect(terminal.status).toBe(409)

    // Resolution is also available during DEPLOYING.
    const second = await createFixture()
    await claimAndAdvance(second.jobId, 'DEPLOYING')
    const deploying = await resolve(second.jobId, input)
    expect(deploying.status).toBe(200)
  })

  it('keeps created resources durable and visible when the deployment later fails a capability gate', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`capability-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)

    // Resolve a queue binding carrying deliveryDelaySeconds, which requires
    // the queueDeliveryDelay capability the cell does not report.
    await pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [
      fixture.cell,
      JSON.stringify({ cron: true, assets: true, queue: true }),
    ])
    const resolved = await resolve(fixture.jobId, {
      bindings: { queue: { DELAYED: { queue: 'delayed-q', deliveryDelaySeconds: 30 } } },
    })
    expect(resolved.status).toBe(200)

    await transition(fixture.jobId, 'DEPLOYING')
    const deployed = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-${fixture.suffix}`, { bindings: resolved.body.data.bindings })
    )
    expect(deployed.status).toBe(409)
    expect(deployed.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')

    // Resource creation is durable and visible even though activation never
    // happened — it is never falsely reported as deployment success either.
    const queueRow = (
      await pool.query('select queue_id, name from plane_queues where name=$1', ['delayed-q'])
    ).rows[0]
    expect(queueRow).toBeTruthy()
    const [worker] = (
      await pool.query('select active_version_id from plane_workers where id=$1', [
        fixture.workerId,
      ])
    ).rows
    expect(worker.active_version_id).toBeNull()
    const [job] = (
      await pool.query(
        'select status, version_id from plane_git_deployments where deployment_id=$1',
        [fixture.jobId]
      )
    ).rows
    expect(job.status).toBe('DEPLOYING')
    expect(job.version_id).toBeNull()
  })

  it('rolls back artifact activation when the signed publication excludes the target worker', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`excluded-target-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)

    // Activate a counterpart that points back at the artifact worker. It is
    // deliberately not published yet: while the artifact worker is inactive
    // that one-sided service edge is unservable. Once artifact activation
    // inserts the reverse edge in the same cell transaction, A↔B is a cycle
    // and compute.desired must exclude the activation's own target.
    const counterpart = `rb${fixture.suffix}`
    await insertSecondWorker(fixture, counterpart)
    await pool.query(
      'insert into plane_bundle_objects (digest, bytes) values ($1,$2) on conflict do nothing',
      [bundle.digest, bundle.bytes.byteLength]
    )
    await bundles.put(bundleKeyFor(bundle.digest), bundle.bytes)
    const counterpartDeploy = await api(
      'POST',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${counterpart}/deploy`,
      {
        ...versionInput(bundle, `vb-${fixture.suffix}`, {
          bindings: [
            {
              type: 'SERVICE',
              name: 'BACK',
              resourceId: fixture.workerId,
              permissionRead: true,
              permissionWrite: true,
            },
          ],
        }),
        activate: true,
        publish: false,
      }
    )
    expect(counterpartDeploy.status).toBe(201)

    const resolved = await resolve(fixture.jobId, {
      bindings: { service: { SVC: counterpart } },
    })
    expect(resolved.status).toBe(200)
    const revisionBefore = Number(
      (
        await pool.query(
          'select coalesce(max(revision),0)::int as n from plane_publications where cell_id=$1',
          [fixture.cell]
        )
      ).rows[0].n
    )
    const cellRevisionBefore = Number(
      (
        await pool.query('select revision::int as n from plane_cells where cluster_id=$1', [
          fixture.cell,
        ])
      ).rows[0].n
    )
    await transition(fixture.jobId, 'DEPLOYING')
    const deployed = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-${fixture.suffix}`, { bindings: resolved.body.data.bindings })
    )
    expect(deployed.status).toBe(409)
    expect(deployed.body.error.code).toBe('OF_PUBLICATION_TARGET_EXCLUDED')
    expect(deployed.body.error.message).toContain('service bindings form a cycle')

    // The exclusion is detected before commit, so activation, version
    // admission, publication, revision allocation, and the job fence all roll
    // back together rather than recording a successful unserved deploy.
    const [worker] = (
      await pool.query('select active_version_id from plane_workers where id=$1', [
        fixture.workerId,
      ])
    ).rows
    expect(worker.active_version_id).toBeNull()
    expect(
      (
        await pool.query('select count(*)::int as n from plane_versions where worker_id=$1', [
          fixture.workerId,
        ])
      ).rows[0].n
    ).toBe(0)
    const revisionAfter = Number(
      (
        await pool.query(
          'select coalesce(max(revision),0)::int as n from plane_publications where cell_id=$1',
          [fixture.cell]
        )
      ).rows[0].n
    )
    expect(revisionAfter).toBe(revisionBefore)
    const cellRevisionAfter = Number(
      (
        await pool.query('select revision::int as n from plane_cells where cluster_id=$1', [
          fixture.cell,
        ])
      ).rows[0].n
    )
    expect(cellRevisionAfter).toBe(cellRevisionBefore)
    const [job] = (
      await pool.query(
        'select status, version_id, plane_revision from plane_git_deployments where deployment_id=$1',
        [fixture.jobId]
      )
    ).rows
    expect(job).toMatchObject({ status: 'DEPLOYING', version_id: null, plane_revision: null })
  })

  it('rejects deploy atomically when a resolved resource is deleted before activation', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`deleted-resource-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    const resolved = await resolve(fixture.jobId, {
      bindings: { kv: { CACHE: 'deleted-cache' } },
    })
    expect(resolved.status).toBe(200)
    const cache = resolved.body.data.bindings.find(
      (binding: any) => binding.type === 'KV' && binding.name === 'CACHE'
    )
    expect(cache.resourceId).toMatch(/^[a-z0-9]{26}$/)

    await transition(fixture.jobId, 'DEPLOYING')
    // Resolution and activation can be minutes apart. Simulate an operator
    // deleting the namespace after resolution but before activation commits.
    await pool.query('delete from plane_kv_namespaces where namespace_id=$1', [cache.resourceId])
    const deployed = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-${fixture.suffix}`, { bindings: resolved.body.data.bindings })
    )
    expect(deployed.status).toBe(409)
    expect(deployed.body.error.code).toBe('OF_GIT_ARTIFACT_RESOURCE_MISSING')
    expect(deployed.body.error.message).toContain('KV namespace')
    expect(deployed.body.error.message).toContain('CACHE')

    const [worker] = (
      await pool.query('select active_version_id from plane_workers where id=$1', [
        fixture.workerId,
      ])
    ).rows
    expect(worker.active_version_id).toBeNull()
    expect(
      (
        await pool.query('select count(*)::int as n from plane_versions where worker_id=$1', [
          fixture.workerId,
        ])
      ).rows[0].n
    ).toBe(0)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_publications where cell_id=$1', [
          fixture.cell,
        ])
      ).rows[0].n
    ).toBe(0)
    const [job] = (
      await pool.query(
        'select status, version_id, plane_revision from plane_git_deployments where deployment_id=$1',
        [fixture.jobId]
      )
    ).rows
    expect(job).toMatchObject({ status: 'DEPLOYING', version_id: null, plane_revision: null })
  })

  it('keeps the KV tombstone error ahead of the artifact missing-resource closure', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`retired-kv-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    const resolved = await resolve(fixture.jobId, {
      bindings: { kv: { CACHE: 'retired-cache' } },
    })
    expect(resolved.status).toBe(200)
    const cache = resolved.body.data.bindings.find((binding: any) => binding.type === 'KV')
    await transition(fixture.jobId, 'DEPLOYING')
    await completeStoragePurge(
      fixture.cell,
      await api('DELETE', `/api/v1/cells/${fixture.cell}/kv/namespaces/${cache.resourceId}`)
    )

    const deployed = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-${fixture.suffix}`, { bindings: resolved.body.data.bindings })
    )
    expect(deployed.status).toBe(409)
    expect(deployed.body.error.message).toBe('KV namespace no longer exists')
    expect(deployed.body.error.code).not.toBe('OF_GIT_ARTIFACT_RESOURCE_MISSING')
  })

  it('keeps the R2 tombstone error ahead of the artifact missing-resource closure', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`retired-r2-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    const bucketName = `retired-bucket-${fixture.suffix}`
    const resolved = await resolve(fixture.jobId, {
      bindings: { r2: { BUCKET: bucketName } },
    })
    expect(resolved.status).toBe(200)
    await transition(fixture.jobId, 'DEPLOYING')
    await completeStoragePurge(
      fixture.cell,
      await api('DELETE', `/api/v1/cells/${fixture.cell}/r2/buckets/${bucketName}`)
    )

    const deployed = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-${fixture.suffix}`, { bindings: resolved.body.data.bindings })
    )
    expect(deployed.status).toBe(409)
    expect(deployed.body.error.message).toBe('R2 bucket no longer exists')
    expect(deployed.body.error.code).not.toBe('OF_GIT_ARTIFACT_RESOURCE_MISSING')
  })

  it('keeps generic admission errors ahead of the artifact closure for other resource types', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`unresolved-d1-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')

    const deployed = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-${fixture.suffix}`, {
        bindings: [{ name: 'DB', type: 'D1', resourceId: id26() }],
      })
    )
    expect(deployed.status).toBe(400)
    expect(deployed.body.error.message).toBe('D1 database is not declared')
  })

  it('rejects quota values outside the version schema at the deploy boundary after resolution', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`quota-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    const resolved = await resolve(fixture.jobId, { bindings: { kv: { CACHE: 'quota-ns' } } })
    expect(resolved.status).toBe(200)
    await transition(fixture.jobId, 'DEPLOYING')
    const deployed = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-${fixture.suffix}`, {
        bindings: resolved.body.data.bindings,
        quotas: { cpuMs: 300001, memoryMb: 128, subrequests: 50, outboundConnections: 10 },
      })
    )
    expect(deployed.status).toBe(400)
    const [worker] = (
      await pool.query('select active_version_id from plane_workers where id=$1', [
        fixture.workerId,
      ])
    ).rows
    expect(worker.active_version_id).toBeNull()
  })

  it('deploys end to end using logical artifact bindings resolved verbatim', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`e2e-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    const targetBundle = makeBundle(`e2e-target-${fixture.suffix}`)
    const serviceTarget = `rs${fixture.suffix}`
    const tailTarget = `rx${fixture.suffix}`
    await deployServingWorker(fixture, serviceTarget, targetBundle)
    await deployServingWorker(fixture, tailTarget, targetBundle)

    // The runner resolves the artifact's exact logical deployment metadata.
    const logical = {
      bindings: {
        kv: { CACHE: 'e2e-cache' },
        r2: { BUCKET: 'e2e-bucket' },
        d1: { DB: 'e2e-db' },
        queue: { OUTBOX: { queue: 'e2e-outbox', deliveryDelaySeconds: 5 } },
        service: { SVC: { service: serviceTarget, props: { enabled: true } } },
        analyticsEngine: { AE: 'e2e_dataset' },
      },
      queueConsumers: [{ queue: 'e2e-outbox', maxBatchSize: 5 }],
      tailConsumers: [{ service: tailTarget }],
      streamingTailConsumers: [],
    }
    const resolved = await resolve(fixture.jobId, logical)
    expect(resolved.status).toBe(200)

    await transition(fixture.jobId, 'DEPLOYING')
    const versionId = `v-${fixture.suffix}`
    const deployed = await deploy(
      fixture.jobId,
      deployBody(bundle, versionId, {
        bindings: resolved.body.data.bindings,
        queueConsumers: resolved.body.data.queueConsumers,
        tailConsumers: resolved.body.data.tailConsumers,
        streamingTailConsumers: resolved.body.data.streamingTailConsumers,
      })
    )
    expect(deployed.status).toBe(201)
    expect(deployed.body.data.activated).toBe(true)

    const [version] = (
      await pool.query('select row from plane_versions where version_id=$1', [versionId])
    ).rows as any[]
    const storedBindings = version.row.bindings as any[]
    // The stored activation input carries the resolved resources, sorted.
    expect(storedBindings.map((b) => b.name)).toEqual([
      'AE',
      'BUCKET',
      'CACHE',
      'DB',
      'OUTBOX',
      'SVC',
    ])
    const kvRow = (
      await pool.query(
        'select namespace_id from plane_kv_namespaces where title=$1 and team_id=$2',
        ['e2e-cache', fixture.team]
      )
    ).rows[0]
    const d1Row = (
      await pool.query('select database_id from plane_d1_databases where name=$1 and team_id=$2', [
        'e2e-db',
        fixture.team,
      ])
    ).rows[0]
    expect(storedBindings.find((b) => b.name === 'CACHE')).toMatchObject({
      type: 'KV',
      resourceId: kvRow.namespace_id,
    })
    expect(storedBindings.find((b) => b.name === 'BUCKET')).toMatchObject({
      type: 'R2',
      resourceId: 'e2e-bucket',
    })
    expect(storedBindings.find((b) => b.name === 'DB')).toMatchObject({
      type: 'D1',
      resourceId: d1Row.database_id,
    })
    expect(storedBindings.find((b) => b.name === 'SVC')).toMatchObject({
      type: 'SERVICE',
      resourceId: `${fixture.team}:${serviceTarget}`,
      props: '{"enabled":true}',
    })
    const storedConsumers = version.row.queueConsumers as any[]
    expect(storedConsumers).toHaveLength(1)
    expect(storedConsumers[0].queueName).toBe('e2e-outbox')
    expect(version.row.tailConsumers).toEqual([`${fixture.team}:${tailTarget}`])

    // The worker is active and the publication is signed for the revision.
    const [worker] = (
      await pool.query('select active_version_id from plane_workers where id=$1', [
        fixture.workerId,
      ])
    ).rows
    expect(worker.active_version_id).toBe(versionId)
    const complete = await api('POST', `/api/internal/git-deploy/jobs/${fixture.jobId}/complete`, {
      runnerId: RUNNER_ID,
      versionId,
      artifactDigest: String(deployed.body.data.artifactDigest),
      planeRevision: deployed.body.data.planeRevision,
    })
    expect(complete.status).toBe(200)
    expect(complete.body.data.job.status).toBe('SUCCEEDED')
  })

  it('requires runner auth and rejects malformed resolution envelopes', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const path = `/api/internal/git-deploy/jobs/${fixture.jobId}/resources/resolve`
    const unauthenticated = await api(
      'POST',
      path,
      {
        runnerId: RUNNER_ID,
        bindings: {},
        queueConsumers: [],
        tailConsumers: [],
        streamingTailConsumers: [],
      },
      { 'content-type': 'application/json' }
    )
    expect(unauthenticated.status).toBe(401)

    const adminTokenRejected = await api(
      'POST',
      path,
      {
        runnerId: RUNNER_ID,
        bindings: {},
        queueConsumers: [],
        tailConsumers: [],
        streamingTailConsumers: [],
      },
      { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
    )
    expect(adminTokenRejected.status).toBe(401)

    const missingKeys = await api('POST', path, { runnerId: RUNNER_ID })
    expect(missingKeys.status).toBe(400)
    const unknownKeys = await api('POST', path, {
      runnerId: RUNNER_ID,
      bindings: {},
      queueConsumers: [],
      tailConsumers: [],
      streamingTailConsumers: [],
      extra: true,
    })
    expect(unknownKeys.status).toBe(400)
    const arrayBindings = await api('POST', path, {
      runnerId: RUNNER_ID,
      bindings: [],
      queueConsumers: [],
      tailConsumers: [],
      streamingTailConsumers: [],
    })
    expect(arrayBindings.status).toBe(400)
  })
})
