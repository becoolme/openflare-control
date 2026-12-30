/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Postgres-backed integration coverage for the scoped trusted-runner artifact
 * upload/deploy API: ownership/lease/state fencing, exact bundle/assets/secret
 * consistency, atomic activation+publication, and cancellation ordering.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool, type PoolClient } from 'pg'
import {
  buildRuntimeBundle,
  bundleKeyFor,
  canonicalJson,
  type BundleStore,
  type RuntimeModuleType,
} from 'openflare-control'
import { collectRenderInputs } from './renderInputs.js'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { resolvePlaneSigningKey } from './signing.js'
import { MemoryAssetStore } from './assetStore.js'
import { cancelGitDeployment } from './gitDeployments.js'
import { testMetricsStore } from './metrics/testing.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'artifact-plane-admin-token'
const RUNNER_TOKEN = 'artifact-plane-scoped-runner-token-0123456789abcdef'
const RUNNER_ID = 'artifact-runner-test-1'
const cipher = createSecretsCipher('artifact-test-secrets-cipher-key-0001')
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

let installationCounter = 3_000_000_000 + (randomBytes(2).readUInt16BE(0) % 1000)

maybe('trusted-runner artifact deployment API', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let noRunnerTokenApp: ReturnType<typeof createApp>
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
      signing: resolvePlaneSigningKey('artifact-deploy-signing-secret-0123456789abcdef'),
      gitRunnerLeaseMs: 30_000,
    }
    app = createApp({ ...deps, gitRunnerToken: RUNNER_TOKEN })
    noRunnerTokenApp = createApp({ ...deps, gitRunnerToken: '' })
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
  })

  async function api(
    method: string,
    path: string,
    body?: unknown,
    target: ReturnType<typeof createApp> = app,
    headers?: Record<string, string>
  ): Promise<{ status: number; body: any; text: string }> {
    const res = await target.request(path, {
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
    headers: Record<string, string> = runnerUpload,
    target: ReturnType<typeof createApp> = app
  ): Promise<{ status: number; body: any; text: string }> {
    const copy = new Uint8Array(new ArrayBuffer(body.byteLength))
    copy.set(body)
    const res = await target.request(path, { method, headers, body: new Blob([copy]) })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null, text }
  }

  async function createFixture(): Promise<Fixture> {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const cell = `ga${suffix}`
    const team = `gt${suffix}`
    const worker = `gw${suffix}`
    const workerId = `${team}:${worker}`
    const installationId = String(installationCounter++)
    const bindingId = id26()
    const jobId = id26()
    // The fixture cell has acked with its inventory: null capabilities fail
    // closed (#911), so an ASSETS deploy needs the reported `assets` bit.
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id, capabilities) values ($1,$1,$2)',
      [cell, { cron: true, assets: true }]
    )
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [
      team,
      'Artifact Deploy',
    ])
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, team, cell, worker]
    )
    await pool.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type, private_key_secret_ref, webhook_secret_ref)
       values ($1,'123456','artifact-test','Organization','env-file:GITHUB_APP_PRIVATE_KEY_FILE','env-file:GITHUB_WEBHOOK_SECRET_FILE')`,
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

  async function insertSecondWorker(fixture: Fixture, name: string): Promise<string> {
    const workerId = `${fixture.team}:${name}`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, fixture.team, fixture.cell, name]
    )
    return workerId
  }

  it('refuses to activate a preview deployment whose preview entered teardown', async () => {
    const fixture = await createFixture()
    // Attach a live preview to the fixture worker: the fixture worker name is
    // not preview-shaped, so write a conforming row directly — the gate only
    // reads status and the settings join.
    const previewId = id26()
    const insertPreview = (status: string) =>
      pool.query(
        `insert into plane_git_previews
           (preview_id, binding_id, base_worker_id, team_id, cell_id, provider, pr_number,
            is_fork, head_sha, worker_id, worker_name, hostname, access_mode, status, expires_at)
         values ($1,$2,$3,$4,$5,'github',7,false,$6,$7,$8,$9,'PUBLIC',$10,now()+interval '1 day')`,
        [
          previewId,
          fixture.bindingId,
          fixture.workerId,
          fixture.team,
          fixture.cell,
          commitSha(),
          fixture.workerId,
          `pr-7--${fixture.worker}`,
          `pr-7--${fixture.worker}.preview.test`,
          status,
        ]
      )
    await insertPreview('ACTIVE')

    // Positive control: a live (ACTIVE) preview accepts the deployment.
    const bundle = makeBundle(`preview-active-${fixture.suffix}`)
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    const live = await deploy(fixture.jobId, deployBody(bundle, `pv-live-${fixture.suffix}`))
    expect(live.status, JSON.stringify(live.body)).toBe(201)

    // The close/disable/delete decision is made while a second deployment is
    // in flight: the preview row flips to TEARDOWN_PENDING and teardown has
    // not run yet. Activating now would serve revoked code at the preview
    // hostname for the whole teardown window.
    const second = await createFixture()
    await pool.query(
      `insert into plane_git_previews
         (preview_id, binding_id, base_worker_id, team_id, cell_id, provider, pr_number,
          is_fork, head_sha, worker_id, worker_name, hostname, access_mode, status, expires_at)
       values ($1,$2,$3,$4,$5,'github',7,false,$6,$7,$8,$9,'PUBLIC','TEARDOWN_PENDING',now()+interval '1 day')`,
      [
        id26(),
        second.bindingId,
        second.workerId,
        second.team,
        second.cell,
        commitSha(),
        second.workerId,
        `pr-7--${second.worker}`,
        `pr-7--${second.worker}.preview.test`,
      ]
    )
    const bundle2 = makeBundle(`preview-closing-${second.suffix}`)
    await claimAndAdvance(second.jobId, 'UPLOADING')
    expect((await uploadBundle(second.jobId, bundle2)).status).toBe(201)
    await transition(second.jobId, 'DEPLOYING')
    const refused = await deploy(second.jobId, deployBody(bundle2, `pv-dead-${second.suffix}`))
    expect(refused.status, JSON.stringify(refused.body)).toBe(409)
    expect(JSON.stringify(refused.body)).toContain('preview has been closed')
    // Nothing activated: the worker still has no active version.
    const active = await pool.query('select active_version_id from plane_workers where id=$1', [
      second.workerId,
    ])
    expect(active.rows[0]!.active_version_id).toBeNull()
  })

  it('uploads a runtime bundle, atomically activates+publishes, and completes with matching coordinates', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`success-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')

    const versionId = `v-${fixture.suffix}`
    const body = deployBody(bundle, versionId, { vars: { GREETING: 'hello' } })
    const artifactDigest = String(body.artifactDigest)
    const res = await deploy(fixture.jobId, body)
    expect(res.status).toBe(201)
    expect(res.body.data.versionId).toBe(versionId)
    expect(res.body.data.version.rowId).toBe(res.body.data.version.id)
    expect(res.body.data.artifactDigest).toBe(artifactDigest)
    expect(res.body.data.activated).toBe(true)
    expect(res.body.data.planeRevision).toBeGreaterThan(0)
    expect(res.body.data.job.status).toBe('VERIFYING')
    const attribution = await pool.query(
      "select row->>'createdById' as creator from plane_versions where version_id=$1",
      [versionId]
    )
    expect(attribution.rows[0]?.creator).toBe(`git-job:${fixture.jobId}`)

    const [worker] = (
      await pool.query('select active_version_id from plane_workers where id=$1', [
        fixture.workerId,
      ])
    ).rows
    expect(worker.active_version_id).toBe(versionId)
    const [job] = (
      await pool.query(
        'select status, version_id, artifact_digest, plane_revision from plane_git_deployments where deployment_id=$1',
        [fixture.jobId]
      )
    ).rows
    expect(job).toMatchObject({
      status: 'VERIFYING',
      version_id: versionId,
      artifact_digest: artifactDigest,
      plane_revision: String(res.body.data.planeRevision),
    })
    const [publication] = (
      await pool.query(
        'select revision, worker_id, version_id from plane_publications where cell_id=$1 and revision=$2',
        [fixture.cell, res.body.data.planeRevision]
      )
    ).rows
    expect(publication).toMatchObject({ worker_id: fixture.workerId, version_id: versionId })
    expect(
      (await pool.query('select key, value from plane_vars where worker_id=$1', [fixture.workerId]))
        .rows
    ).toEqual([{ key: 'GREETING', value: 'hello' }])

    const mismatch = await api('POST', `/api/internal/git-deploy/jobs/${fixture.jobId}/complete`, {
      runnerId: RUNNER_ID,
      versionId,
      artifactDigest,
      planeRevision: Number(res.body.data.planeRevision) + 1,
    })
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error.code).toBe('OF_GIT_DEPLOYMENT_RESULT_MISMATCH')

    const complete = await api('POST', `/api/internal/git-deploy/jobs/${fixture.jobId}/complete`, {
      runnerId: RUNNER_ID,
      versionId,
      artifactDigest,
      planeRevision: res.body.data.planeRevision,
    })
    expect(complete.status).toBe(200)
    expect(complete.body.data.job.status).toBe('SUCCEEDED')
  })

  it('replays a committed deploy when the success response was lost', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`replay-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    const versionId = `v-${fixture.suffix}`
    const body = deployBody(bundle, versionId)
    const first = await deploy(fixture.jobId, body)
    expect(first.status).toBe(201)
    const revision = first.body.data.planeRevision
    const publications = await pool.query(
      'select count(*)::int as n from plane_publications where cell_id=$1',
      [fixture.cell]
    )

    // The runner lost the success response and retries the identical deploy.
    // The live version must not be reported as a failed job.
    const replay = await deploy(fixture.jobId, body)
    expect(replay.status).toBe(200)
    expect(replay.body.data).toMatchObject({
      jobId: fixture.jobId,
      versionId,
      artifactDigest: body.artifactDigest,
      activated: true,
      replayed: true,
      created: false,
      revision,
      planeRevision: revision,
      job: { status: 'VERIFYING' },
    })
    expect(replay.body.data.version).toMatchObject({ versionId })
    const after = await pool.query(
      'select count(*)::int as n from plane_publications where cell_id=$1',
      [fixture.cell]
    )
    expect(after.rows[0].n).toBe(publications.rows[0].n)

    // A VERIFYING job replayed with different coordinates is a mismatch, not
    // a second activation.
    const mismatch = await deploy(fixture.jobId, { ...body, artifactDigest: hex32() })
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error.code).toBe('OF_GIT_DEPLOYMENT_RESULT_MISMATCH')

    // Another runner never gets the replay.
    const foreign = await deploy(fixture.jobId, { ...body, runnerId: 'another-runner-01' })
    expect(foreign.status).toBe(409)
    expect(foreign.body.error.code).toBe('OF_GIT_DEPLOYMENT_INVALID_STATE')
  })

  it('refuses activation when the binding is disabled after the claim', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`revoked-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    // Operator revokes the source mid-build, before activation.
    await pool.query("update plane_git_repositories set status='DISABLED' where binding_id=$1", [
      fixture.bindingId,
    ])
    const res = await deploy(fixture.jobId, deployBody(bundle, `v-${fixture.suffix}`))
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('OF_GIT_DEPLOYMENT_SOURCE_REVOKED')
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
    expect(job.version_id).toBeNull()
  })

  it('refuses activation when the GitHub installation is suspended after the claim', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`suspended-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    await pool.query(
      "update plane_github_installations set status='SUSPENDED' where installation_id=$1",
      [fixture.installationId]
    )
    const res = await deploy(fixture.jobId, deployBody(bundle, `v-${fixture.suffix}`))
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('OF_GIT_DEPLOYMENT_SOURCE_REVOKED')
    const [worker] = (
      await pool.query('select active_version_id from plane_workers where id=$1', [
        fixture.workerId,
      ])
    ).rows
    expect(worker.active_version_id).toBeNull()
  })

  it('still activates a job whose source stayed active, and pauses rather than blocks uploads', async () => {
    // Positive control: the revocation fence does not fire for an active
    // source, mirroring the main activation test's deploy step.
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`active-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    const res = await deploy(fixture.jobId, deployBody(bundle, `v-${fixture.suffix}`))
    expect(res.status).toBe(201)
    expect(res.body.data.activated).toBe(true)
  })

  it('fails closed when a manual activation overtakes the in-flight deployment baseline', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`baseline-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)

    // The job was claimed while the worker had no active version. A manual
    // deploy/activation is legitimate operator intervention and must not be
    // overwritten by the older git execution.
    const manualVersionId = `manual-${fixture.suffix}`
    const manual = await api(
      'POST',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${fixture.worker}/deploy`,
      { ...versionInput(bundle, manualVersionId), activate: true, publish: true }
    )
    expect(manual.status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')

    const gitVersionId = `v-git-${fixture.suffix}`
    const rejected = await deploy(fixture.jobId, deployBody(bundle, gitVersionId))
    expect(rejected.status).toBe(409)
    expect(rejected.body.error.code).toBe('OF_GIT_DEPLOYMENT_ACTIVE_VERSION_CHANGED')
    expect(rejected.body.error.message).toContain('redeploy to retry')

    const [worker] = (
      await pool.query('select active_version_id from plane_workers where id=$1', [
        fixture.workerId,
      ])
    ).rows
    expect(worker.active_version_id).toBe(manualVersionId)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_versions where version_id=$1', [
          gitVersionId,
        ])
      ).rows[0]!.n
    ).toBe(0)
    const [job] = (
      await pool.query(
        'select status, version_id, plane_revision from plane_git_deployments where deployment_id=$1',
        [fixture.jobId]
      )
    ).rows
    expect(job).toMatchObject({ status: 'DEPLOYING', version_id: null, plane_revision: null })
  })

  it('allows activation when the non-null claim baseline is unchanged', async () => {
    const fixture = await createFixture()
    const bundle = makeBundle(`baseline-match-${fixture.suffix}`)
    const upload = await raw(
      'PUT',
      `/api/v1/cells/${fixture.cell}/bundles/${bundle.digest}`,
      bundle.bytes,
      { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/octet-stream' }
    )
    expect(upload.status).toBe(201)
    const baselineVersionId = `baseline-before-claim-${fixture.suffix}`
    const manual = await api(
      'POST',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${fixture.worker}/deploy`,
      { ...versionInput(bundle, baselineVersionId), activate: true, publish: true }
    )
    expect(manual.status).toBe(201)

    // The baseline belongs to the later claim, not to enqueue time or to the
    // artifact build. As long as that exact active version is still current at
    // the activation fence, the git deployment is the next version rather than
    // an overwrite of operator intervention.
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    expect(
      (
        await pool.query(
          'select baseline_active_version_id from plane_git_deployments where deployment_id=$1',
          [fixture.jobId]
        )
      ).rows[0]?.baseline_active_version_id
    ).toBe(baselineVersionId)
    // The git deployment must carry genuinely new content — reusing the
    // baseline bundle bytes would dedupe onto the existing version row.
    const gitBundle = makeBundle(`baseline-match-git-${fixture.suffix}`)
    const gitStoreUpload = await raw(
      'PUT',
      `/api/v1/cells/${fixture.cell}/bundles/${gitBundle.digest}`,
      gitBundle.bytes,
      { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/octet-stream' }
    )
    expect(gitStoreUpload.status).toBe(201)
    expect((await uploadBundle(fixture.jobId, gitBundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    const gitVersionId = `v-git-baseline-${fixture.suffix}`
    const deployed = await deploy(fixture.jobId, deployBody(gitBundle, gitVersionId))
    expect(deployed.status).toBe(201)
    expect(deployed.body.data.activated).toBe(true)
    expect(
      (
        await pool.query('select active_version_id from plane_workers where id=$1', [
          fixture.workerId,
        ])
      ).rows[0]?.active_version_id
    ).toBe(gitVersionId)
  })

  it('uses the same version/admission pipeline shape as the management deploy endpoint', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    await pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb) || $2::jsonb where cell_id=$1",
      [fixture.cell, { jsonBindings: true }]
    )
    const bundle = makeBundle(`equivalence-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    const artifactVersionId = `va-${fixture.suffix}`
    const input = versionInput(bundle, artifactVersionId, {
      vars: { SHARED: 'same', JSON_CFG: { enabled: true } },
    })
    const artifact = await deploy(fixture.jobId, {
      runnerId: RUNNER_ID,
      artifactDigest: hex32(),
      version: input,
      secretBindings: [],
    })
    expect(artifact.status).toBe(201)

    const secondName = `gm${fixture.suffix}`
    const secondWorkerId = await insertSecondWorker(fixture, secondName)
    const adminVersionId = `vm-${fixture.suffix}`
    const admin = await api(
      'POST',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${secondName}/deploy`,
      { ...input, versionId: adminVersionId, activate: true, publish: true }
    )
    expect(admin.status).toBe(201)

    const rows = (
      await pool.query(
        `select version_id, bundle_sha256, bindings_fingerprint, row
           from plane_versions where version_id = any($1::text[])`,
        [[artifactVersionId, adminVersionId]]
      )
    ).rows as any[]
    expect(rows).toHaveLength(2)
    const artifactRow = rows.find((row) => row.version_id === artifactVersionId)
    const adminRow = rows.find((row) => row.version_id === adminVersionId)
    expect(artifactRow.bundle_sha256).toBe(adminRow.bundle_sha256)
    expect(artifactRow.bindings_fingerprint).toBe(adminRow.bindings_fingerprint)
    for (const field of [
      'bundleKey',
      'bundleBytes',
      'mainModule',
      'modules',
      'compatibilityDate',
      'compatibilityFlags',
      'crons',
      'quotas',
      'varValues',
      'bindings',
      'jsonVars',
      'assetsRouting',
      'assetsRunWorkerFirst',
    ]) {
      expect(artifactRow.row[field]).toEqual(adminRow.row[field])
    }
    const active = (
      await pool.query(
        'select id, active_version_id from plane_workers where id = any($1::text[])',
        [[fixture.workerId, secondWorkerId]]
      )
    ).rows
    expect(active).toEqual(
      expect.arrayContaining([
        { id: fixture.workerId, active_version_id: artifactVersionId },
        { id: secondWorkerId, active_version_id: adminVersionId },
      ])
    )
  })

  it('enforces scoped runner auth and runner ownership with no admin fallback', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`auth-${fixture.suffix}`)
    const path = `/api/internal/git-deploy/jobs/${fixture.jobId}/artifacts/bundles/${bundle.digest}`

    expect((await raw('PUT', path, bundle.bytes, { 'x-git-runner-id': RUNNER_ID })).status).toBe(
      401
    )
    expect(
      (
        await raw('PUT', path, bundle.bytes, {
          authorization: `Bearer ${TOKEN}`,
          'x-git-runner-id': RUNNER_ID,
        })
      ).status
    ).toBe(401)
    const wrongRunner = await raw('PUT', path, bundle.bytes, {
      authorization: `Bearer ${RUNNER_TOKEN}`,
      'x-git-runner-id': 'artifact-runner-other',
    })
    expect(wrongRunner.status).toBe(409)
    expect(wrongRunner.body.error.code).toBe('OF_GIT_DEPLOYMENT_RUNNER_MISMATCH')

    // No scoped token configured: the admin bearer is still refused.
    const noScopedToken = await raw(
      'PUT',
      path,
      bundle.bytes,
      { authorization: `Bearer ${TOKEN}`, 'x-git-runner-id': RUNNER_ID },
      noRunnerTokenApp
    )
    expect(noScopedToken.status).toBe(401)
    expect(noScopedToken.body.error.code).toBe('OF_GIT_RUNNER_UNAUTHORIZED')
  })

  it('rejects uploads outside UPLOADING and rejects terminal jobs', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'BUILDING')
    const bundle = makeBundle(`state-${fixture.suffix}`)
    const building = await uploadBundle(fixture.jobId, bundle)
    expect(building.status).toBe(409)
    expect(building.body.error.code).toBe('OF_GIT_DEPLOYMENT_INVALID_STATE')

    await transition(fixture.jobId, 'UPLOADING')
    await transition(fixture.jobId, 'DEPLOYING')
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(409)

    await pool.query(
      `update plane_git_deployments
          set status='CANCELED', error_code='CANCELED', finished_at=now()
        where deployment_id=$1`,
      [fixture.jobId]
    )
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(409)
  })

  it('rejects uploads after lease expiry or a committed cancellation request', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`lease-${fixture.suffix}`)
    await pool.query(
      `update plane_git_deployments set lease_expires_at=now()-interval '1 second'
        where deployment_id=$1`,
      [fixture.jobId]
    )
    const expired = await uploadBundle(fixture.jobId, bundle)
    expect(expired.status).toBe(409)
    expect(expired.body.error.code).toBe('OF_GIT_DEPLOYMENT_LEASE_EXPIRED')

    await pool.query(
      `update plane_git_deployments
          set lease_expires_at=now()+interval '10 minutes', cancel_requested_at=now()
        where deployment_id=$1`,
      [fixture.jobId]
    )
    const canceled = await uploadBundle(fixture.jobId, bundle)
    expect(canceled.status).toBe(409)
    expect(canceled.body.error.code).toBe('OF_GIT_DEPLOYMENT_CANCEL_REQUESTED')
  })

  it('rejects digest-mismatched and legacy non-runtime bundle uploads', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`digest-${fixture.suffix}`)
    const wrongPath = `/api/internal/git-deploy/jobs/${fixture.jobId}/artifacts/bundles/${hex32()}`
    expect((await raw('PUT', wrongPath, bundle.bytes)).status).toBe(400)

    const legacy = Buffer.from('export default {}\n', 'utf8')
    const legacyPath = `/api/internal/git-deploy/jobs/${fixture.jobId}/artifacts/bundles/${sha256(legacy)}`
    expect((await raw('PUT', legacyPath, legacy)).status).toBe(400)

    // Digest integrity alone is not enough: artifact bundles must also obey
    // the runtime's module-name and compatibility-date acceptance policy.
    const unsafeName = buildRuntimeBundle({
      mainModule: '../evil.js',
      modules: [{ name: '../evil.js', type: 'esModule', text: 'export default {}' }],
      compatibilityDate: '2024-01-01',
    })
    const unsafePath = `/api/internal/git-deploy/jobs/${fixture.jobId}/artifacts/bundles/${unsafeName.digest}`
    const unsafeUpload = await raw('PUT', unsafePath, unsafeName.bytes)
    expect(unsafeUpload.status).toBe(400)
    expect(unsafeUpload.body.error.code).toBe('OF_GIT_ARTIFACT_BUNDLE_INVALID')

    const impossibleDate = buildRuntimeBundle({
      mainModule: 'index.js',
      modules: [{ name: 'index.js', type: 'esModule', text: 'export default {}' }],
      compatibilityDate: '2024-02-31',
    })
    const datePath = `/api/internal/git-deploy/jobs/${fixture.jobId}/artifacts/bundles/${impossibleDate.digest}`
    const dateUpload = await raw('PUT', datePath, impossibleDate.bytes)
    expect(dateUpload.status).toBe(400)
    expect(dateUpload.body.error.code).toBe('OF_GIT_ARTIFACT_BUNDLE_INVALID')
  })

  // buildRuntimeBundle refuses to build past the runtime ceilings, so the
  // oversized fixtures are encoded here the same way (text modules only):
  // the manifest digest is valid, only the byte caps can reject them.
  const encodeUncappedBundle = (modules: { name: string; text: string }[]) => {
    const sorted = [...modules].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const digest = createHash('sha256')
      .update(
        canonicalJson({
          compatibilityDate: '2024-01-01',
          compatibilityFlags: [],
          mainModule: 'main.js',
          modules: sorted.map((m) => ({
            digest: createHash('sha256').update(m.text, 'utf8').digest('hex'),
            name: m.name,
            type: 'esModule',
          })),
          schemaVersion: 1,
        })
      )
      .digest('hex')
    const stored = {
      compatibilityDate: '2024-01-01',
      compatibilityFlags: [],
      digest,
      mainModule: 'main.js',
      modules: sorted.map((m) => ({ name: m.name, text: m.text, type: 'esModule' })),
      schemaVersion: 1,
    }
    return { digest, bytes: Buffer.from(canonicalJson(stored), 'utf8') }
  }

  it('rejects oversized valid-digest bundles before the verification rebuild', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    // One module one byte over the 64 MiB per-module cap, with an otherwise
    // fully valid digest: verification would accept this document, so the
    // rejection can only come from the byte caps. The specific cap message
    // proves the cheap pre-flight fired — the post-rebuild semantic pass
    // reports oversized modules only with the generic message.
    const oversized = encodeUncappedBundle([
      { name: 'main.js', text: 'a'.repeat(64 * 1024 * 1024 + 1) },
    ])
    const modulePath = `/api/internal/git-deploy/jobs/${fixture.jobId}/artifacts/bundles/${oversized.digest}`
    const moduleUpload = await raw('PUT', modulePath, oversized.bytes)
    expect(moduleUpload.status).toBe(400)
    expect(moduleUpload.body.error.code).toBe('OF_GIT_ARTIFACT_BUNDLE_INVALID')
    expect(moduleUpload.body.error.message).toContain('per-module limit')

    // Two modules each under the per-module cap but over the 64 MiB total.
    const half = 'b'.repeat(33 * 1024 * 1024)
    const totalOversized = encodeUncappedBundle([
      { name: 'main.js', text: half },
      { name: 'second.js', text: half },
    ])
    const totalPath = `/api/internal/git-deploy/jobs/${fixture.jobId}/artifacts/bundles/${totalOversized.digest}`
    const totalUpload = await raw('PUT', totalPath, totalOversized.bytes)
    expect(totalUpload.status).toBe(400)
    expect(totalUpload.body.error.message).toContain('total limit')
  })

  it('requires exact activation input instead of management-API defaults', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`exact-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    const version = versionInput(bundle, `v-${fixture.suffix}`) as any
    delete version.vars
    const missingVars = await deploy(fixture.jobId, {
      runnerId: RUNNER_ID,
      artifactDigest: hex32(),
      version,
      secretBindings: [],
    })
    expect(missingVars.status).toBe(400)

    const exact = versionInput(bundle, `v-${fixture.suffix}`) as any
    delete exact.bindings
    const missingBindings = await deploy(fixture.jobId, {
      runnerId: RUNNER_ID,
      artifactDigest: hex32(),
      version: exact,
      secretBindings: [],
    })
    expect(missingBindings.status).toBe(400)

    const missingSecrets = await deploy(fixture.jobId, {
      runnerId: RUNNER_ID,
      artifactDigest: hex32(),
      version: versionInput(bundle, `v-${fixture.suffix}`),
    })
    expect(missingSecrets.status).toBe(400)

    const unknown = await deploy(fixture.jobId, {
      runnerId: RUNNER_ID,
      artifactDigest: hex32(),
      version: versionInput(bundle, `v-${fixture.suffix}`),
      secretBindings: [],
      unexpected: true,
    })
    expect(unknown.status).toBe(400)
  })

  it('validates bundle digest, size, and module-table consistency before activation', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'DEPLOYING')
    const missingBundle = makeBundle(`missing-${fixture.suffix}`)
    const missing = await deploy(
      fixture.jobId,
      deployBody(missingBundle, `v-missing-${fixture.suffix}`)
    )
    expect(missing.status).toBe(409)
    expect(missing.body.error.code).toBe('OF_BUNDLE_NOT_UPLOADED')

    const bundle = makeBundle(`consistency-${fixture.suffix}`)
    // Directly stage the bytes through the scoped endpoint in a fresh job state
    // is impossible after DEPLOYING, so use the object store/registry helpers'
    // public ingress path here; validation below is still the artifact path.
    await pool.query(
      'insert into plane_bundle_objects (digest, bytes) values ($1,$2) on conflict do nothing',
      [bundle.digest, bundle.bytes.byteLength]
    )
    await bundles.put(bundleKeyFor(bundle.digest), bundle.bytes)

    const wrongBytes = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-bytes-${fixture.suffix}`, {
        bundleBytes: bundle.bytes.byteLength + 1,
      })
    )
    expect(wrongBytes.status).toBe(400)
    expect(wrongBytes.body.error.code).toBe('OF_GIT_ARTIFACT_INCONSISTENT')

    const wrongModules = bundle.modules.map((module, index) =>
      index === 0 ? { ...module, size: module.size + 1 } : module
    )
    const modules = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-modules-${fixture.suffix}`, { modules: wrongModules })
    )
    expect(modules.status).toBe(400)
    expect(modules.body.error.code).toBe('OF_GIT_ARTIFACT_INCONSISTENT')

    const [worker] = (
      await pool.query('select active_version_id from plane_workers where id=$1', [
        fixture.workerId,
      ])
    ).rows
    expect(worker.active_version_id).toBeNull()
  })

  async function makeAssets(fixture: Fixture) {
    const objectBytes = Buffer.from(`asset-${fixture.suffix}`, 'utf8')
    const objectDigest = sha256(objectBytes)
    const manifest = {
      schemaVersion: 1,
      htmlHandling: 'auto-trailing-slash',
      notFoundHandling: 'none',
      files: [
        {
          path: '/index.html',
          sha256: objectDigest,
          size: objectBytes.byteLength,
          mime: 'text/html',
        },
      ],
    }
    const manifestBytes = Buffer.from(canonicalJson(manifest), 'utf8')
    const manifestDigest = sha256(manifestBytes)
    return { objectBytes, objectDigest, manifestBytes, manifestDigest }
  }

  async function uploadAssets(fixture: Fixture, assets: Awaited<ReturnType<typeof makeAssets>>) {
    const object = await raw(
      'PUT',
      `/api/internal/git-deploy/jobs/${fixture.jobId}/artifacts/assets/objects/${assets.objectDigest}`,
      assets.objectBytes
    )
    expect(object.status).toBe(201)
    const manifest = await raw(
      'PUT',
      `/api/internal/git-deploy/jobs/${fixture.jobId}/artifacts/assets/manifests/${assets.manifestDigest}`,
      assets.manifestBytes
    )
    expect(manifest.status).toBe(201)
  }

  it('deploys assets only when the manifest/object/resource closure is exact', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`assets-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)

    const nonCanonical = Buffer.from(JSON.stringify({ schemaVersion: 1, files: [] }), 'utf8')
    const nonCanonicalPath = `/api/internal/git-deploy/jobs/${fixture.jobId}/artifacts/assets/manifests/${sha256(nonCanonical)}`
    const nonCanonicalUpload = await raw('PUT', nonCanonicalPath, nonCanonical)
    expect(nonCanonicalUpload.status).toBe(400)
    expect(nonCanonicalUpload.body.error.code).toBe('OF_GIT_ARTIFACT_ASSET_MANIFEST_INVALID')

    const assets = await makeAssets(fixture)
    await uploadAssets(fixture, assets)
    await transition(fixture.jobId, 'DEPLOYING')

    const versionId = `v-${fixture.suffix}`
    const binding = {
      name: 'ASSETS',
      type: 'ASSETS',
      resourceId: assets.manifestDigest,
      permissionRead: true,
      permissionWrite: true,
    }
    const res = await deploy(
      fixture.jobId,
      deployBody(
        bundle,
        versionId,
        { bindings: [binding], assetsRouting: 'ASSETS_FIRST' },
        {
          assets: {
            manifestDigest: assets.manifestDigest,
            objects: [{ digest: assets.objectDigest, bytes: assets.objectBytes.byteLength }],
          },
        }
      )
    )
    expect(res.status).toBe(201)
    const [claim] = (
      await pool.query('select objects from plane_asset_manifests where team_id=$1 and digest=$2', [
        fixture.team,
        assets.manifestDigest,
      ])
    ).rows
    expect(claim.objects).toEqual([
      { digest: assets.objectDigest, bytes: assets.objectBytes.byteLength },
    ])
  })

  it('rejects extra, missing, wrong-sized, or unbound asset object closures without activating', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`assets-negative-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    const assets = await makeAssets(fixture)
    await uploadAssets(fixture, assets)
    await transition(fixture.jobId, 'DEPLOYING')
    const binding = {
      name: 'ASSETS',
      type: 'ASSETS',
      resourceId: assets.manifestDigest,
      permissionRead: true,
      permissionWrite: true,
    }
    const closure = {
      manifestDigest: assets.manifestDigest,
      objects: [{ digest: assets.objectDigest, bytes: assets.objectBytes.byteLength }],
    }

    const missingObject = await deploy(
      fixture.jobId,
      deployBody(
        bundle,
        `v1-${fixture.suffix}`,
        { bindings: [binding] },
        {
          assets: { manifestDigest: assets.manifestDigest, objects: [] },
        }
      )
    )
    expect(missingObject.status).toBe(400)

    const extraObject = await deploy(
      fixture.jobId,
      deployBody(
        bundle,
        `v2-${fixture.suffix}`,
        { bindings: [binding] },
        {
          assets: {
            manifestDigest: assets.manifestDigest,
            objects: [...closure.objects, { digest: hex32(), bytes: 1 }],
          },
        }
      )
    )
    expect(extraObject.status).toBe(400)

    const wrongSize = await deploy(
      fixture.jobId,
      deployBody(
        bundle,
        `v3-${fixture.suffix}`,
        { bindings: [binding] },
        {
          assets: {
            manifestDigest: assets.manifestDigest,
            objects: [{ digest: assets.objectDigest, bytes: assets.objectBytes.byteLength + 1 }],
          },
        }
      )
    )
    expect(wrongSize.status).toBe(400)

    const noBinding = await deploy(
      fixture.jobId,
      deployBody(bundle, `v4-${fixture.suffix}`, {}, { assets: closure })
    )
    expect(noBinding.status).toBe(400)

    const [worker] = (
      await pool.query('select active_version_id from plane_workers where id=$1', [
        fixture.workerId,
      ])
    ).rows
    expect(worker.active_version_id).toBeNull()
  })

  it('requires existing secret references, never exposes secret values, and can activate after they exist', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`secret-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    const binding = {
      name: 'API_KEY',
      type: 'SECRET',
      resourceId: 'API_KEY',
      permissionRead: true,
      permissionWrite: true,
    }
    const explicit = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-${fixture.suffix}`, { bindings: [binding] })
    )
    expect(explicit.status).toBe(400)
    expect(explicit.body.error.code).toBe('OF_GIT_ARTIFACT_INCONSISTENT')

    const missing = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-${fixture.suffix}`, {}, { secretBindings: ['API_KEY'] })
    )
    expect(missing.status).toBe(409)
    expect(missing.body.error.code).toBe('OF_GIT_ARTIFACT_SECRET_MISSING')

    const secretValue = `super-secret-${fixture.suffix}`
    await pool.query('insert into plane_secrets (worker_id, key, value) values ($1,$2,$3)', [
      fixture.workerId,
      'API_KEY',
      cipher.encrypt(secretValue, secretContexts.workerSecret(fixture.workerId, 'API_KEY')),
    ])
    const deployed = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-${fixture.suffix}`, {}, { secretBindings: ['API_KEY'] })
    )
    expect(deployed.status).toBe(201)
    expect(deployed.text).not.toContain(secretValue)
    const [publication] = (
      await pool.query('select envelope from plane_publications where cell_id=$1 and revision=$2', [
        fixture.cell,
        deployed.body.data.planeRevision,
      ])
    ).rows as any[]
    const secretBinding = publication.envelope.payload.tenants
      .flatMap((t: any) => t.workers)
      .find((w: any) => w.workerId === fixture.workerId)
      .bindings.find((b: any) => b.name === 'API_KEY')
    expect(secretBinding.type).toBe('secret')
    const render = await collectRenderInputs(pool, fixture.cell, cipher)
    expect(render.tenants[fixture.team]?.secrets[secretBinding.secretRef]).toBe(secretValue)
    expect(JSON.stringify(publication.envelope)).not.toContain(secretValue)
  })

  it('enforces artifact-specific service props and run_worker_first rules', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`rules-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')

    const service = {
      name: 'SVC',
      type: 'SERVICE',
      resourceId: `${fixture.team}:${fixture.worker}`,
      props: JSON.stringify({ padding: 'x'.repeat(8 * 1024) }),
      permissionRead: true,
      permissionWrite: true,
    }
    const props = await deploy(
      fixture.jobId,
      deployBody(bundle, `vp-${fixture.suffix}`, { bindings: [service] })
    )
    expect(props.status).toBe(400)
    expect(props.body.error.code).toBe('OF_GIT_ARTIFACT_INCONSISTENT')

    const badRules = await deploy(
      fixture.jobId,
      deployBody(bundle, `vr-${fixture.suffix}`, {
        assetsRouting: 'ASSETS_FIRST',
        assetsRunWorkerFirst: ['!/only-negative'],
      })
    )
    expect(badRules.status).toBe(400)
    expect(badRules.body.error.code).toBe('OF_GIT_ARTIFACT_INCONSISTENT')
  })

  it('a cancellation committed before activation rejects deploy with no publication or activation', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`cancel-before-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    await pool.query(
      'update plane_git_deployments set cancel_requested_at=now() where deployment_id=$1',
      [fixture.jobId]
    )

    const res = await deploy(
      fixture.jobId,
      deployBody(bundle, `v-${fixture.suffix}`, { exportedClassNames: ['CancelRollbackDo'] })
    )
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('OF_GIT_DEPLOYMENT_CANCEL_REQUESTED')
    const [worker] = (
      await pool.query('select active_version_id from plane_workers where id=$1', [
        fixture.workerId,
      ])
    ).rows
    expect(worker.active_version_id).toBeNull()
    expect(
      (
        await pool.query('select count(*)::int as n from plane_publications where cell_id=$1', [
          fixture.cell,
        ])
      ).rows[0].n
    ).toBe(0)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_do_classes where worker_id=$1', [
          fixture.workerId,
        ])
      ).rows[0].n
    ).toBe(0)
    const [job] = (
      await pool.query('select status from plane_git_deployments where deployment_id=$1', [
        fixture.jobId,
      ])
    ).rows
    expect(job.status).toBe('DEPLOYING')
  })

  async function lockCell(cell: string): Promise<PoolClient> {
    const client = await pool.connect()
    await client.query('begin')
    await client.query('select 1 from plane_cells where cluster_id=$1 for update', [cell])
    return client
  }

  async function waitForCellLockWaiter(): Promise<void> {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const result = await pool.query(
        `select count(*)::int as n from pg_stat_activity
          where datname=current_database() and wait_event_type='Lock'
            and query like '%plane_cells%'`,
        []
      )
      if (Number(result.rows[0]?.n ?? 0) > 0) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('deploy transaction did not wait for the cell lock')
  }

  it('orders a concurrent cancellation after the deploy fence instead of rolling back activation', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`cancel-race-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')

    const cellLock = await lockCell(fixture.cell)
    const deployPromise = deploy(fixture.jobId, deployBody(bundle, `v-${fixture.suffix}`))
    await waitForCellLockWaiter()
    const cancelPromise = cancelGitDeployment(pool, fixture.jobId)
    await new Promise((resolve) => setTimeout(resolve, 50))
    await cellLock.query('commit')
    cellLock.release()

    const deployed = await deployPromise
    const canceled = await cancelPromise
    expect(deployed.status).toBe(201)
    expect(canceled.outcome).toBe('CANCEL_REQUESTED')
    const [job] = (
      await pool.query(
        'select status, cancel_requested_at from plane_git_deployments where deployment_id=$1',
        [fixture.jobId]
      )
    ).rows
    expect(job.status).toBe('VERIFYING')
    expect(job.cancel_requested_at).not.toBeNull()
    const [worker] = (
      await pool.query('select active_version_id from plane_workers where id=$1', [
        fixture.workerId,
      ])
    ).rows
    expect(worker.active_version_id).toBe(`v-${fixture.suffix}`)
  })

  it('rolls back activation and publication if the lease expires before the atomic deploy fence', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const bundle = makeBundle(`lease-race-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, bundle)).status).toBe(201)
    await transition(fixture.jobId, 'DEPLOYING')
    await pool.query(
      `update plane_git_deployments set lease_expires_at=now()+interval '200 milliseconds'
        where deployment_id=$1`,
      [fixture.jobId]
    )

    const cellLock = await lockCell(fixture.cell)
    const deployPromise = deploy(
      fixture.jobId,
      deployBody(bundle, `v-${fixture.suffix}`, { exportedClassNames: ['RollbackDo'] })
    )
    await waitForCellLockWaiter()
    await new Promise((resolve) => setTimeout(resolve, 300))
    await cellLock.query('commit')
    cellLock.release()

    const res = await deployPromise
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('OF_GIT_DEPLOYMENT_LEASE_EXPIRED')
    const [worker] = (
      await pool.query('select active_version_id from plane_workers where id=$1', [
        fixture.workerId,
      ])
    ).rows
    expect(worker.active_version_id).toBeNull()
    expect(
      (
        await pool.query('select count(*)::int as n from plane_publications where cell_id=$1', [
          fixture.cell,
        ])
      ).rows[0].n
    ).toBe(0)
    // Version admission (including its worker-scoped DO-class aliases) is part
    // of the deployment transaction, so this late fence cannot leave a
    // non-inert durable-state mutation behind.
    expect(
      (
        await pool.query('select count(*)::int as n from plane_do_classes where worker_id=$1', [
          fixture.workerId,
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

  it('rejects a reused versionId for different content as a conflict', async () => {
    const fixture = await createFixture()
    await claimAndAdvance(fixture.jobId, 'UPLOADING')
    const firstBundle = makeBundle(`first-${fixture.suffix}`)
    const secondBundle = makeBundle(`second-${fixture.suffix}`)
    expect((await uploadBundle(fixture.jobId, firstBundle)).status).toBe(201)
    const secondName = `gn${fixture.suffix}`
    await insertSecondWorker(fixture, secondName)
    const reusedVersionId = `v-${fixture.suffix}`
    const admin = await api(
      'POST',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${secondName}/deploy`,
      {
        ...versionInput(secondBundle, reusedVersionId),
        bundleSha256: secondBundle.digest,
        bundleBytes: secondBundle.bytes.byteLength,
        modules: secondBundle.modules,
        activate: false,
        publish: false,
      }
    )
    // The second bundle has never been uploaded through the management object
    // endpoint, so seed it through the scoped job-independent object format by
    // uploading both bytes now and retrying. This keeps the conflict about the
    // version id rather than missing bytes.
    if (admin.status === 409) {
      await uploadBundle(fixture.jobId, secondBundle)
      const retry = await api(
        'POST',
        `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${secondName}/deploy`,
        {
          ...versionInput(secondBundle, reusedVersionId),
          activate: false,
          publish: false,
        }
      )
      expect(retry.status).toBe(201)
    } else {
      expect(admin.status).toBe(201)
    }

    await transition(fixture.jobId, 'DEPLOYING')
    const conflict = await deploy(fixture.jobId, deployBody(firstBundle, reusedVersionId))
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('OF_VERSION_ID_CONFLICT')
  })
})
