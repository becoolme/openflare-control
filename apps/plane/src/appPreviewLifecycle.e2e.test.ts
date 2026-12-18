/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in e2e test */
/**
 * Standalone-app pull request previews (issue #528): an app-target webhook
 * creates a preview record, a hidden single-container environment, a managed
 * hostname and a queued checkout for the exact head; a later push refreshes
 * the same preview; closing the request removes the container, hostname,
 * volumes and environment. Production variables and secrets are never copied.
 */
import { randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { resolvePlaneSigningKey } from './signing.js'
import { MemoryContainerUploadStore } from './containerUploadStore.js'
import { processGitWebhook } from './gitDeployments.js'
import {
  createPreviewHandler,
  sweepPreviews,
  teardownPreviews,
  wakeAppPreviews,
} from './gitPreviews.js'
import { sealBuildEnvironment } from './gitBuildEnvironment.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'app-preview-life-admin-token-012345'
const RUNNER_TOKEN = 'app-preview-life-runner-token-01234'
const RUNNER_ID = 'git-runner-preview-test'
const BUILD_RUNNER_TOKEN = 'app-preview-life-build-runner-012345'
const BUILD_RUNNER_ID = 'image-build-runner-preview-test'
const PREVIEW_DOMAIN = 'preview.test'
const CONSOLE_ORIGIN = 'https://console.preview.test'
const REGISTRY = 'registry.example.test'
const IMAGE_DIGEST = `sha256:${'e'.repeat(64)}`
const CIPHER = createSecretsCipher('app-preview-life-cipher-key-000001')
const COMMIT_1 = 'a'.repeat(40)
const COMMIT_2 = 'b'.repeat(40)

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0'
}

function tarBlock(name: string, content: string): Buffer {
  const bytes = Buffer.from(content)
  const block = Buffer.alloc(512)
  block.write(name, 0, 100, 'utf8')
  block.write(octal(0o644, 8), 100, 'ascii')
  block.write(octal(0, 8), 108, 'ascii')
  block.write(octal(0, 8), 116, 'ascii')
  block.write(octal(bytes.byteLength, 12), 124, 'ascii')
  block.write(octal(0, 12), 136, 'ascii')
  block.write('        ', 148, 'ascii')
  block.write('0', 156, 'ascii')
  block.write('ustar\0', 257, 'ascii')
  block.write('00', 263, 'ascii')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return block
}

function tarGz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = []
  for (const [name, content] of Object.entries(files)) {
    const bytes = Buffer.from(content)
    blocks.push(tarBlock(name, content))
    if (bytes.byteLength > 0) {
      const padded = Buffer.alloc(Math.ceil(bytes.byteLength / 512) * 512)
      bytes.copy(padded)
      blocks.push(padded)
    }
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}

maybe('standalone app pull request preview lifecycle', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let cell: string
  let team: string
  let projectId: string
  let environmentId: string
  let containerName: string
  let containerId: string
  let productionDeploymentId: string
  let bindingId: string
  let installationId: string
  let repo: string
  let webhookCounter = 0

  async function call(
    method: string,
    path: string,
    body?: unknown,
    auth = `Bearer ${ADMIN}`
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  function previewHandler() {
    return createPreviewHandler({
      previewDomain: PREVIEW_DOMAIN,
      consoleBaseUrl: CONSOLE_ORIGIN,
      secrets: CIPHER,
    })
  }

  function prEvent(
    number: number,
    headSha: string,
    kind: 'upsert' | 'close',
    action = kind === 'close' ? 'closed' : 'synchronize'
  ) {
    webhookCounter += 1
    return {
      provider: 'github' as const,
      deliveryId: `preview-life-${webhookCounter}-${randomBytes(4).toString('hex')}`,
      eventType: 'pull_request',
      installationId,
      repositoryOwner: 'OpenFlare-Test',
      repositoryName: repo,
      ref: null,
      branch: null,
      commitSha: null,
      pullRequest: {
        number,
        action,
        kind,
        headBranch: 'feature/preview',
        headCommitSha: headSha,
        baseBranch: 'main',
        merged: false,
        isFork: false,
        labels: [],
        addedLabels: [],
      },
    }
  }

  async function dispatch(event: ReturnType<typeof prEvent>) {
    const result = await processGitWebhook(pool, event, { previews: previewHandler() })
    // Mirror the webhook route's post-commit wake hook.
    if (result.previewWakeIds?.length) {
      await wakeAppPreviews(
        {
          pool,
          signing: resolvePlaneSigningKey('app-preview-life-signing-secret-1'),
          secrets: CIPHER,
        },
        result.previewWakeIds
      )
    }
    return result
  }

  async function previewRow(previewId: string) {
    const { rows } = await pool.query('select * from plane_git_previews where preview_id=$1', [
      previewId,
    ])
    return rows[0]
  }

  async function claimJob(expectedId: string): Promise<any> {
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const res = await call(
        'POST',
        '/api/internal/git-deploy/jobs/claim',
        {
          runnerId: RUNNER_ID,
        },
        `Bearer ${RUNNER_TOKEN}`
      )
      expect(res.status).toBe(200)
      const job = res.body.data.job
      if (!job) break
      if (job.deploymentId === expectedId) return job
      const failed = await call(
        'POST',
        `/api/internal/git-deploy/jobs/${job.deploymentId}/fail`,
        {
          runnerId: RUNNER_ID,
          errorCode: 'TEST_RESIDUE_SKIPPED',
          errorMessage: 'skipped residue job from another suite',
        },
        `Bearer ${RUNNER_TOKEN}`
      )
      expect(failed.status).toBe(200)
    }
    throw new Error(`source job ${expectedId} was not claimed`)
  }

  /** Fake git-runner: claim, pack, upload the context and hand it off. */
  async function runCheckout(
    previewContainerName: string,
    jobId: string,
    commitSha: string
  ): Promise<{ buildId: string; deploymentId: string }> {
    const job = await claimJob(jobId)
    expect(job).toMatchObject({
      deploymentId: jobId,
      commitSha,
      targetType: 'app',
      target: { type: 'app', name: previewContainerName },
    })
    const packing = await call(
      'POST',
      `/api/internal/git-deploy/jobs/${jobId}/state`,
      { runnerId: RUNNER_ID, state: 'PACKING' },
      `Bearer ${RUNNER_TOKEN}`
    )
    expect(packing.status).toBe(200)
    const body = tarGz({ Dockerfile: 'FROM scratch\n', 'src/index.ts': 'export const v = 1\n' })
    const uploadRes = await app.request(
      `/api/internal/git-deploy/build-contexts/${team}/${cell}/${previewContainerName}`,
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${RUNNER_TOKEN}`,
          'content-type': 'application/gzip',
          'x-git-runner-id': RUNNER_ID,
          'x-git-deployment-id': jobId,
        },
        body: body as unknown as BodyInit,
      }
    )
    expect(uploadRes.status).toBe(201)
    const upload = (await uploadRes.json()).data as { uploadId: string }
    const uploading = await call(
      'POST',
      `/api/internal/git-deploy/jobs/${jobId}/state`,
      { runnerId: RUNNER_ID, state: 'UPLOADING' },
      `Bearer ${RUNNER_TOKEN}`
    )
    expect(uploading.status).toBe(200)
    const handed = await call(
      'POST',
      '/api/internal/git-deploy/build-contexts/handoff',
      {
        jobId,
        teamId: team,
        cellId: cell,
        name: previewContainerName,
        uploadId: upload.uploadId,
        commitSha,
        runnerId: RUNNER_ID,
      },
      `Bearer ${RUNNER_TOKEN}`
    )
    expect(handed.status).toBe(202)
    return {
      buildId: handed.body.data.buildId as string,
      deploymentId: handed.body.data.deploymentId as string,
    }
  }

  async function imageBuildCall(
    method: string,
    path: string,
    body: unknown
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${BUILD_RUNNER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function claimBuild(expectedBuildId: string): Promise<any> {
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const res = await imageBuildCall('POST', '/api/internal/image-builds/jobs/claim', {
        runnerId: BUILD_RUNNER_ID,
      })
      expect(res.status).toBe(200)
      const job = res.body.data.job
      if (!job) break
      if (job.buildId === expectedBuildId) return job
      const failed = await imageBuildCall(
        'POST',
        `/api/internal/image-builds/jobs/${job.buildId}/fail`,
        {
          runnerId: BUILD_RUNNER_ID,
          attempt: job.attempt,
          errorCode: 'TEST_RESIDUE_SKIPPED',
          errorMessage: 'skipped residue build from another suite',
        }
      )
      expect(failed.status).toBe(200)
    }
    throw new Error(`image build ${expectedBuildId} was not claimed`)
  }

  async function completeBuild(
    buildId: string,
    attempt: number,
    containerName: string
  ): Promise<{ status: number; body: any }> {
    return imageBuildCall('POST', `/api/internal/image-builds/jobs/${buildId}/complete`, {
      runnerId: BUILD_RUNNER_ID,
      attempt,
      digest: IMAGE_DIGEST,
      imageRef: `${REGISTRY}/${team}/${containerName}:build-${buildId}`,
    })
  }

  async function failBuild(
    buildId: string,
    attempt: number,
    errorCode: string
  ): Promise<{ status: number; body: any }> {
    return imageBuildCall('POST', `/api/internal/image-builds/jobs/${buildId}/fail`, {
      runnerId: BUILD_RUNNER_ID,
      attempt,
      errorCode,
      errorMessage: `image build failed: ${errorCode}`,
    })
  }

  async function statusesFor(previewId: string): Promise<any[]> {
    const { rows } = await pool.query(
      `select state, context, description, target_url
         from plane_git_commit_statuses
        where preview_id=$1
        order by created_at, status_id`,
      [previewId]
    )
    return rows
  }

  async function openPreview(prNumber: number, headSha: string) {
    const result = await dispatch(prEvent(prNumber, headSha, 'upsert'))
    expect(result.outcome).toBe('PREVIEW_ENQUEUED')
    const { rows } = await pool.query(
      `select * from plane_git_previews
        where binding_id=$1 and pr_number=$2
        order by created_at desc, preview_id desc limit 1`,
      [bindingId, prNumber]
    )
    expect(rows[0]).toBeTruthy()
    expect(rows[0].target_type).toBe('app')
    return { result, row: rows[0] as Record<string, any>, previewId: String(rows[0].preview_id) }
  }

  function previewsPath(suffix = ''): string {
    return `/api/v1/cells/${cell}/teams/${team}/containers/${containerName}/git-deploy/previews${suffix}`
  }

  async function deleteLivePreviews(): Promise<void> {
    const listed = await call('GET', `${previewsPath()}?state=live`)
    expect(listed.status).toBe(200)
    for (const preview of listed.body.data.previews as Array<{ previewId: string }>) {
      const deleted = await call('DELETE', previewsPath(`/${preview.previewId}`), {})
      expect(deleted.status).toBe(200)
    }
  }

  async function resetTeamQuotas(): Promise<void> {
    await pool.query('delete from plane_team_quotas where team_id=$1', [team])
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      gitRunnerToken: RUNNER_TOKEN,
      buildRunnerToken: BUILD_RUNNER_TOKEN,
      signing: resolvePlaneSigningKey('app-preview-life-signing-secret-1'),
      secrets: CIPHER,
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      containerUploadStore: new MemoryContainerUploadStore(),
      previewDomain: PREVIEW_DOMAIN,
      imageBuilds: {
        enabled: true,
        uploadMaxBytes: 1_000_000,
        uploadTtlMs: 60_000,
        uploadStorageBytes: 10_000_000,
        leaseMs: 60_000,
        pushCredentialProvider: () => ({
          registry: REGISTRY,
          username: 'push-user',
          password: 'push-password',
        }),
        readCredentialProvider: () => ({
          registry: REGISTRY,
          username: 'read-user',
          password: 'read-password',
        }),
      },
      resolveImageDigest: async (image: string) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${IMAGE_DIGEST}`,
    })

    const suffix = randomBytes(8).toString('hex')
    cell = `apl${suffix}`
    team = `apl${suffix}`
    projectId = `prj_${suffix}`
    environmentId = `env_${suffix}`
    containerName = `web-${suffix}`
    containerId = `ctr_${randomBytes(10).toString('hex')}`
    bindingId = `gb${suffix.padEnd(24, '0')}`.slice(0, 26)
    installationId = String(7_500_000_000 + randomBytes(2).readUInt16BE(0))
    repo = `app-preview-${suffix}`

    const createdCell = await call('POST', '/api/v1/cells', { cellId: cell })
    expect(createdCell.status).toBe(201)
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true,"containerTcpPorts":true,"containerStoppedState":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'preview'])
    await pool.query(
      `insert into plane_projects (project_id, team_id, name) values ($1,$2,'applications')`,
      [projectId, team]
    )
    await pool.query(
      `insert into plane_project_environments (environment_id, project_id, name, egress_mode)
       values ($1,$2,'production','none')`,
      [environmentId, projectId]
    )
    await pool.query(
      `insert into plane_containers
         (container_id, team_id, cluster_id, environment_id, name, status)
       values ($1,$2,$3,$4,$5,'ACTIVE')`,
      [containerId, team, cell, environmentId, containerName]
    )
    const spec = {
      image: `ghcr.io/acme/${containerName}@sha256:${'1'.repeat(64)}`,
      env: [{ name: 'PROD_VAR', value: 'production-value' }],
      ports: [
        { name: 'http', containerPort: 8080, protocol: 'http' },
        { name: 'metrics', containerPort: 9090, protocol: 'tcp' },
      ],
      instance: { vcpuMicros: 250_000, memoryMib: 1_024, diskMb: 4_000 },
      instancePreset: 'basic',
      replicas: 2,
      volumes: [],
      restartPolicy: 'always',
    }
    const deploymentId = `dep_${randomBytes(10).toString('hex')}`
    productionDeploymentId = deploymentId
    await pool.query(
      `insert into plane_container_deployments
         (deployment_id, container_id, spec, cause, status, freeze_state, source)
       values ($1,$2,$3::jsonb,'DEPLOY','ACTIVE','frozen','image')`,
      [deploymentId, containerId, JSON.stringify(spec)]
    )
    await pool.query('update plane_containers set active_deployment_id=$2 where container_id=$1', [
      containerId,
      deploymentId,
    ])
    await pool.query(
      `insert into plane_container_secrets (container_id, key, value)
       values ($1,'PROD_SECRET',$2)`,
      [
        containerId,
        CIPHER.encrypt(
          'production-secret-value',
          secretContexts.containerSecret(containerId, 'PROD_SECRET')
        ),
      ]
    )
    await pool.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type, private_key_secret_ref, webhook_secret_ref)
       values ($1,'123456','openflare-test','Organization',
               'env-file:GITHUB_APP_PRIVATE_KEY_FILE','env-file:GITHUB_WEBHOOK_SECRET_FILE')`,
      [installationId]
    )
    await pool.query(
      `insert into plane_git_repositories
         (binding_id, installation_id, team_id, cell_id, target_type, container_id,
          container_name, repo_owner, repo_name, branch, provider, root_directory,
          strategy_preference, dockerfile_path)
       values ($1,$2,$3,$4,'app',$5,$6,'OpenFlare-Test',$7,'main','github','.','dockerfile','Dockerfile')`,
      [bindingId, installationId, team, cell, containerId, containerName, repo]
    )
    await pool.query(
      `insert into plane_git_preview_settings
         (binding_id, enabled, access_mode, environment)
       values ($1,true,'PUBLIC',$2)`,
      [
        bindingId,
        sealBuildEnvironment(
          CIPHER,
          [
            { name: 'PREVIEW_API', secret: false, value: 'https://preview-api.test' },
            { name: 'PREVIEW_TOKEN', secret: true, value: 'preview-only-secret' },
          ],
          secretContexts.gitPreviewSettingsEnvironment(bindingId)
        ),
      ]
    )
  })

  afterAll(async () => {
    if (!pool) return
    await pool.query('delete from plane_git_commit_statuses where team_id=$1', [team])
    await pool.query('delete from plane_deploy_hooks where team_id=$1', [team])
    await pool.query('delete from plane_git_previews where team_id=$1', [team])
    await pool.query('delete from plane_git_preview_settings where binding_id=$1', [bindingId])
    await pool.query('delete from plane_git_deployments where team_id=$1', [team])
    await pool.query('delete from plane_image_builds where team_id=$1', [team])
    await pool.query('delete from plane_containers where team_id=$1', [team])
    await pool.query('delete from plane_container_uploads where team_id=$1', [team])
    await pool.query('delete from plane_git_webhook_deliveries where installation_id=$1', [
      installationId,
    ])
    await pool.query('delete from plane_git_repositories where binding_id=$1', [bindingId])
    await pool.query('delete from plane_github_installations where installation_id=$1', [
      installationId,
    ])
    await pool.query('delete from plane_project_environments where project_id=$1', [projectId])
    await pool.query('delete from plane_projects where project_id=$1', [projectId])
    await pool.query('delete from plane_publications where cell_id=$1', [cell])
    await pool.query('delete from plane_cells where cell_id=$1', [cell])
    await pool.query('delete from plane_teams where team_id=$1', [team])
    await pool.end()
  })

  it('creates, updates and tears down previews with only preview variables', async () => {
    const prNumber = 31
    const opened = await openPreview(prNumber, COMMIT_1)
    const previewId = opened.previewId
    const row = opened.row
    expect(row).toMatchObject({
      status: 'ACTIVE',
      base_container_id: containerId,
      base_container_name: containerName,
      preview_container_name: `pr-${prNumber}--${containerName}`,
      hidden_environment_id: expect.any(String),
      port_name: 'http',
    })
    const previewContainerId = String(row.preview_container_id)
    expect(previewContainerId).toMatch(/^ctr_/)

    // The hidden environment is distinct from production and holds exactly
    // this one container.
    const hiddenEnv = await pool.query(
      'select environment_id, project_id, egress_mode from plane_project_environments where environment_id=$1',
      [row.hidden_environment_id]
    )
    expect(hiddenEnv.rows[0]).toMatchObject({
      project_id: projectId,
      egress_mode: 'none',
    })
    expect(String(hiddenEnv.rows[0].environment_id)).not.toBe(environmentId)
    const hiddenContainers = await pool.query(
      'select container_id from plane_containers where environment_id=$1 and deleted_at is null',
      [row.hidden_environment_id]
    )
    expect(hiddenContainers.rows.map((r: any) => String(r.container_id))).toEqual([
      previewContainerId,
    ])

    // The managed preview hostname routes to the preview container.
    const hostname = await pool.query(
      'select hostname, container_id, container_port, kind, status from plane_hostnames where container_id=$1',
      [previewContainerId]
    )
    expect(hostname.rows).toEqual([
      expect.objectContaining({
        hostname: `pr-${prNumber}--${containerName}.${PREVIEW_DOMAIN}`,
        container_id: previewContainerId,
        container_port: 'http',
        kind: 'MANAGED',
        status: 'VERIFIED',
      }),
    ])
    const link = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/containers/${containerName}/git-deploy/previews/${previewId}/link`,
      {}
    )
    expect(link.status).toBe(200)
    expect(link.body.data.accessUrl).toBe(
      `https://pr-${prNumber}--${containerName}.${PREVIEW_DOMAIN}/`
    )

    // Only preview variables reach the reserved preview spec; production
    // variables and secrets are absent.
    const deployment = await pool.query(
      'select spec from plane_container_deployments where container_id=$1',
      [previewContainerId]
    )
    const spec = deployment.rows[0].spec as any
    expect(spec.env).toEqual([{ name: 'PREVIEW_API', value: 'https://preview-api.test' }])
    expect(spec.replicas).toBe(1)
    expect(spec.instancePreset).toBe('lite')
    expect(spec.instance).toEqual({ vcpuMicros: 62_500, memoryMib: 256, diskMb: 2_000 })
    expect(spec.ports).toEqual([{ name: 'http', containerPort: 8080, protocol: 'http' }])
    expect(spec.volumes).toEqual([])
    expect(JSON.stringify(spec)).not.toContain('production-value')
    expect(JSON.stringify(spec)).not.toContain('production-secret-value')
    const previewSecrets = await pool.query(
      'select key, value from plane_container_secrets where container_id=$1',
      [previewContainerId]
    )
    expect(previewSecrets.rows.map((r: any) => String(r.key))).toEqual(['PREVIEW_TOKEN'])
    expect(String(previewSecrets.rows[0].value)).toMatch(/^enc:v2:/)
    expect(String(previewSecrets.rows[0].value)).not.toContain('preview-only-secret')
    expect(JSON.stringify(spec)).not.toContain('preview-only-secret')

    // The preview API returns the record with its own URL and target shape.
    const listed = await call(
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/containers/${containerName}/git-deploy/previews`
    )
    expect(listed.status).toBe(200)
    const dto = listed.body.data.previews.find((p: any) => p.previewId === previewId)
    expect(dto).toMatchObject({
      previewId,
      targetType: 'app',
      baseContainerId: containerId,
      previewContainerId,
      portName: 'http',
      url: `https://pr-${prNumber}--${containerName}.${PREVIEW_DOMAIN}/`,
      status: 'ACTIVE',
    })

    // Fake runner: claim, pack, hand off. The reserved BUILDING deployment is
    // reused for the first build.
    const jobId = opened.result.deploymentId!
    const first = await runCheckout(`pr-${prNumber}--${containerName}`, jobId, COMMIT_1)
    expect(first.deploymentId).toMatch(/^dep_/)
    const deploymentsAfterPush = await pool.query(
      'select count(*)::int as n from plane_container_deployments where container_id=$1',
      [previewContainerId]
    )
    expect(deploymentsAfterPush.rows[0].n).toBe(1)

    // A newer commit refreshes the same preview container and supersedes the
    // previous queued/build state.
    await pool.query(
      `update plane_git_previews set expires_at=now() + interval '1 hour' where preview_id=$1`,
      [previewId]
    )
    const updated = await dispatch(prEvent(prNumber, COMMIT_2, 'upsert'))
    expect(updated.outcome).toBe('PREVIEW_ENQUEUED')
    const updatedRow = await previewRow(previewId)
    expect(updatedRow).toMatchObject({
      status: 'ACTIVE',
      head_sha: COMMIT_2,
      preview_container_id: previewContainerId,
    })
    const renewed = await pool.query(
      `select expires_at > now() + interval '6 days' as renewed from plane_git_previews where preview_id=$1`,
      [previewId]
    )
    expect(renewed.rows[0].renewed).toBe(true)
    const second = await runCheckout(
      `pr-${prNumber}--${containerName}`,
      updated.deploymentId!,
      COMMIT_2
    )
    expect(second.deploymentId).not.toBe(first.deploymentId)
    const deploymentsAfterSecond = await pool.query(
      'select count(*)::int as n from plane_container_deployments where container_id=$1',
      [previewContainerId]
    )
    expect(deploymentsAfterSecond.rows[0].n).toBe(2)

    // A deploy hook minted while the preview was live is a credential for
    // exactly this container incarnation, so teardown must revoke it too.
    const previewHook = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/containers/pr-${prNumber}--${containerName}/deploy-hooks`,
      { label: 'preview ci' }
    )
    expect(previewHook.status, JSON.stringify(previewHook.body)).toBe(201)
    const previewHookId = String(previewHook.body.data.hook.id)

    // Close: record the terminal state and remove every preview-owned runtime
    // resource, leaving production untouched.
    const closed = await dispatch(prEvent(prNumber, COMMIT_2, 'close'))
    expect(closed.outcome).toBe('PREVIEW_CLOSED')
    expect(closed.previewTeardownIds).toEqual([previewId])
    await teardownPreviews(
      { pool, signing: resolvePlaneSigningKey('app-preview-life-signing-secret-1') },
      closed.previewTeardownIds!
    )
    const tornDown = await previewRow(previewId)
    expect(tornDown.status).toBe('CLOSED')
    expect(tornDown.access_token).toBeNull()
    const container = await pool.query(
      'select deleted_at, status from plane_containers where container_id=$1',
      [previewContainerId]
    )
    expect(container.rows[0].deleted_at).not.toBeNull()
    expect(container.rows[0].status).toBe('DELETED')
    const hook = await pool.query('select revoked_at from plane_deploy_hooks where id=$1', [
      previewHookId,
    ])
    expect(hook.rows[0].revoked_at).not.toBeNull()
    const tombstones = await pool.query(
      'select count(*)::int as n from plane_container_deletions where container_id=$1',
      [previewContainerId]
    )
    expect(tombstones.rows[0].n).toBeGreaterThanOrEqual(1)
    for (const table of ['plane_hostnames', 'plane_container_secrets']) {
      const rows = await pool.query(
        `select count(*)::int as n from ${table} where container_id=$1`,
        [previewContainerId]
      )
      expect(rows.rows[0].n, table).toBe(0)
    }
    const env = await pool.query(
      'select count(*)::int as n from plane_project_environments where environment_id=$1',
      [row.hidden_environment_id]
    )
    expect(env.rows[0].n).toBe(0)
    const production = await pool.query(
      'select deleted_at, active_deployment_id from plane_containers where container_id=$1',
      [containerId]
    )
    expect(production.rows[0]).toMatchObject({
      deleted_at: null,
      active_deployment_id: productionDeploymentId,
    })
    const productionSecret = await pool.query(
      'select count(*)::int as n from plane_container_secrets where container_id=$1',
      [containerId]
    )
    expect(productionSecret.rows[0].n).toBe(1)
  })

  it('does not resurrect a closed app preview from a delayed synchronize, but a reopen does', async () => {
    const prNumber = 53
    try {
      const opened = await openPreview(prNumber, COMMIT_1)
      const closed = await dispatch(prEvent(prNumber, COMMIT_1, 'close'))
      expect(closed.outcome).toBe('PREVIEW_CLOSED')
      await teardownPreviews(
        { pool, signing: resolvePlaneSigningKey('app-preview-life-signing-secret-1') },
        closed.previewTeardownIds!
      )
      expect((await previewRow(opened.previewId)).status).toBe('CLOSED')

      // Delayed pre-close synchronizes (fresh delivery ids) are tombstoned:
      // no new preview row and no recreated preview container.
      for (const staleSha of [COMMIT_1, COMMIT_2]) {
        const delayed = await dispatch(prEvent(prNumber, staleSha, 'upsert'))
        expect(delayed.outcome).toBe('PREVIEW_IGNORED')
        expect(delayed.deploymentId).toBeNull()
        const rows = await pool.query(
          'select status from plane_git_previews where binding_id=$1 and pr_number=$2',
          [bindingId, prNumber]
        )
        expect(rows.rows).toEqual([{ status: 'CLOSED' }])
        const containers = await pool.query(
          'select count(*)::int as n from plane_containers where name=$1 and deleted_at is null',
          [`pr-${prNumber}--${containerName}`]
        )
        expect(containers.rows[0].n).toBe(0)
      }

      // An explicit reopen starts a fresh lifetime with a new container.
      const reopened = await dispatch(prEvent(prNumber, COMMIT_2, 'upsert', 'reopened'))
      expect(reopened.outcome).toBe('PREVIEW_ENQUEUED')
      const rows = await pool.query(
        'select preview_id, status, head_sha from plane_git_previews where binding_id=$1 and pr_number=$2 order by created_at desc',
        [bindingId, prNumber]
      )
      expect(rows.rows).toHaveLength(2)
      expect(rows.rows[0]).toMatchObject({ status: 'ACTIVE', head_sha: COMMIT_2 })
      expect(rows.rows[0].preview_id).not.toBe(opened.previewId)
      expect(rows.rows[1]).toMatchObject({ status: 'CLOSED' })
    } finally {
      await deleteLivePreviews()
    }
  })

  it('enforces app and shared preview quotas, teardown-pending accounting, and retry', async () => {
    const quota = await call('PATCH', `/api/v1/teams/${team}`, {
      quotas: { previewsMax: 2, appPreviewsMax: 1 },
    })
    expect(quota.status).toBe(200)
    try {
      const first = await openPreview(41, COMMIT_1)
      expect(first.row.preview_container_id).toBeTruthy()

      const secondHead = 'c'.repeat(40)
      const second = await dispatch(prEvent(42, secondHead, 'upsert'))
      expect(second.outcome).toBe('PREVIEW_BLOCKED')
      const secondRow = (
        await pool.query('select * from plane_git_previews where binding_id=$1 and pr_number=$2', [
          bindingId,
          42,
        ])
      ).rows[0]
      expect(secondRow).toMatchObject({ status: 'QUOTA_BLOCKED', preview_container_id: null })
      expect(secondRow.status_reason).toContain('App preview quota reached (1/1)')
      const noSecondContainer = await pool.query(
        'select 1 from plane_containers where team_id=$1 and name=$2',
        [team, `pr-42--${containerName}`]
      )
      expect(noSecondContainer.rows).toHaveLength(0)

      const deleted = await call('DELETE', previewsPath(`/${first.previewId}`), {})
      expect(deleted.status).toBe(200)
      expect(deleted.body.data.preview.status).toBe('DELETED')
      const retry = await call('POST', previewsPath(`/${secondRow.preview_id}/approve`), {
        headSha: secondHead,
      })
      expect(retry.status).toBe(200)
      expect(retry.body.data.outcome).toBe('PREVIEW_ENQUEUED')
      expect(retry.body.data.preview).toMatchObject({
        status: 'ACTIVE',
        headSha: secondHead,
      })
      expect(retry.body.data.preview.previewContainerId).toBeTruthy()

      const raiseApp = await call('PATCH', `/api/v1/teams/${team}`, {
        quotas: { appPreviewsMax: 2 },
      })
      expect(raiseApp.status).toBe(200)
      const third = await openPreview(43, 'd'.repeat(40))
      expect(third.row.preview_container_id).toBeTruthy()

      const raiseAppFurther = await call('PATCH', `/api/v1/teams/${team}`, {
        quotas: { appPreviewsMax: 3 },
      })
      expect(raiseAppFurther.status).toBe(200)
      const fourth = await dispatch(prEvent(44, 'e'.repeat(40), 'upsert'))
      expect(fourth.outcome).toBe('PREVIEW_BLOCKED')
      const fourthRow = (
        await pool.query('select * from plane_git_previews where binding_id=$1 and pr_number=$2', [
          bindingId,
          44,
        ])
      ).rows[0]
      expect(fourthRow).toMatchObject({ status: 'QUOTA_BLOCKED', preview_container_id: null })
      expect(fourthRow.status_reason).toContain('Team preview quota reached (2/2)')

      await pool.query(
        `update plane_git_previews
            set status='TEARDOWN_PENDING', teardown_status='DELETED', updated_at=now()
          where preview_id=$1`,
        [third.previewId]
      )
      const fifth = await dispatch(prEvent(45, 'f'.repeat(40), 'upsert'))
      expect(fifth.outcome).toBe('PREVIEW_BLOCKED')
      const fifthRow = (
        await pool.query('select * from plane_git_previews where binding_id=$1 and pr_number=$2', [
          bindingId,
          45,
        ])
      ).rows[0]
      expect(fifthRow).toMatchObject({ status: 'QUOTA_BLOCKED', preview_container_id: null })
      expect(fifthRow.status_reason).toContain('Team preview quota reached (2/2)')
    } finally {
      await deleteLivePreviews()
      await resetTeamQuotas()
    }
  })

  it('serializes concurrent app preview creation at the team cap', async () => {
    const quota = await call('PATCH', `/api/v1/teams/${team}`, {
      quotas: { previewsMax: 1, appPreviewsMax: 1 },
    })
    expect(quota.status).toBe(200)
    try {
      const [one, two] = await Promise.all([
        dispatch(prEvent(46, '2'.repeat(40), 'upsert')),
        dispatch(prEvent(47, '1'.repeat(40), 'upsert')),
      ])
      expect([one.outcome, two.outcome].sort()).toEqual(['PREVIEW_BLOCKED', 'PREVIEW_ENQUEUED'])
      const rows = await pool.query(
        `select status, preview_container_id from plane_git_previews
          where binding_id=$1 and pr_number in (46,47)`,
        [bindingId]
      )
      expect(rows.rows).toHaveLength(2)
      expect(rows.rows.filter((row: any) => row.status === 'ACTIVE')).toHaveLength(1)
      expect(rows.rows.filter((row: any) => row.status === 'QUOTA_BLOCKED')).toHaveLength(1)
      expect(rows.rows.filter((row: any) => row.preview_container_id != null)).toHaveLength(1)
      const containers = await pool.query(
        `select count(*)::int as n from plane_containers
          where team_id=$1 and name in ($2,$3) and deleted_at is null`,
        [team, `pr-46--${containerName}`, `pr-47--${containerName}`]
      )
      expect(containers.rows[0].n).toBe(1)
    } finally {
      await deleteLivePreviews()
      await resetTeamQuotas()
    }
  })

  it('expires an active app preview through the sweep and tears down its resources', async () => {
    const opened = await openPreview(51, COMMIT_1)
    const previewId = opened.previewId
    const row = opened.row
    const previewContainerId = String(row.preview_container_id)
    const hiddenEnvironmentId = String(row.hidden_environment_id)

    await pool.query(
      `update plane_git_previews set expires_at=now() - interval '1 minute' where preview_id=$1`,
      [previewId]
    )
    const report = await sweepPreviews({
      pool,
      signing: resolvePlaneSigningKey('app-preview-life-signing-secret-1'),
    })
    expect(report.failed).toBe(0)
    expect(report.marked).toBeGreaterThanOrEqual(1)

    const expired = await previewRow(previewId)
    expect(expired.status).toBe('EXPIRED')
    expect(expired.closed_at).not.toBeNull()
    const container = await pool.query(
      'select deleted_at, status from plane_containers where container_id=$1',
      [previewContainerId]
    )
    expect(container.rows[0].deleted_at).not.toBeNull()
    expect(container.rows[0].status).toBe('DELETED')
    for (const table of ['plane_hostnames', 'plane_container_secrets']) {
      const rows = await pool.query(
        `select count(*)::int as n from ${table} where container_id=$1`,
        [previewContainerId]
      )
      expect(rows.rows[0].n, table).toBe(0)
    }
    const env = await pool.query(
      'select count(*)::int as n from plane_project_environments where environment_id=$1',
      [hiddenEnvironmentId]
    )
    expect(env.rows[0].n).toBe(0)
  })

  it('idle-stops an app preview and starts the same deployment again on the next push', async () => {
    const prNumber = 52
    const previewName = `pr-${prNumber}--${containerName}`
    const opened = await openPreview(prNumber, COMMIT_1)
    const previewId = opened.previewId
    const previewContainerId = String(opened.row.preview_container_id)
    try {
      const { buildId } = await runCheckout(previewName, opened.result.deploymentId!, COMMIT_1)
      const job = await claimBuild(buildId)
      expect((await completeBuild(buildId, job.attempt, previewName)).status).toBe(200)
      const activeDeployment = (
        await pool.query(
          'select active_deployment_id, status from plane_containers where container_id=$1',
          [previewContainerId]
        )
      ).rows[0]
      expect(activeDeployment.status).toBe('ACTIVE')

      await pool.query(
        `update plane_git_preview_settings set idle_stop_after_seconds=900 where binding_id=$1`,
        [bindingId]
      )
      // Fresh activity keeps the preview running.
      await sweepPreviews({
        pool,
        signing: resolvePlaneSigningKey('app-preview-life-signing-secret-1'),
      })
      expect((await previewRow(previewId)).status).toBe('ACTIVE')
      await pool.query(
        `update plane_git_previews
            set last_activity_at=now() - interval '1 hour 1 minute'
          where preview_id=$1`,
        [previewId]
      )
      const sweep = await sweepPreviews({
        pool,
        signing: resolvePlaneSigningKey('app-preview-life-signing-secret-1'),
      })
      expect(sweep.idleStopped).toBeGreaterThanOrEqual(1)
      expect(sweep.failed).toBe(0)

      const stopped = await previewRow(previewId)
      expect(stopped.status).toBe('IDLE_STOPPED')
      const stoppedContainer = (
        await pool.query(
          'select status, active_deployment_id from plane_containers where container_id=$1',
          [previewContainerId]
        )
      ).rows[0]
      expect(stoppedContainer.status).toBe('STOPPED')
      expect(stoppedContainer.active_deployment_id).toBe(activeDeployment.active_deployment_id)
      const stopPublication = (
        await pool.query(
          `select cause from plane_publications
            where cell_id=$1 order by revision desc limit 1`,
          [cell]
        )
      ).rows[0]
      expect(stopPublication.cause).toBe('CONTAINER_STOP')

      // The next push refreshes the preview and wakes the retained deployment
      // immediately; the new head builds into a separate deployment.
      const next = await dispatch(prEvent(prNumber, COMMIT_2, 'upsert'))
      expect(next.outcome).toBe('PREVIEW_ENQUEUED')
      expect(next.previewWakeIds).toEqual([previewId])
      const woken = await previewRow(previewId)
      expect(woken).toMatchObject({ status: 'ACTIVE', head_sha: COMMIT_2 })
      const wokenContainer = (
        await pool.query(
          'select status, active_deployment_id from plane_containers where container_id=$1',
          [previewContainerId]
        )
      ).rows[0]
      expect(wokenContainer).toEqual({
        status: 'ACTIVE',
        active_deployment_id: activeDeployment.active_deployment_id,
      })
      const wakePublication = (
        await pool.query(
          `select cause from plane_publications
            where cell_id=$1 order by revision desc limit 1`,
          [cell]
        )
      ).rows[0]
      expect(wakePublication.cause).toBe('CONTAINER_START')
    } finally {
      await deleteLivePreviews()
      await pool.query(
        `update plane_git_preview_settings set idle_stop_after_seconds=86400 where binding_id=$1`,
        [bindingId]
      )
    }
  })

  it('resumes an idle-stopped app preview through the API', async () => {
    const prNumber = 53
    const previewName = `pr-${prNumber}--${containerName}`
    const opened = await openPreview(prNumber, COMMIT_1)
    const previewId = opened.previewId
    const previewContainerId = String(opened.row.preview_container_id)
    const credentialRef = 'rc_' + randomBytes(12).toString('hex')
    try {
      const { buildId } = await runCheckout(previewName, opened.result.deploymentId!, COMMIT_1)
      const job = await claimBuild(buildId)
      expect((await completeBuild(buildId, job.attempt, previewName)).status).toBe(200)
      await pool.query(
        `update plane_git_preview_settings set idle_stop_after_seconds=900 where binding_id=$1`,
        [bindingId]
      )
      await pool.query(
        `update plane_git_previews
            set last_activity_at=now() - interval '1 hour 1 minute'
          where preview_id=$1`,
        [previewId]
      )
      await sweepPreviews({
        pool,
        signing: resolvePlaneSigningKey('app-preview-life-signing-secret-1'),
      })
      expect((await previewRow(previewId)).status).toBe('IDLE_STOPPED')

      // Name a team credential scoped outside the retained deployment's
      // image: resuming re-runs that deployment, so it must be refused
      // while the credential does not cover the image.
      const activeSpec = (
        await pool.query(
          `select d.spec from plane_container_deployments d
             join plane_containers c on c.active_deployment_id=d.deployment_id
            where c.container_id=$1`,
          [previewContainerId]
        )
      ).rows[0].spec as { image: string }
      const imageRepository = String(activeSpec.image).split('@')[0]!.split('/').slice(1).join('/')
      await pool.query(
        `insert into plane_registry_credentials
           (credential_ref, team_id, name, registry, username, password, repository_prefix)
         values ($1,$2,'preview-scope',$3,'bot',$4,'zzz-narrowed/')`,
        [
          credentialRef,
          team,
          REGISTRY,
          CIPHER.encrypt('pat-preview', secretContexts.registryCredentialPassword(credentialRef)),
        ]
      )
      await pool.query(
        `update plane_container_deployments
            set spec = spec || jsonb_build_object('imageCredentialRef', $2::text)
          where deployment_id =
            (select active_deployment_id from plane_containers where container_id=$1)`,
        [previewContainerId, credentialRef]
      )
      const blocked = await call('POST', `${previewsPath()}/${previewId}/resume`, {})
      expect(blocked.status).toBe(422)
      expect(blocked.body.error?.code ?? blocked.body.code).toBe('OF_REGISTRY_CREDENTIAL_SCOPE')
      expect((await previewRow(previewId)).status).toBe('IDLE_STOPPED')
      const stoppedContainer = (
        await pool.query('select status from plane_containers where container_id=$1', [
          previewContainerId,
        ])
      ).rows[0]
      expect(stoppedContainer.status).toBe('STOPPED')

      // A deleted credential refuses the resume the same way.
      await pool.query('delete from plane_registry_credentials where credential_ref=$1', [
        credentialRef,
      ])
      const deletedBlocked = await call('POST', `${previewsPath()}/${previewId}/resume`, {})
      expect(deletedBlocked.status).toBe(422)
      expect(deletedBlocked.body.error?.code ?? deletedBlocked.body.code).toBe(
        'OF_REGISTRY_CREDENTIAL_NOT_FOUND'
      )
      expect((await previewRow(previewId)).status).toBe('IDLE_STOPPED')

      // Restoring a credential that covers the image lets the resume through.
      await pool.query(
        `insert into plane_registry_credentials
           (credential_ref, team_id, name, registry, username, password, repository_prefix)
         values ($1,$2,'preview-scope',$3,'bot',$4,$5)`,
        [
          credentialRef,
          team,
          REGISTRY,
          CIPHER.encrypt('pat-preview', secretContexts.registryCredentialPassword(credentialRef)),
          `${imageRepository.split('/')[0]}/`,
        ]
      )

      const resumed = await call('POST', `${previewsPath()}/${previewId}/resume`, {})
      expect(resumed.status).toBe(200)
      expect(resumed.body.data).toMatchObject({
        resumed: true,
        preview: { previewId, status: 'ACTIVE' },
      })
      const container = (
        await pool.query(
          'select status, active_deployment_id from plane_containers where container_id=$1',
          [previewContainerId]
        )
      ).rows[0]
      expect(container.status).toBe('ACTIVE')
      expect(container.active_deployment_id).not.toBeNull()
      const publication = (
        await pool.query(
          `select cause from plane_publications
            where cell_id=$1 order by revision desc limit 1`,
          [cell]
        )
      ).rows[0]
      expect(publication.cause).toBe('CONTAINER_START')

      const alreadyRunning = await call('POST', `${previewsPath()}/${previewId}/resume`, {})
      expect(alreadyRunning.status).toBe(200)
      expect(alreadyRunning.body.data.resumed).toBe(false)
    } finally {
      await deleteLivePreviews()
      await pool.query('delete from plane_registry_credentials where credential_ref=$1', [
        credentialRef,
      ])
      await pool.query(
        `update plane_git_preview_settings set idle_stop_after_seconds=86400 where binding_id=$1`,
        [bindingId]
      )
    }
  })

  it('reports app preview pending and success with the preview URL', async () => {
    await pool.query('delete from plane_git_commit_statuses where team_id=$1', [team])
    const prNumber = 47
    const previewName = `pr-${prNumber}--${containerName}`
    const opened = await openPreview(prNumber, COMMIT_1)
    expect(await statusesFor(opened.previewId)).toMatchObject([
      {
        state: 'pending',
        context: 'openflare/app-preview',
        target_url: `${CONSOLE_ORIGIN}/apps/${containerName}`,
      },
    ])

    const { buildId } = await runCheckout(previewName, opened.result.deploymentId!, COMMIT_1)
    expect((await statusesFor(opened.previewId)).at(-1)).toMatchObject({
      state: 'pending',
      context: 'openflare/app-preview',
      description: 'image build queued',
      target_url: `${CONSOLE_ORIGIN}/apps/${containerName}`,
    })

    const job = await claimBuild(buildId)
    const completed = await completeBuild(buildId, job.attempt, previewName)
    expect(completed.status).toBe(200)
    const success = await statusesFor(opened.previewId)
    expect(success).toEqual([
      {
        state: 'success',
        context: 'openflare/app-preview',
        description: 'app preview deployed',
        target_url: `https://${previewName}.${PREVIEW_DOMAIN}/`,
      },
    ])

    // A replayed completion is not a second state and cannot add another row.
    expect((await completeBuild(buildId, job.attempt, previewName)).status).toBe(200)
    expect(await statusesFor(opened.previewId)).toEqual(success)
  })

  it('reports a failed app preview build on the pull request', async () => {
    await pool.query('delete from plane_git_commit_statuses where team_id=$1', [team])
    const prNumber = 48
    const previewName = `pr-${prNumber}--${containerName}`
    const opened = await openPreview(prNumber, COMMIT_2)
    const { buildId } = await runCheckout(previewName, opened.result.deploymentId!, COMMIT_2)
    const job = await claimBuild(buildId)
    const failed = await failBuild(buildId, job.attempt, 'BUILD_FAILED')
    expect(failed.status).toBe(200)
    expect(await statusesFor(opened.previewId)).toEqual([
      {
        state: 'failure',
        context: 'openflare/app-preview',
        description: 'app preview build failed: BUILD_FAILED',
        target_url: `${CONSOLE_ORIGIN}/apps/${containerName}`,
      },
    ])
  })
})
