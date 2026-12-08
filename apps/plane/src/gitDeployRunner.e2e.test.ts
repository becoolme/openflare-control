/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Cross-boundary integration coverage for GitHub push-to-deployment: a REAL
 * openflare-plane (real Postgres, real signing/secrets/stores, real admin and
 * scoped runner APIs, served over real loopback HTTP) driving a REAL
 * openflare-git-runner (real claim/heartbeat/state/artifact/deploy/complete
 * orchestration, real workspace isolation, real lease supervision, real
 * redaction). Doubles exist ONLY at true external boundaries: the GitHub API,
 * the git clone, the docker build executor, the trusted `of` verifier
 * executable (faithfully emulated against the exact artifact contract), and
 * the worker-edge probe fetch. No plane internal is ever mocked.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { serve, type ServerType } from '@hono/node-server'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { resolvePlaneSigningKey } from './signing.js'
import { DirAssetStore } from './assetStore.js'

// @ts-expect-error the git-runner ships typed-via-JSDoc .mjs modules without .d.ts
import { GitRunnerService } from '../../git-runner/lib/runner.mjs'
// @ts-expect-error the git-runner ships typed-via-JSDoc .mjs modules without .d.ts
import { PlaneClient } from '../../git-runner/lib/planeClient.mjs'
// @ts-expect-error the git-runner ships typed-via-JSDoc .mjs modules without .d.ts
import { GitArtifactPipeline } from '../../git-runner/lib/artifactPipeline.mjs'
// @ts-expect-error the git-runner ships typed-via-JSDoc .mjs modules without .d.ts
import { WorkspaceManager } from '../../git-runner/lib/workspace.mjs'
// @ts-expect-error the git-runner ships typed-via-JSDoc .mjs modules without .d.ts
import { Redactor } from '../../git-runner/lib/redaction.mjs'
// @ts-expect-error the git-runner ships typed-via-JSDoc .mjs modules without .d.ts
import { writeArtifactFixture } from '../../git-runner/test/artifactFixture.mjs'
// @ts-expect-error the git-runner ships typed-via-JSDoc .mjs modules without .d.ts
import { countLogicalBindingEntries } from '../../git-runner/lib/artifact.mjs'
// @ts-expect-error the git-runner ships typed-via-JSDoc .mjs modules without .d.ts
import { RunnerError } from '../../git-runner/lib/errors.mjs'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN_TOKEN = 'xrt-plane-admin-token-e2e-0123456789abcdef'
const RUNNER_TOKEN = 'xrt-scoped-runner-token-e2e-0123456789abcdef0'
const WEBHOOK_SECRET = 'xrt-webhook-secret-e2e-0123456789abcdef0123456789'
const SIGNING_SECRET = 'xrt-signing-secret-e2e-0123456789abcdef0123456789ab'
const CIPHER_KEY = 'xrt-secrets-cipher-key-e2e-0123456789abcdef0123456789'
const INSTALLATION_TOKEN = 'ghs_xrt_installation_token_0123456789abcdef0123456'
const SECRET_API_KEY = 'xrt-worker-secret-api-key-value-0123456789abcdef'
const SECRET_TOKEN = 'xrt-worker-secret-token-value-0123456789abcdef01'
const ALL_SECRET_MATERIAL = [
  ADMIN_TOKEN,
  RUNNER_TOKEN,
  WEBHOOK_SECRET,
  SIGNING_SECRET,
  CIPHER_KEY,
  INSTALLATION_TOKEN,
  SECRET_API_KEY,
  SECRET_TOKEN,
]
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')
let installationCounter = 4_000_000_000 + (randomBytes(2).readUInt16BE(0) % 1000)

/** Disk-backed bundle store — byte layout matches the production object store. */
class DirBundles implements BundleStore {
  constructor(private readonly root: string) {}
  private path(key: string) {
    return join(this.root, key.slice(key.lastIndexOf('/') + 1))
  }
  async put(key: string, body: Uint8Array) {
    await mkdir(this.root, { recursive: true })
    await writeFile(this.path(key), body)
    return { key, sha256: sha256(body) }
  }
  async get(key: string) {
    try {
      const body = await readFile(this.path(key))
      return {
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(body))
            controller.close()
          },
        }),
        bytes: body.byteLength,
      }
    } catch {
      return null
    }
  }
  async has(key: string): Promise<boolean> {
    try {
      await readFile(this.path(key))
      return true
    } catch {
      return false
    }
  }
}

interface FixtureIds {
  cell: string
  team: string
  worker: string
  installationId: string
  repository: string
  owner: string
  repo: string
  commitSha: string
}

interface RunnerHarness {
  service: any
  runnerId: string
  cloneCalls: any[]
  buildCalls: any[]
  statusReports: any[]
  logger: { entries: { level: string; message: string }[] }
  probeCalls: string[]
  workspaceRoot: string
}

function gate() {
  let resolveFn: (value?: unknown) => void = () => {}
  const promise = new Promise((resolve) => {
    resolveFn = resolve as (value?: unknown) => void
  })
  return { promise, release: () => resolveFn() }
}

/** Block until the gate releases or the abort signal fires (child-process semantics). */
function blockUntilReleased(
  signal: AbortSignal | undefined,
  blocker: { promise: Promise<unknown> }
) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('process killed by runner abort'))
    if (signal?.aborted) {
      reject(new Error('process killed by runner abort'))
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    blocker.promise.then(
      () => {
        signal?.removeEventListener('abort', onAbort)
        resolve(undefined)
      },
      (error) => reject(error)
    )
  })
}

async function waitFor(condition: () => Promise<boolean> | boolean, label: string, ms = 10_000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`timed out waiting for: ${label}`)
}

maybe('git push to deployment: real runner against real plane', () => {
  let pool: Pool
  let server: ServerType
  let planeUrl = ''
  let scratchRoot = ''
  const tempDirs: string[] = []

  async function admin(method: string, path: string, body?: unknown) {
    const res = await fetch(`${planeUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    scratchRoot = await mkdtemp(join(tmpdir(), 'xrt-plane-e2e-'))
    tempDirs.push(scratchRoot)
    const app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new DirBundles(join(scratchRoot, 'bundles')),
      assetStore: new DirAssetStore(join(scratchRoot, 'assets')),
      adminToken: ADMIN_TOKEN,
      secrets: createSecretsCipher(CIPHER_KEY),
      signing: resolvePlaneSigningKey(SIGNING_SECRET),
      gitRunnerToken: RUNNER_TOKEN,
      gitRunnerLeaseMs: 30_000,
      githubWebhookSecret: WEBHOOK_SECRET,
    })
    const info = await new Promise<{ port: number }>((resolveInfo) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (address) =>
        resolveInfo({ port: address.port })
      )
    })
    planeUrl = `http://127.0.0.1:${info.port}`
  })

  afterAll(async () => {
    // beforeAll may have failed before the server or pool existed (for example
    // a missing scratch database); teardown must never mask the real error.
    if (server) {
      const nodeServer = server as unknown as {
        close: (cb: () => void) => void
        closeIdleConnections?: () => void
      }
      nodeServer.closeIdleConnections?.()
      await new Promise<void>((resolveClose) => nodeServer.close(() => resolveClose()))
    }
    if (pool) await pool.end()
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    await pool.query('delete from plane_git_commit_statuses')
    await pool.query('delete from plane_git_deployment_events')
    await pool.query('delete from plane_git_deployments')
    await pool.query('delete from plane_git_repositories')
    await pool.query('delete from plane_github_installations')
  })

  /** Create cell/team/worker/installation/binding strictly through the real admin APIs. */
  async function createFixture(): Promise<FixtureIds> {
    const suffix = randomBytes(6).toString('hex')
    const cell = `xc${suffix}`
    const team = `xt${suffix}`
    const worker = `xw${suffix}`
    const installationId = String(installationCounter++)
    const owner = 'OpenFlare-Test'
    const repo = `repo-${suffix}`
    expect((await admin('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    // The reference artifact includes the numeric var N in addition to KV, Assets, Cron and a consumer.
    await pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [
      cell,
      { cron: true, assets: true, kv: true, queue: true, jsonBindings: true },
    ])
    expect(
      (await admin('POST', '/api/v1/teams', { teamId: team, name: 'Runner E2E' })).status
    ).toBe(201)
    const workerRes = await admin('POST', `/api/v1/cells/${cell}/workers`, {
      teamId: team,
      name: worker,
    })
    expect(workerRes.status).toBe(201)
    const install = await admin('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
      appId: '123456',
      accountLogin: 'openflare-test',
      accountType: 'Organization',
      privateKeySecretRef: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
      webhookSecretRef: 'env-file:GITHUB_WEBHOOK_SECRET_FILE',
    })
    expect([200, 201]).toContain(install.status)
    const binding = await admin(
      'PUT',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy/binding`,
      {
        installationId,
        repository: `${owner}/${repo}`,
        branch: 'main',
        rootDirectory: '.',
      }
    )
    expect([200, 201]).toContain(binding.status)
    // Worker secrets exist before deployment: the artifact references values,
    // never material. Written through the real admin secrets API.
    for (const [key, value] of [
      ['API_KEY', SECRET_API_KEY],
      ['TOKEN', SECRET_TOKEN],
    ] as const) {
      const res = await admin(
        'PUT',
        `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/secrets/${key}`,
        { value }
      )
      expect([200, 201]).toContain(res.status)
    }
    return {
      cell,
      team,
      worker,
      installationId,
      repository: `${owner}/${repo}`,
      owner,
      repo,
      commitSha: randomBytes(20).toString('hex'),
    }
  }

  /** Inject a real GitHub push webhook: exact raw body signed with real HMAC. */
  async function pushWebhook(fixture: FixtureIds) {
    const payload = JSON.stringify({
      ref: 'refs/heads/main',
      after: fixture.commitSha,
      repository: {
        owner: { login: fixture.owner },
        name: fixture.repo,
        full_name: `${fixture.owner}/${fixture.repo}`,
      },
      installation: { id: Number(fixture.installationId) },
      head_commit: { id: fixture.commitSha },
      commits: [{ id: fixture.commitSha, added: ['index.js'], removed: [], modified: [] }],
      sender: { login: 'octocat' },
    })
    const signature = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(payload).digest('hex')}`
    const res = await fetch(`${planeUrl}/api/integrations/github/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signature,
        'x-github-delivery': crypto.randomUUID(),
        'x-github-event': 'push',
      },
      body: payload,
    })
    const body = await res.json()
    expect(res.status).toBe(202)
    return body.data as { outcome: string; deploymentId: string }
  }

  async function jobRow(deploymentId: string) {
    const [row] = (
      await pool.query('select * from plane_git_deployments where deployment_id=$1', [deploymentId])
    ).rows
    return row
  }

  async function jobEvents(deploymentId: string) {
    return (
      await pool.query(
        'select * from plane_git_deployment_events where deployment_id=$1 order by event_id',
        [deploymentId]
      )
    ).rows
  }

  /**
   * Faithful emulation of `of artifact verify --json` as the trusted binary:
   * validates the exact payload byte set on disk (existence, digest, size, no
   * extra files) against the parsed manifest and derives the verification
   * summary from that manifest — exactly the cross-binding the runner relies
   * on. This is a double of an external binary boundary only; every byte it
   * attests is re-verified independently by the runner AND the real plane.
   */
  function verifierProcessRunner() {
    return {
      async run(_command: string, args: readonly string[], _runOptions?: { signal?: AbortSignal }) {
        const artifactDir = args[args.length - 1] as string
        const fail = (detail: string) => ({
          code: 1,
          stdout: '',
          stderr: detail,
          aborted: false,
          timedOut: false,
          outputTruncated: false,
        })
        try {
          const manifest = JSON.parse(await readFile(join(artifactDir, 'manifest.json'), 'utf8'))
          /** @type {{ path: string, sha256: string, size: number }[]} */
          const expected: { path: string; sha256: string; size: number }[] = []
          if (manifest.bundle) {
            expected.push({
              path: manifest.bundle.path,
              sha256: manifest.bundle.sha256,
              size: manifest.bundle.size,
            })
          }
          if (manifest.assets?.manifest) {
            expected.push({
              path: manifest.assets.manifest.path,
              sha256: manifest.assets.manifest.sha256,
              size: manifest.assets.manifest.size,
            })
          }
          for (const object of manifest.assets?.objects ?? []) {
            expected.push({ path: object.path, sha256: object.sha256, size: object.size })
          }
          for (const payload of expected) {
            let bytes: Buffer
            try {
              bytes = await readFile(join(artifactDir, payload.path))
            } catch {
              return fail(`missing payload: ${payload.path}`)
            }
            if (sha256(bytes) !== payload.sha256)
              return fail(`payload digest mismatch: ${payload.path}`)
            if (bytes.byteLength !== payload.size)
              return fail(`payload size mismatch: ${payload.path}`)
          }
          // Reject extra payload files, mirroring the tree-completeness rule.
          const { readdir } = await import('node:fs/promises')
          const walk = async (dir: string, prefix: string): Promise<string[]> => {
            const out: string[] = []
            for (const entry of await readdir(join(artifactDir, dir), { withFileTypes: true })) {
              const rel = prefix ? `${prefix}/${entry.name}` : entry.name
              if (entry.isDirectory()) out.push(...(await walk(join(dir, entry.name), rel)))
              else out.push(rel === 'manifest.json' ? '' : rel)
            }
            return out
          }
          const present = (await walk('.', '')).filter((p) => p !== '')
          const expectedPaths = new Set(expected.map((p) => p.path))
          const extra = present.filter((p) => !expectedPaths.has(p))
          if (extra.length > 0) return fail(`unexpected payload files: ${extra.join(',')}`)

          // Derive the summary from the verified manifest exactly like the real verifier.
          const deployment = manifest.deployment
          const bundle = manifest.bundle
          const assets = manifest.assets
          const modulesTable = manifest.modules ?? []
          const summary = {
            ok: true,
            format: 'openflare-artifact',
            schemaVersion: 1,
            artifactDigest: manifest.integrity.artifact,
            worker: manifest.worker,
            producer: manifest.producer,
            compatibility: manifest.compatibility,
            mainModule: manifest.mainModule,
            bundle: { digest: bundle.digest, sha256: bundle.sha256, size: bundle.size },
            modules: {
              moduleCount: modulesTable.length,
              moduleBytes: modulesTable.reduce((sum: number, m: any) => sum + m.size, 0),
            },
            deployment: {
              varCount: Object.keys(deployment.vars ?? {}).length,
              secretBindingCount: (deployment.secretBindings ?? []).length,
              resourceBindingCount:
                countLogicalBindingEntries(deployment.bindings ?? {}) + (assets ? 1 : 0),
              cronCount: (deployment.crons ?? []).length,
              queueConsumerCount: (deployment.queueConsumers ?? []).length,
              tailConsumerCount: (deployment.tailConsumers ?? []).length,
              streamingTailConsumerCount: (deployment.streamingTailConsumers ?? []).length,
              hasVersionMetadata: deployment.versionMetadata !== null,
              assetsRouting: deployment.assetsRouting ?? null,
              assetsRunWorkerFirstRuleCount: (deployment.assetsRunWorkerFirst ?? []).length,
            },
            assets: assets
              ? {
                  manifestSha256: assets.manifest.sha256,
                  manifestSize: assets.manifest.size,
                  fileCount: assets.manifest.files,
                  objectCount: assets.objects.length,
                  objectBytes: assets.objects.reduce((sum: number, o: any) => sum + o.size, 0),
                }
              : null,
          }
          return {
            code: 0,
            stdout: `${JSON.stringify(summary)}\n`,
            stderr: '',
            aborted: false,
            timedOut: false,
            outputTruncated: false,
          }
        } catch (error) {
          return fail(`verifier error: ${(error as Error).message}`)
        }
      },
    }
  }

  interface RunnerOptions {
    fixtureOptions?: Record<string, unknown>
    buildGate?: { promise: Promise<unknown> } | null
    verifyGate?: { promise: Promise<unknown> } | null
    probe?: 'ok' | 'hang' | 'refused' | { status: number; headers?: Record<string, string> }
    probeWindowMs?: number
    cloneError?: Error | null
    tamperBundle?: boolean
    runnerId?: string
  }

  /** A real runner wired to the real plane, doubles only at external boundaries. */
  async function makeRunner(options: RunnerOptions = {}): Promise<RunnerHarness> {
    const runnerId = options.runnerId ?? `xrt-runner-${randomBytes(4).toString('hex')}`
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'xrt-runner-ws-'))
    await chmod(workspaceRoot, 0o700)
    tempDirs.push(workspaceRoot)
    const redactor = new Redactor(ALL_SECRET_MATERIAL)
    const logger = { entries: [] as { level: string; message: string }[] }
    for (const level of ['info', 'warn', 'error'] as const) {
      ;(logger as any)[level] = (message: string) => logger.entries.push({ level, message })
    }
    const cloneCalls: any[] = []
    const buildCalls: any[] = []
    const statusReports: any[] = []
    const probeCalls: string[] = []
    const planeClient = new PlaneClient({
      baseUrl: planeUrl,
      token: RUNNER_TOKEN,
      timeoutMs: 10_000,
    })
    const pipeline = new GitArtifactPipeline({
      planeClient,
      runnerId,
      ofBinary: await (async () => {
        const binDir = join(scratchRoot, `of-bin-${runnerId}`)
        await mkdir(binDir, { recursive: true })
        const bin = join(binDir, 'of')
        await writeFile(bin, '#!/bin/sh\nexit 2\n')
        await chmod(bin, 0o755)
        return bin
      })(),
      processRunner: verifierProcessRunner(),
      verifyTimeoutMs: 10_000,
      workerBaseDomain: 'workers.example.test',
      probeTimeoutMs: 2_000,
      probeWindowMs: options.probeWindowMs ?? 5_000,
      fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
        const target =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        probeCalls.push(target)
        if (options.probe === 'refused') {
          // The cell serving the worker is offline: TCP connect is refused.
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
          })
        }
        if (options.probe === 'hang') {
          return await new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal
            if (signal?.aborted) {
              reject(new Error('probe aborted'))
              return
            }
            signal?.addEventListener('abort', () => reject(new Error('probe aborted')), {
              once: true,
            })
          })
        }
        if (typeof options.probe === 'object' && options.probe !== null) {
          return new Response('worker response', {
            status: options.probe.status,
            headers: options.probe.headers ?? {},
          })
        }
        return new Response('worker response', { status: 200 })
      },
      redactor,
      logger,
      hostEnv: {},
    })
    const service = new GitRunnerService({
      config: {
        planeUrl,
        bearerToken: RUNNER_TOKEN,
        bearerTokenName: 'GIT_RUNNER_TOKEN',
        runnerId,
        pollIntervalMs: 25,
        heartbeatIntervalMs: 25,
        leaseMarginMs: 500,
        planeTimeoutMs: 10_000,
        githubTimeoutMs: 1_000,
        githubAppId: '123456',
        githubPrivateKey: 'unused-external-double',
        githubApiUrl: 'http://github-api.invalid',
        commitStatusEnabled: true,
        consoleBaseUrl: 'https://console.example.test',
        workspaceRoot,
        gitBinary: 'git',
        cloneTimeoutMs: 5_000,
        builderImage: 'openflare-git-builder:test',
        dockerBinary: 'docker',
        ofBinary: 'unused',
        artifactVerifyTimeoutMs: 10_000,
        workerBaseDomain: 'workers.example.test',
        verifyProbeTimeoutMs: 2_000,
        verifyProbeWindowMs: 5_000,
        build: {
          cpus: '1',
          memory: '512m',
          pidsLimit: 128,
          timeoutMs: 5_000,
          outputLimitBytes: 4096,
          networkEgress: 'internal',
          user: null,
        },
      },
      planeClient,
      githubClient: {
        async createInstallationToken(installationId: string) {
          return {
            token: INSTALLATION_TOKEN,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            installationId,
          }
        },
        async createCommitStatus(input: unknown) {
          statusReports.push(input)
        },
      },
      cloner: {
        async cloneExactCommit(input: unknown) {
          cloneCalls.push(input)
          if (options.cloneError) throw options.cloneError
          const typed = input as { destination: string; signal?: AbortSignal }
          await mkdir(typed.destination, { recursive: true })
          await writeFile(join(typed.destination, 'worker.js'), '// cloned source\n')
        },
      },
      buildExecutor: {
        async execute(input: { artifactDir: string; signal?: AbortSignal }) {
          buildCalls.push(input)
          if (options.buildGate) await blockUntilReleased(input.signal, options.buildGate)
          if (options.verifyGate) {
            // The verifier runs inside the artifact pipeline, not the build;
            // this gate instead blocks the build phase when requested.
          }
          // The build container writes the artifact tree into the nested
          // artifact directory — the exact contract the runner relies on.
          const artifactRoot = join(input.artifactDir, 'artifact')
          await mkdir(artifactRoot, { recursive: true })
          const fixture = await writeArtifactFixture(artifactRoot, {
            withAssets: true,
            workerName: (input as any).job.workerName,
            ...(options.fixtureOptions ?? {}),
          })
          if (options.tamperBundle) {
            const bundlePath = join(artifactRoot, `bundle/${fixture.bundleDigest}`)
            const bytes = await readFile(bundlePath)
            bytes.writeUInt8(bytes.readUInt8(0) ^ 0xff, 0)
            await writeFile(bundlePath, bytes)
          }
          return {}
        },
      },
      artifactPipeline: pipeline,
      workspaceManager: new WorkspaceManager({ rootDir: join(workspaceRoot, 'jobs') }),
      redactor,
      logger,
    })
    return {
      service,
      runnerId,
      cloneCalls,
      buildCalls,
      statusReports,
      logger,
      probeCalls,
      workspaceRoot,
    }
  }

  async function objectCounts() {
    const bundles = (await pool.query('select count(*)::int as n from plane_bundle_objects'))
      .rows[0].n
    const assets = (await pool.query('select count(*)::int as n from plane_asset_objects')).rows[0]
      .n
    return { bundles, assets }
  }

  function assertNoSecretMaterial(text: string, context: string) {
    for (const secret of ALL_SECRET_MATERIAL) {
      expect(text.includes(secret), `${context} must not contain secret material`).toBe(false)
      expect(
        text.includes(encodeURIComponent(secret)),
        `${context} must not contain encoded secret material`
      ).toBe(false)
    }
  }

  it('happy path: real push webhook → real runner → active version, honest events, exact bytes', async () => {
    const fixture = await createFixture()
    const accepted = await pushWebhook(fixture)
    expect(accepted.outcome).toBe('ENQUEUED')
    const deploymentId = accepted.deploymentId
    expect((await jobRow(deploymentId)).status).toBe('QUEUED')

    const harness = await makeRunner()
    const result = await harness.service.runOnce()
    expect(result).toMatchObject({ claimed: true, outcome: 'succeeded', deploymentId })

    const logsPath = `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${fixture.worker}/git-deploy/jobs/${deploymentId}/logs`
    const archived = await admin('GET', logsPath)
    expect(archived.body.data.logs.map((log: any) => log.stage)).toEqual([
      'artifact',
      'upload',
      'deploy',
      'verify',
    ])
    for (const stage of ['artifact', 'upload', 'deploy', 'verify']) {
      const detail = await admin('GET', logsPath + '/1/' + stage)
      expect(detail.body.data.log.stdout.length).toBeGreaterThan(0)
      assertNoSecretMaterial(JSON.stringify(detail.body), 'stage archive')
    }
    expect((await admin('GET', logsPath + '/1/upload')).body.data.log.stdout).toContain(
      'bundleBytes'
    )
    expect(
      (
        await admin(
          'GET',
          logsPath.replace('/teams/' + fixture.team + '/', '/teams/other/') + '/1/artifact'
        )
      ).status
    ).toBe(404)

    // Exact clone contract: repository coordinates, commit, isolated destination.
    expect(harness.cloneCalls).toHaveLength(1)
    expect(harness.cloneCalls[0]).toMatchObject({
      owner: fixture.owner,
      repo: fixture.repo,
      commitSha: fixture.commitSha,
      installationToken: INSTALLATION_TOKEN,
    })
    expect(String(harness.cloneCalls[0].destination)).toContain(harness.workspaceRoot)

    // Terminal job state with exact activation coordinates.
    const row = await jobRow(deploymentId)
    expect(row.status).toBe('SUCCEEDED')
    expect(row.runner_id).toBe(harness.runnerId)
    expect(row.attempt_count).toBe(1)
    expect(row.error_code).toBeNull()
    expect(row.finished_at).not.toBeNull()
    expect(row.version_id).toBe(`gd-${deploymentId}-1`)
    expect(row.artifact_digest).toMatch(/^[0-9a-f]{64}$/)
    expect(Number(row.plane_revision)).toBeGreaterThanOrEqual(1)

    // Honest lifecycle audit: every transition exactly once, in order.
    const events = await jobEvents(deploymentId)
    expect(events.map((e: any) => e.state)).toEqual([
      'QUEUED',
      'CLONING',
      'BUILDING',
      'UPLOADING',
      'UPLOADING',
      'DEPLOYING',
      'VERIFYING',
      'SUCCEEDED',
    ])
    expect(events.map((e: any) => e.step)).toEqual([
      'queue',
      'claim',
      'build',
      'artifact',
      'resolve-resources',
      'deploy',
      'deploy',
      'complete',
    ])

    // Worker is active with the exact version; bindings resolve to real resources.
    const workerRes = await admin(
      'GET',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${fixture.worker}`
    )
    expect(workerRes.body.data.worker.activeVersionId).toBe(row.version_id)
    const [version] = (
      await pool.query('select * from plane_versions where version_id=$1 and worker_id=$2', [
        row.version_id,
        `${fixture.team}:${fixture.worker}`,
      ])
    ).rows
    expect(version).toBeTruthy()
    const versionDoc = version.row
    const bindings: any[] = versionDoc.bindings ?? []
    const cache = bindings.find((b) => b.name === 'CACHE')
    expect(cache?.type).toBe('KV')
    const assets = bindings.find((b) => b.name === 'ASSETS')
    expect(assets?.type).toBe('ASSETS')
    // The logical KV namespace and queue consumer were provisioned by the real
    // transactional resolution; durable rows exist in team/cell scope.
    const [kv] = (
      await pool.query('select * from plane_kv_namespaces where team_id=$1 and title=$2', [
        fixture.team,
        'cache-namespace',
      ])
    ).rows
    expect(kv).toBeTruthy()
    expect(cache.resourceId).toBe(kv.namespace_id)
    const queueConsumers: any[] = versionDoc.queueConsumers ?? []
    expect(queueConsumers.map((c) => c.queueName ?? c.queue)).toEqual(['jobs'])

    // Exact uploaded bytes: the stored bundle is byte-identical and digest-matches.
    const [bundleObject] = (await pool.query('select * from plane_bundle_objects')).rows.filter(
      (r: any) => r.digest === version.bundle_sha256
    )
    expect(bundleObject).toBeTruthy()
    const assetCount = (
      await pool.query('select count(*)::int as n from plane_asset_objects where team_id=$1', [
        fixture.team,
      ])
    ).rows[0].n
    expect(assetCount).toBe(2)

    // Publication exists at the recorded revision.
    const [publication] = (
      await pool.query(
        'select revision from plane_publications where cell_id=$1 order by revision desc limit 1',
        [fixture.cell]
      )
    ).rows
    expect(Number(publication.revision)).toBe(Number(row.plane_revision))

    // Commit statuses now travel through the plane outbox. With no delivery
    // worker running during the job, intermediate states coalesce onto the
    // latest payload; one successful delivery is enough.
    for (let index = 0; index < 5; index += 1) {
      const delivered = await harness.service.runCommitStatusOnce()
      if (!delivered.claimed) break
    }
    expect(harness.statusReports.map((s: any) => s.state)).toEqual(['success'])
    const statusRows = (
      await pool.query(
        'select state, status from plane_git_commit_statuses where deployment_id=$1',
        [deploymentId]
      )
    ).rows
    expect(statusRows).toEqual([{ state: 'success', status: 'delivered' }])

    // The probe hit the worker hostname derived from the real coordinates.
    expect(harness.probeCalls.some((u) => u.includes(fixture.worker))).toBe(true)

    // Completion metadata is probe-derived and contains no secret material.
    const completeEvent = events[events.length - 1]
    assertNoSecretMaterial(JSON.stringify(completeEvent.metadata), 'completion metadata')
    assertNoSecretMaterial(JSON.stringify(events), 'deployment events')
    for (const entry of harness.logger.entries) assertNoSecretMaterial(entry.message, 'runner log')
  })

  it('artifact tampering fails verification before any resolve/upload/deploy', async () => {
    const fixture = await createFixture()
    const { deploymentId } = await pushWebhook(fixture)
    const before = await objectCounts()
    const harness = await makeRunner({ tamperBundle: true })
    const result = await harness.service.runOnce()
    expect(result.outcome).toBe('failed')
    expect(result.errorCode).toBe('ARTIFACT_VERIFY_FAILED')
    expect(await objectCounts()).toEqual(before)
    const row = await jobRow(deploymentId)
    expect(row.status).toBe('FAILED')
    expect(row.error_code).toBe('ARTIFACT_VERIFY_FAILED')
    const failedCapture = await pool.query(
      "select stderr from plane_git_stage_logs where deployment_id=$1 and stage='artifact'",
      [deploymentId]
    )
    expect(failedCapture.rows[0]?.stderr).toBeTruthy()
    // Nothing external happened: no resources, no uploads, no version.
    expect(
      (
        await pool.query('select count(*)::int as n from plane_kv_namespaces where team_id=$1', [
          fixture.team,
        ])
      ).rows[0].n
    ).toBe(0)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_versions where worker_id=$1', [
          `${fixture.team}:${fixture.worker}`,
        ])
      ).rows[0].n
    ).toBe(0)
    const events = await jobEvents(deploymentId)
    expect(events.some((e: any) => e.step === 'deploy')).toBe(false)
  })

  it('unsupported logical binding: transactional resolution rejection, precise failure, zero bytes uploaded', async () => {
    const fixture = await createFixture()
    const { deploymentId } = await pushWebhook(fixture)
    const harness = await makeRunner({
      fixtureOptions: {
        customize: (manifest: any) => {
          manifest.deployment.bindings.hyperdrive = { HYPER: 'db-config' }
        },
      },
    })
    const before = await objectCounts()
    const result = await harness.service.runOnce()
    expect(result.outcome).toBe('failed')
    expect(result.errorCode).toBe('PLANE_API_ERROR')
    expect(await objectCounts()).toEqual(before)
    const row = await jobRow(deploymentId)
    expect(row.status).toBe('FAILED')
    expect(row.error_code).toBe('PLANE_API_ERROR')
    const failEvent = (await jobEvents(deploymentId)).find((e: any) => e.state === 'FAILED')
    expect(failEvent).toBeTruthy()
    expect(failEvent.metadata.planeCode).toBeDefined()
    // Transactional rejection: not even the resolvable KV/queue resources persist.
    expect(
      (
        await pool.query('select count(*)::int as n from plane_kv_namespaces where team_id=$1', [
          fixture.team,
        ])
      ).rows[0].n
    ).toBe(0)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_versions where worker_id=$1', [
          `${fixture.team}:${fixture.worker}`,
        ])
      ).rows[0].n
    ).toBe(0)
  })

  it('cancellation before activation: exact CANCELED terminal state, nothing deployed', async () => {
    const fixture = await createFixture()
    const { deploymentId } = await pushWebhook(fixture)
    const buildGate = gate()
    const harness = await makeRunner({ buildGate })
    const running = harness.service.runOnce()
    await waitFor(async () => (await jobRow(deploymentId))?.status === 'BUILDING', 'BUILDING state')
    // Operator cancellation through the real admin API while the build executes.
    const cancel = await admin(
      'POST',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${fixture.worker}/git-deploy/jobs/${deploymentId}/cancel`,
      {}
    )
    expect([200, 202]).toContain(cancel.status)
    buildGate.release()
    const result = await running
    expect(result.outcome).toBe('failed')
    expect(result.errorCode).toBe('CANCELED')
    const row = await jobRow(deploymentId)
    expect(row.status).toBe('CANCELED')
    expect(row.error_code).toBe('CANCELED')
    expect(
      (
        await pool.query('select count(*)::int as n from plane_versions where worker_id=$1', [
          `${fixture.team}:${fixture.worker}`,
        ])
      ).rows[0].n
    ).toBe(0)
  })

  it('cancellation after activation: typed manual-review failure, activation retained', async () => {
    const fixture = await createFixture()
    const { deploymentId } = await pushWebhook(fixture)
    const harness = await makeRunner({ probe: 'hang' })
    const running = harness.service.runOnce()
    await waitFor(
      async () => (await jobRow(deploymentId))?.status === 'VERIFYING',
      'VERIFYING state'
    )
    const cancel = await admin(
      'POST',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${fixture.worker}/git-deploy/jobs/${deploymentId}/cancel`,
      {}
    )
    expect([200, 202]).toContain(cancel.status)
    const result = await running
    expect(result.outcome).toBe('failed')
    expect(result.errorCode).toBe('DEPLOY_COMPLETED_DURING_CANCEL')
    const row = await jobRow(deploymentId)
    expect(row.status).toBe('FAILED')
    expect(row.error_code).toBe('DEPLOY_COMPLETED_DURING_CANCEL')
    expect(row.version_id).toBe(`gd-${deploymentId}-1`)
    // The activation is durably live — cancellation after the point of no
    // return never rolls back externally visible state.
    const workerRes = await admin(
      'GET',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${fixture.worker}`
    )
    expect(workerRes.body.data.worker.activeVersionId).toBe(row.version_id)
  })

  it('lease loss during build: requeue, second runner succeeds exactly once, first runner rejected', async () => {
    const fixture = await createFixture()
    const { deploymentId } = await pushWebhook(fixture)
    const buildGate = gate()
    const runner1 = await makeRunner({ buildGate, runnerId: 'xrt-runner-one' })
    const first = runner1.service.runOnce()
    await waitFor(async () => (await jobRow(deploymentId))?.status === 'BUILDING', 'BUILDING state')
    // Force the lease expiry clock (direct SQL — time travel, not plane mocking).
    await pool.query(
      `update plane_git_deployments set lease_expires_at=now()-interval '1 second' where deployment_id=$1`,
      [deploymentId]
    )
    // A second runner's claim reconciles the expiry (requeue: BUILDING is a
    // local phase) and picks the job up in one transaction.
    const runner2 = await makeRunner({ runnerId: 'xrt-runner-two' })
    const second = runner2.service.runOnce()
    // The first runner is never unblocked manually: its own heartbeat observes
    // the ownership loss and aborts the in-flight build — the realistic path.
    const [result1, result2] = await Promise.all([first, second])
    expect(result2).toMatchObject({ outcome: 'succeeded', deploymentId })
    expect(result1.outcome).toBe('failed')
    expect(result1.errorCode).toBe('RUNNER_LEASE_LOST')
    expect(result1.failureReported).toBe(false)
    const row = await jobRow(deploymentId)
    expect(row.status).toBe('SUCCEEDED')
    expect(row.runner_id).toBe('xrt-runner-two')
    expect(row.attempt_count).toBe(2)
    expect(row.version_id).toBe(`gd-${deploymentId}-2`)
    // Exactly one activation, exactly one event stream, honest requeue audit.
    expect(
      (
        await pool.query('select count(*)::int as n from plane_versions where worker_id=$1', [
          `${fixture.team}:${fixture.worker}`,
        ])
      ).rows[0].n
    ).toBe(1)
    const events = await jobEvents(deploymentId)
    expect(
      events.some((e: any) => e.step === 'lease-expired' || /lease/i.test(e.message ?? ''))
    ).toBe(true)
    expect(events.filter((e: any) => e.step === 'complete')).toHaveLength(1)
  })

  it('lease loss during upload: honest terminal failure instead of re-execution', async () => {
    const fixture = await createFixture()
    const { deploymentId } = await pushWebhook(fixture)
    const verifyBlock = gate()
    const base = verifierProcessRunner()
    const blockingVerifier = {
      async run(command: string, args: readonly string[], runOptions?: { signal?: AbortSignal }) {
        await blockUntilReleased(runOptions?.signal, verifyBlock)
        return base.run(command, args, runOptions)
      },
    }
    const harness = await makeRunner({ runnerId: 'xrt-runner-alpha' })
    // Rewire the pipeline's verifier to the blocking double.
    ;(harness.service as any).artifactPipeline.processRunner = blockingVerifier
    const running = harness.service.runOnce()
    await waitFor(
      async () => (await jobRow(deploymentId))?.status === 'UPLOADING',
      'UPLOADING state'
    )
    await pool.query(
      `update plane_git_deployments set lease_expires_at=now()-interval '1 second' where deployment_id=$1`,
      [deploymentId]
    )
    // Trigger lease reconciliation through a real claim attempt by another runner.
    const observer = await makeRunner({ runnerId: 'xrt-runner-beta' })
    const observeResult = await observer.service.runOnce()
    verifyBlock.release()
    const result = await running
    expect(observeResult.claimed).toBe(false)
    expect(result.outcome).toBe('failed')
    expect(['RUNNER_LEASE_LOST', 'PLANE_API_ERROR']).toContain(result.errorCode)
    const row = await jobRow(deploymentId)
    // UPLOADING is an externally visible phase: honest terminal failure, never re-execution.
    expect(row.status).toBe('FAILED')
    expect(row.error_code).toBe('RUNNER_LEASE_EXPIRED')
    expect(
      (
        await pool.query('select count(*)::int as n from plane_versions where worker_id=$1', [
          `${fixture.team}:${fixture.worker}`,
        ])
      ).rows[0].n
    ).toBe(0)
  })

  it('cell offline during deploy: verification exhausts its window and the job ends FAILED with a reason', async () => {
    const fixture = await createFixture()
    const { deploymentId } = await pushWebhook(fixture)
    const harness = await makeRunner({ probe: 'refused', probeWindowMs: 1_500 })
    const result = await harness.service.runOnce()
    expect(result.outcome).toBe('failed')
    expect(result.errorCode).toBe('DEPLOY_VERIFICATION_FAILED')
    const row = await jobRow(deploymentId)
    // Terminal and visible: never left VERIFYING, never fabricated success.
    expect(row.status).toBe('FAILED')
    expect(row.error_code).toBe('DEPLOY_VERIFICATION_FAILED')
    expect(row.error_message).toMatch(/not reachable/)
    expect(row.finished_at).not.toBeNull()
    expect(harness.probeCalls.length).toBeGreaterThan(0)
    const events = await jobEvents(deploymentId)
    expect(events.at(-1)).toMatchObject({ state: 'FAILED' })
  })

  it('operator redeploy after failure: fresh queued deployment succeeds with exact coordinates', async () => {
    const fixture = await createFixture()
    const first = await pushWebhook(fixture)
    const tampered = await makeRunner({ tamperBundle: true })
    expect((await tampered.service.runOnce()).outcome).toBe('failed')
    expect((await jobRow(first.deploymentId)).status).toBe('FAILED')
    const redeploy = await admin(
      'POST',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/workers/${fixture.worker}/git-deploy/redeploy`,
      {}
    )
    expect(redeploy.status).toBe(201)
    const newDeploymentId = redeploy.body.data.job?.deploymentId ?? redeploy.body.data.deploymentId
    expect(newDeploymentId).toBeTruthy()
    expect(newDeploymentId).not.toBe(first.deploymentId)
    const harness = await makeRunner()
    const result = await harness.service.runOnce()
    expect(result).toMatchObject({ outcome: 'succeeded', deploymentId: newDeploymentId })
    const row = await jobRow(newDeploymentId)
    expect(row.status).toBe('SUCCEEDED')
    expect(row.commit_sha).toBe(fixture.commitSha)
    expect(row.version_id).toBe(`gd-${newDeploymentId}-1`)
  })

  it('failure records and logs redact every secret class end-to-end', async () => {
    const fixture = await createFixture()
    const { deploymentId } = await pushWebhook(fixture)
    const harness = await makeRunner({
      cloneError: new RunnerError(
        'GIT_CLONE_FAILED',
        `clone failed for token ${INSTALLATION_TOKEN} runner ${RUNNER_TOKEN} admin ${ADMIN_TOKEN} webhook ${WEBHOOK_SECRET} secrets ${SECRET_API_KEY} ${SECRET_TOKEN}`
      ),
    })
    const result = await harness.service.runOnce()
    expect(result.outcome).toBe('failed')
    expect(result.errorCode).toBe('GIT_CLONE_FAILED')
    expect(result.failureReported).toBe(true)
    const row = await jobRow(deploymentId)
    expect(row.status).toBe('FAILED')
    assertNoSecretMaterial(String(row.error_message ?? ''), 'job error message')
    const events = await jobEvents(deploymentId)
    assertNoSecretMaterial(JSON.stringify(events), 'failure events')
    for (const entry of harness.logger.entries) assertNoSecretMaterial(entry.message, 'runner log')
    // The secrets ARE present in the original failure — the pipeline redacted them.
    expect(events.some((e: any) => e.state === 'FAILED')).toBe(true)
  })
})
