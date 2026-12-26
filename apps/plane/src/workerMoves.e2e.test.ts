/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Worker cross-cell moves (#2405): transferability blockers, dry-run planning,
 * make-before-break cutover, idempotency, target rejection/expiry, source
 * unreachability, cron ownership at cutover, render inputs, audit and
 * placement history/meter attribution. Cell ACKs are simulated over the real
 * internal desired endpoint.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import {
  OF_CELL_CAPABILITY_KEYS,
  type BundleStore,
  type SnapshotSigningContext,
} from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { sweepStuckJobs } from './jobSweeper.js'
import { workerEnvRef } from './workerEnvRefs.js'
import { databaseNow } from './testing/databaseNow.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'worker-moves-e2e-token-0123456789abcdef'
const PLANE_VERSION = 'v2.2.0'
const EDGE_TOKEN = 'worker-moves-edge-token-0123456789abcdef'
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(key.slice(key.lastIndexOf('/') + 1), body)
    return { key: key ?? `workers/v1/bundles/${digest}`, sha256: digest }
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

const ALL_CAPS: Record<string, boolean> = Object.fromEntries(
  OF_CELL_CAPABILITY_KEYS.map((key) => [key, true])
)

maybe('worker moves between cells e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let signing: SnapshotSigningContext
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const team = `wm-team-${suffix}`
  const cellA = `wm-a-${suffix}`
  const cellB = `wm-b-${suffix}`
  const cellDraining = `wm-c-${suffix}`
  const cellMissingCaps = `wm-d-${suffix}`
  const cellLostSource = `wm-lost-${suffix}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }
  let previousVersion: string | undefined

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function setTrainVersion(cellId: string, trainVersion: string) {
    await pool.query(`update plane_cells set capabilities=$2::jsonb where cell_id=$1`, [
      cellId,
      JSON.stringify({ ...ALL_CAPS, trainVersion }),
    ])
  }

  async function provisionCell(cellId: string, capabilities: unknown, status = 'ACTIVE') {
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities, status)
       values ($1,$1,$2::jsonb,$3)
       on conflict (cell_id) do update set capabilities=excluded.capabilities,status=excluded.status`,
      [cellId, JSON.stringify(capabilities), status]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cellId, sha256(TOKEN)]
    )
  }

  async function createWorker(cellId: string, name: string) {
    const res = await call('POST', `/api/v1/cells/${cellId}/workers`, {
      teamId: team,
      name,
    })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    return `${team}:${name}`
  }

  async function uploadBundle(label: string) {
    const bytes = new TextEncoder().encode(
      `export default { fetch: () => new Response(${JSON.stringify(label)}) }`
    )
    const digest = sha256(bytes)
    const uploaded = await app.request(`/api/v1/cells/${cellA}/bundles/${digest}`, {
      method: 'PUT',
      headers: auth,
      body: bytes,
    })
    expect(uploaded.status).toBe(201)
    return { digest, bytes }
  }

  async function deployWorker(
    cellId: string,
    name: string,
    options: {
      versionId?: string
      label?: string
      bindings?: unknown[]
      vars?: Record<string, unknown>
      crons?: { scheduleId: string; expression: string }[]
    } = {}
  ) {
    const workerPath = `/api/v1/cells/${cellId}/teams/${team}/workers/${name}`
    const bundle = await uploadBundle(options.label ?? `bundle-${name}-${suffix}`)
    const versionId = options.versionId ?? `v-${name}-${suffix}`
    const deployed = await call('POST', `${workerPath}/deploy`, {
      versionId,
      bundleSha256: bundle.digest,
      bundleBytes: bundle.bytes.byteLength,
      compatibilityDate: '2025-01-01',
      vars: options.vars ?? {},
      bindings: options.bindings ?? [],
      crons: options.crons ?? [],
      activate: true,
      publish: true,
    })
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    return { workerPath, versionId, bundle }
  }

  async function addVerifiedHostname(cellId: string, name: string, hostname: string) {
    const workerPath = `/api/v1/cells/${cellId}/teams/${team}/workers/${name}`
    const res = await call('POST', `${workerPath}/hostnames`, { hostname })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    await pool.query(
      `update plane_hostnames set status='VERIFIED', route_enabled=true, verified_at=now()
        where worker_id=$1 and hostname=$2`,
      [`${team}:${name}`, hostname]
    )
  }

  async function latestPublication(cellId: string): Promise<any | null> {
    const { rows } = await pool.query(
      `select revision, payload_digest, envelope_digest, ack_status, cause, envelope, expires_at
         from plane_publications where cell_id=$1 order by revision desc limit 1`,
      [cellId]
    )
    return rows[0] ?? null
  }

  async function ackPublication(
    cellId: string,
    publication: any,
    status: 'APPLIED' | 'REJECTED' | 'PARTIAL',
    reason?: string
  ) {
    const acked = await call('POST', `/api/internal/clusters/${cellId}/of/desired/ack`, {
      revision: Number(publication.revision),
      payloadDigest: publication.payload_digest,
      envelopeDigest: publication.envelope_digest,
      fenceRevision: Number(publication.revision),
      status,
      ...(reason === undefined ? {} : { reason }),
    })
    expect(acked.status, JSON.stringify(acked.body)).toBe(200)
    return acked
  }

  function desiredWorkerFromEnvelope(envelope: any, workerId: string): any | null {
    const tenants = envelope?.payload?.tenants ?? []
    for (const tenant of tenants) {
      for (const worker of tenant.workers ?? []) {
        if (worker.workerId === workerId) return worker
      }
    }
    return null
  }

  async function renderInputs(cellId: string): Promise<any> {
    const res = await app.request(`/api/internal/clusters/${cellId}/of/render-inputs`, {
      headers: auth,
    })
    expect(res.status).toBe(200)
    return res.json()
  }

  async function routeIndexCell(hostname: string): Promise<string | null> {
    const res = await app.request('/api/internal/edge/route-index', {
      headers: { authorization: `Bearer ${EDGE_TOKEN}` },
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    const route = (body.data.routes as { hostname: string; cellId: string }[]).find(
      (entry) => entry.hostname === hostname
    )
    return route?.cellId ?? null
  }

  async function moveRowCount(workerId: string): Promise<number> {
    const { rows } = await pool.query(
      'select count(*)::int as n from plane_worker_moves where worker_id=$1',
      [workerId]
    )
    return Number(rows[0].n)
  }

  async function bindGitRepository(cellId: string, name: string): Promise<string> {
    const installationId = `77${sha256(`${suffix}:installation`)
      .replace(/[^0-9]/g, '')
      .slice(0, 9)}`
    await pool.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type, status,
          private_key_secret_ref, webhook_secret_ref)
       values ($1, '5001', 'wm-acct', 'Organization', 'ACTIVE',
          'file:/run/secrets/wm-private.pem', 'env-file:WM_WEBHOOK_SECRET')
       on conflict (installation_id) do nothing`,
      [installationId]
    )
    const bindingId = sha256(`${suffix}:${name}:binding`).slice(0, 26)
    await pool.query(
      `insert into plane_git_repositories
         (binding_id, installation_id, team_id, cell_id, worker_id, worker_name,
          repo_owner, repo_name, branch)
       values ($1, $2, $3, $4, $5, $6, 'acme', $7, 'main')`,
      [bindingId, installationId, team, cellId, `${team}:${name}`, name, `wm-${name}-${suffix}`]
    )
    return bindingId
  }

  beforeAll(async () => {
    previousVersion = process.env.OPENFLARE_VERSION
    process.env.OPENFLARE_VERSION = PLANE_VERSION
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    signing = resolvePlaneSigningKey('worker-moves-signing-secret-0123456789abcdef')
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing,
      secrets: createSecretsCipher('worker-moves-secrets-key-0001'),
      activationAckTimeoutMs: 0,
    })
    await provisionCell(cellA, ALL_CAPS)
    await provisionCell(cellB, ALL_CAPS)
    await provisionCell(cellDraining, ALL_CAPS, 'DRAINING')
    // Deliberately missing cron/assets; used for target capability checks.
    await provisionCell(cellMissingCaps, { assets: true })
    await provisionCell(cellLostSource, ALL_CAPS)
    await pool.query(
      `insert into plane_edge_tokens (token_hash) values ($1) on conflict do nothing`,
      [sha256(EDGE_TOKEN)]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
  })

  afterAll(async () => {
    if (previousVersion === undefined) delete process.env.OPENFLARE_VERSION
    else process.env.OPENFLARE_VERSION = previousVersion
    await pool.end()
  })

  it('reports transferability blockers with and without a target', async () => {
    const plain = await createWorker(cellA, 'plain')
    await deployWorker(cellA, 'plain')

    const targetless = await call(
      'GET',
      `/api/v1/cells/${cellA}/teams/${team}/workers/plain/transferability`
    )
    expect(targetless.status, JSON.stringify(targetless.body)).toBe(200)
    expect(targetless.body.data).toEqual({ transferable: true, blockers: [] })

    const withTarget = await call(
      'GET',
      `/api/v1/cells/${cellA}/teams/${team}/workers/plain/transferability?target=${cellB}`
    )
    expect(withTarget.status).toBe(200)
    expect(withTarget.body.data.transferable).toBe(true)
    expect(withTarget.body.data.blockers).toEqual([])

    const draining = await call(
      'GET',
      `/api/v1/cells/${cellA}/teams/${team}/workers/plain/transferability?target=${cellDraining}`
    )
    expect(draining.status).toBe(200)
    expect(draining.body.data.transferable).toBe(false)
    expect(draining.body.data.blockers).toContainEqual(
      expect.objectContaining({ code: 'TARGET_NOT_ACTIVE' })
    )

    const missingTarget = await call(
      'GET',
      `/api/v1/cells/${cellA}/teams/${team}/workers/plain/transferability?target=no-such-cell-${suffix}`
    )
    expect(missingTarget.body.data.blockers).toContainEqual(
      expect.objectContaining({ code: 'TARGET_NOT_ACTIVE' })
    )

    // Capability check: a cron version needs the target `cron` bit.
    await createWorker(cellA, 'cron-cap')
    await deployWorker(cellA, 'cron-cap', {
      crons: [{ scheduleId: 'every-5', expression: '*/5 * * * *' }],
    })
    const missingCaps = await call(
      'GET',
      `/api/v1/cells/${cellA}/teams/${team}/workers/cron-cap/transferability?target=${cellMissingCaps}`
    )
    expect(missingCaps.status).toBe(200)
    expect(missingCaps.body.data.blockers).toContainEqual(
      expect.objectContaining({ code: 'TARGET_CAPABILITY_MISSING' })
    )

    // Name clash check: another row in the target with same team/name.
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name)
       values ($1,$2,$3,$4)`,
      [`stale-${plain}`, team, cellB, 'plain']
    )
    const clash = await call(
      'GET',
      `/api/v1/cells/${cellA}/teams/${team}/workers/plain/transferability?target=${cellB}`
    )
    expect(clash.body.data.blockers).toContainEqual(expect.objectContaining({ code: 'NAME_TAKEN' }))
    await pool.query('delete from plane_workers where id=$1', [`stale-${plain}`])

    // KV binding is a target-independent blocker.
    const namespaceId = `kvmv${suffix.replace(/[^a-z0-9]/g, '').slice(0, 20)}`
    await pool.query(
      `insert into plane_kv_namespaces (namespace_id, physical_id, team_id, cluster_id, title)
       values ($1,$2,$3,$4,'wm-kv')`,
      [namespaceId, `phys-${namespaceId}`, team, cellA]
    )
    const kvWorker = await createWorker(cellA, 'kv-bound')
    await deployWorker(cellA, 'kv-bound', {
      bindings: [{ name: 'KV', type: 'KV', resourceId: namespaceId }],
    })
    const kvReport = await call(
      'GET',
      `/api/v1/cells/${cellA}/teams/${team}/workers/kv-bound/transferability`
    )
    expect(kvReport.status).toBe(200)
    expect(kvReport.body.data.transferable).toBe(false)
    expect(kvReport.body.data.blockers).toContainEqual(
      expect.objectContaining({ code: 'KV_CELL_LOCAL', binding: 'KV' })
    )
    const kvMove = await call(
      'POST',
      `/api/v1/cells/${cellA}/teams/${team}/workers/kv-bound/move`,
      { targetCellId: cellB }
    )
    expect(kvMove.status).toBe(409)
    expect(kvMove.body.error.code).toBe('OF_WORKER_MOVE_BLOCKED')
    expect(kvMove.body.error.blockers).toContainEqual(
      expect.objectContaining({ code: 'KV_CELL_LOCAL', binding: 'KV' })
    )
    expect(await moveRowCount(kvWorker)).toBe(0)

    const noVersion = await createWorker(cellA, 'no-version')
    const noVersionReport = await call(
      'GET',
      `/api/v1/cells/${cellA}/teams/${team}/workers/no-version/transferability`
    )
    expect(noVersionReport.body.data.blockers).toContainEqual(
      expect.objectContaining({ code: 'NO_ACTIVE_VERSION' })
    )
    expect(await moveRowCount(noVersion)).toBe(0)
  })

  it('enforces the cell version gate on creation, transferability, dry run and move admission', async () => {
    const cellAhead = `wm-ahead-${suffix}`
    const cellBehind = `wm-behind-${suffix}`
    const cellWithin = `wm-within-${suffix}`
    const cellMissingVersion = `wm-noversion-${suffix}`
    await provisionCell(cellAhead, { ...ALL_CAPS, trainVersion: 'v2.3.0' })
    await provisionCell(cellBehind, { ...ALL_CAPS, trainVersion: 'v2.0.0' })
    await provisionCell(cellWithin, { ...ALL_CAPS, trainVersion: 'v2.1.9' })
    await provisionCell(cellMissingVersion, ALL_CAPS)

    const name = 'version-gate'
    const workerId = await createWorker(cellA, name)
    await deployWorker(cellA, name)
    const workerPath = `/api/v1/cells/${cellA}/teams/${team}/workers/${name}`

    for (const [cellId, pattern] of [
      [cellAhead, /ahead of the plane/],
      [cellBehind, /more than one minor version behind/],
    ] as const) {
      const created = await call('POST', `/api/v1/cells/${cellId}/workers`, {
        teamId: team,
        name: `blocked-${cellId}`,
      })
      expect(created.status).toBe(409)
      expect(created.body.error.code).toBe('OF_CELL_VERSION_SKEW')
      expect(created.body.error.message).toMatch(pattern)

      const report = await call('GET', `${workerPath}/transferability?target=${cellId}`)
      expect(report.status).toBe(200)
      expect(report.body.data.transferable).toBe(false)
      expect(report.body.data.blockers).toContainEqual(
        expect.objectContaining({
          code: 'TARGET_VERSION_SKEW',
          detail: expect.stringMatching(pattern),
        })
      )

      const dryRun = await call('POST', `${workerPath}/move`, {
        targetCellId: cellId,
        dryRun: true,
      })
      expect(dryRun.status).toBe(409)
      expect(dryRun.body.error.code).toBe('OF_WORKER_MOVE_BLOCKED')
      expect(dryRun.body.error.blockers).toContainEqual(
        expect.objectContaining({ code: 'TARGET_VERSION_SKEW' })
      )

      const move = await call('POST', `${workerPath}/move`, { targetCellId: cellId })
      expect(move.status).toBe(409)
      expect(move.body.error.code).toBe('OF_WORKER_MOVE_BLOCKED')
      expect(move.body.error.blockers).toContainEqual(
        expect.objectContaining({ code: 'TARGET_VERSION_SKEW' })
      )
      expect(await moveRowCount(workerId)).toBe(0)
    }

    for (const cellId of [cellWithin, cellMissingVersion]) {
      const report = await call('GET', `${workerPath}/transferability?target=${cellId}`)
      expect(report.body.data).toEqual({ transferable: true, blockers: [] })
      const dryRun = await call('POST', `${workerPath}/move`, {
        targetCellId: cellId,
        dryRun: true,
      })
      expect(dryRun.status, JSON.stringify(dryRun.body)).toBe(200)
      expect(dryRun.body.data.report).toEqual({ transferable: true, blockers: [] })
      const created = await call('POST', `/api/v1/cells/${cellId}/workers`, {
        teamId: team,
        name: `allowed-${cellId}`,
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
    }

    // Move admission and completion also accept a target inside the window.
    const admitted = await call('POST', `${workerPath}/move`, { targetCellId: cellWithin })
    expect(admitted.status, JSON.stringify(admitted.body)).toBe(200)
    const admittedMoveId = admitted.body.data.moveId as string
    expect(admitted.body.data.state).toBe('PENDING')
    const admittedTarget = await latestPublication(cellWithin)
    expect(admittedTarget.cause).toBe(`WORKER_MOVE_TARGET:${admittedMoveId}`)
    await ackPublication(cellWithin, admittedTarget, 'APPLIED')
    const admittedDone = await call('GET', `/api/v1/worker-moves/${admittedMoveId}`)
    expect(admittedDone.status, JSON.stringify(admittedDone.body)).toBe(200)
    expect(admittedDone.body.data.state).toBe('DONE')
    expect(
      (await pool.query('select cluster_id from plane_workers where id=$1', [workerId])).rows[0]
        .cluster_id
    ).toBe(cellWithin)
  })

  it('fails moves and cleans up target publications when target eligibility changes during a move', async () => {
    const pendingCell = `wm-pending-skew-${suffix}`
    const appliedCell = `wm-applied-skew-${suffix}`
    await provisionCell(pendingCell, { ...ALL_CAPS, trainVersion: 'v2.2.0' })
    await provisionCell(appliedCell, { ...ALL_CAPS, trainVersion: 'v2.2.0' })

    // Version changes while the move is PENDING and its target publication is
    // not acknowledged yet: reconciling fails the move and publishes cleanup.
    const pendingName = 'version-change-pending'
    const pendingId = await createWorker(cellA, pendingName)
    const pendingHost = `version-pending-${suffix}.example.test`
    await addVerifiedHostname(cellA, pendingName, pendingHost)
    await deployWorker(cellA, pendingName, {
      crons: [{ scheduleId: 'every-5', expression: '*/5 * * * *' }],
    })
    const pendingPath = `/api/v1/cells/${cellA}/teams/${team}/workers/${pendingName}`
    const pendingStarted = await call('POST', `${pendingPath}/move`, {
      targetCellId: pendingCell,
    })
    expect(pendingStarted.status, JSON.stringify(pendingStarted.body)).toBe(200)
    const pendingMoveId = pendingStarted.body.data.moveId as string
    const pendingOverlap = await latestPublication(pendingCell)
    expect(pendingOverlap.cause).toBe(`WORKER_MOVE_TARGET:${pendingMoveId}`)
    expect(desiredWorkerFromEnvelope(pendingOverlap.envelope, pendingId)).not.toBeNull()

    await setTrainVersion(pendingCell, 'v2.3.0')
    const pendingFailed = await call('GET', `/api/v1/worker-moves/${pendingMoveId}`)
    expect(pendingFailed.status, JSON.stringify(pendingFailed.body)).toBe(200)
    expect(pendingFailed.body.data.state).toBe('FAILED')
    expect(pendingFailed.body.data.reason).toContain('TARGET_VERSION_SKEW')
    expect(
      (await pool.query('select cluster_id from plane_workers where id=$1', [pendingId])).rows[0]
        .cluster_id
    ).toBe(cellA)
    expect(await routeIndexCell(pendingHost)).toBe(cellA)
    const pendingCleanup = await latestPublication(pendingCell)
    expect(pendingCleanup.cause).toBe(`WORKER_MOVE_ABORT:${pendingMoveId}`)
    expect(desiredWorkerFromEnvelope(pendingCleanup.envelope, pendingId)).toBeNull()

    // Version changes after the target publication was acknowledged and the
    // move reached TARGET_APPLIED: the final eligibility check fails the move
    // and reconciles the already-applied publication with a cleanup revision.
    const appliedName = 'version-change-applied'
    const appliedId = await createWorker(cellA, appliedName)
    const appliedHost = `version-applied-${suffix}.example.test`
    await addVerifiedHostname(cellA, appliedName, appliedHost)
    await deployWorker(cellA, appliedName)
    const appliedPath = `/api/v1/cells/${cellA}/teams/${team}/workers/${appliedName}`
    const appliedStarted = await call('POST', `${appliedPath}/move`, {
      targetCellId: appliedCell,
    })
    expect(appliedStarted.status, JSON.stringify(appliedStarted.body)).toBe(200)
    const appliedMoveId = appliedStarted.body.data.moveId as string
    const appliedOverlap = await latestPublication(appliedCell)
    expect(appliedOverlap.cause).toBe(`WORKER_MOVE_TARGET:${appliedMoveId}`)
    await ackPublication(appliedCell, appliedOverlap, 'APPLIED')
    await sweepStuckJobs(pool)
    expect(
      (await pool.query('select state from plane_worker_moves where move_id=$1', [appliedMoveId]))
        .rows[0].state
    ).toBe('TARGET_APPLIED')

    await setTrainVersion(appliedCell, 'v2.0.0')
    const appliedFailed = await call('GET', `/api/v1/worker-moves/${appliedMoveId}`)
    expect(appliedFailed.status, JSON.stringify(appliedFailed.body)).toBe(200)
    expect(appliedFailed.body.data.state).toBe('FAILED')
    expect(appliedFailed.body.data.reason).toContain('TARGET_VERSION_SKEW')
    expect(
      (await pool.query('select cluster_id from plane_workers where id=$1', [appliedId])).rows[0]
        .cluster_id
    ).toBe(cellA)
    expect(await routeIndexCell(appliedHost)).toBe(cellA)
    const appliedCleanup = await latestPublication(appliedCell)
    expect(appliedCleanup.cause).toBe(`WORKER_MOVE_ABORT:${appliedMoveId}`)
    expect(desiredWorkerFromEnvelope(appliedCleanup.envelope, appliedId)).toBeNull()
  })

  it('moves a stateless worker make-before-break with hostname, secrets, vars and crons', async () => {
    const name = 'mover'
    const workerId = await createWorker(cellA, name)
    const hostname = `mover-${suffix}.example.test`
    await addVerifiedHostname(cellA, name, hostname)
    const workerPathA = `/api/v1/cells/${cellA}/teams/${team}/workers/${name}`
    await deployWorker(cellA, name, {
      versionId: `v-mover-${suffix}`,
      vars: { GREETING: 'hello' },
      crons: [{ scheduleId: 'every-5', expression: '*/5 * * * *' }],
    })
    const secretSet = await call('PUT', `${workerPathA}/secrets/API_TOKEN`, {
      value: 's3cret-value',
    })
    expect(secretSet.status, JSON.stringify(secretSet.body)).toBe(200)

    expect(await routeIndexCell(hostname)).toBe(cellA)

    // Dry run changes nothing.
    const publicationsBefore = await pool.query(
      'select count(*)::int as n from plane_publications where cell_id=$1',
      [cellB]
    )
    const dryRun = await call('POST', `${workerPathA}/move`, {
      targetCellId: cellB,
      dryRun: true,
    })
    expect(dryRun.status, JSON.stringify(dryRun.body)).toBe(200)
    expect(dryRun.body.data.dryRun).toBe(true)
    expect(dryRun.body.data.report).toEqual({ transferable: true, blockers: [] })
    expect(dryRun.body.data.plannedPublications.map((entry: any) => entry.phase)).toEqual([
      'TARGET_OVERLAP',
      'SOURCE_REMOVAL',
      'TARGET_CUTOVER',
    ])
    expect(await moveRowCount(workerId)).toBe(0)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_publications where cell_id=$1', [
          cellB,
        ])
      ).rows[0].n
    ).toBe(publicationsBefore.rows[0].n)

    // Start the move with an Idempotency-Key header.
    const idempotencyKey = `move-key-${suffix}`
    const started = await call(
      'POST',
      `${workerPathA}/move`,
      { targetCellId: cellB },
      { ...json, 'idempotency-key': idempotencyKey }
    )
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    expect(started.body.data).toMatchObject({
      state: 'PENDING',
      sourceCellId: cellA,
      targetCellId: cellB,
      reason: null,
    })
    const moveId = started.body.data.moveId as string
    expect(moveId).toMatch(/^wmv_/)

    const retried = await call(
      'POST',
      `${workerPathA}/move`,
      { targetCellId: cellB },
      { ...json, 'idempotency-key': idempotencyKey }
    )
    expect(retried.status).toBe(200)
    expect(retried.body.data).toMatchObject({ moveId, state: 'PENDING' })
    expect(await moveRowCount(workerId)).toBe(1)

    const overlapTarget = await latestPublication(cellB)
    expect(overlapTarget.cause).toBe(`WORKER_MOVE_TARGET:${moveId}`)
    expect(overlapTarget.ack_status).toBe('PENDING')
    const overlapWorker = desiredWorkerFromEnvelope(overlapTarget.envelope, workerId)
    expect(overlapWorker).not.toBeNull()
    expect(overlapWorker.routes.map((route: any) => route.hostname)).toContain(hostname)
    expect(overlapWorker.crons ?? []).toEqual([])
    // Target render inputs already carry the worker's var and secret.
    const targetInputs = await renderInputs(cellB)
    const varRef = workerEnvRef(workerId, 'GREETING')
    const secretRef = workerEnvRef(workerId, 'API_TOKEN')
    expect(targetInputs.tenants[team].vars[varRef]).toBe('hello')
    expect(targetInputs.tenants[team].secrets[secretRef]).toBe('s3cret-value')
    // Routing and placement have not moved yet; source still owns crons.
    expect(await routeIndexCell(hostname)).toBe(cellA)
    expect(
      (await pool.query('select cluster_id from plane_workers where id=$1', [workerId])).rows[0]
        .cluster_id
    ).toBe(cellA)
    const sourceDuringOverlap = await latestPublication(cellA)
    expect(desiredWorkerFromEnvelope(sourceDuringOverlap.envelope, workerId)).not.toBeNull()
    expect(desiredWorkerFromEnvelope(sourceDuringOverlap.envelope, workerId).crons.length).toBe(1)

    // Cell B acknowledges the overlap revision.
    await ackPublication(cellB, overlapTarget, 'APPLIED')
    const done = await call('GET', `/api/v1/worker-moves/${moveId}`)
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body.data).toEqual({
      moveId,
      state: 'DONE',
      sourceCellId: cellA,
      targetCellId: cellB,
      reason: null,
    })

    // Routing, placement and old path behavior.
    expect(await routeIndexCell(hostname)).toBe(cellB)
    expect(
      (await pool.query('select cluster_id from plane_workers where id=$1', [workerId])).rows[0]
        .cluster_id
    ).toBe(cellB)
    expect((await call('GET', `${workerPathA}`)).status).toBe(404)
    const workerPathB = `/api/v1/cells/${cellB}/teams/${team}/workers/${name}`
    expect((await call('GET', workerPathB)).status).toBe(200)

    // Source desired drops the worker; target cutover publication restores crons.
    const sourceAfter = await latestPublication(cellA)
    expect(sourceAfter.cause).toBe(`WORKER_MOVE_SOURCE:${moveId}`)
    expect(desiredWorkerFromEnvelope(sourceAfter.envelope, workerId)).toBeNull()
    const targetAfter = await latestPublication(cellB)
    expect(targetAfter.cause).toBe(`WORKER_MOVE_CUTOVER:${moveId}`)
    const targetWorker = desiredWorkerFromEnvelope(targetAfter.envelope, workerId)
    expect(targetWorker).not.toBeNull()
    expect(targetWorker.routes.map((route: any) => route.hostname)).toContain(hostname)
    expect(targetWorker.crons).toHaveLength(1)
    // Only one cell's current desired state owns the cron trigger after cutover.
    expect(desiredWorkerFromEnvelope(sourceAfter.envelope, workerId)).toBeNull()
    const sourceInputsAfter = await renderInputs(cellA)
    expect(sourceInputsAfter.tenants[team]?.vars?.[varRef]).toBeUndefined()
    expect(sourceInputsAfter.tenants[team]?.secrets?.[secretRef]).toBeUndefined()

    // Placement history records the move.
    const history = await pool.query(
      'select cell_id, removed_at from plane_worker_placements where worker_id=$1 order by id',
      [workerId]
    )
    expect(history.rows.map((row: any) => [row.cell_id, row.removed_at !== null])).toEqual([
      [cellA, true],
      [cellB, false],
    ])

    // Audit records source, target and transferability report.
    const audit = await pool.query(
      `select actor_kind, details from plane_audit_events
        where action='worker.move' and details->>'moveId'=$1`,
      [moveId]
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0].actor_kind).toBe('admin')
    expect(audit.rows[0].details).toMatchObject({
      moveId,
      sourceCellId: cellA,
      targetCellId: cellB,
      report: { transferable: true, blockers: [] },
    })

    // Meter usage after cutover is accepted only from the target cell.
    // Place the window beyond the 120s placement skew so the closed source tenure is excluded.
    const windowStart = new Date(Date.now() + 130_000).toISOString()
    const windowEnd = new Date(Date.now() + 160_000).toISOString()
    const meterBody = (cell: string, seq: number) => ({
      schemaVersion: 1,
      podId: `pod-${cell}`,
      bootId: `boot-${moveId}`,
      seq,
      windowStart,
      windowEnd,
      entries: [
        {
          workerId,
          requests: 3,
          requestBytes: 100,
          responseBytes: 200,
          subrequests: {},
          cronInvocations: 0,
          errors: 0,
        },
      ],
    })
    const sourceMeter = await call(
      'POST',
      `/api/internal/clusters/${cellA}/of/meter/batch`,
      meterBody(cellA, 1)
    )
    expect(sourceMeter.status).toBe(200)
    expect(sourceMeter.body.data).toMatchObject({ accepted: 0, rejected: 1 })
    const targetMeter = await call(
      'POST',
      `/api/internal/clusters/${cellB}/of/meter/batch`,
      meterBody(cellB, 1)
    )
    expect(targetMeter.status).toBe(200)
    expect(targetMeter.body.data).toMatchObject({ accepted: 1, rejected: 0 })

    // Idempotent retry after DONE returns the same finished move; different inputs conflict.
    const finishedRetry = await call(
      'POST',
      `${workerPathA}/move`,
      { targetCellId: cellB },
      { ...json, 'idempotency-key': idempotencyKey }
    )
    expect(finishedRetry.status).toBe(200)
    expect(finishedRetry.body.data).toMatchObject({ moveId, state: 'DONE' })
    expect(await moveRowCount(workerId)).toBe(1)
    const conflicting = await call(
      'POST',
      `${workerPathA}/move`,
      { targetCellId: cellDraining },
      { ...json, 'idempotency-key': idempotencyKey }
    )
    expect(conflicting.status).toBe(409)
    expect(conflicting.body.error.code).toBe('OF_WORKER_MOVE_IDEMPOTENCY_CONFLICT')
  })

  it('increments placementGeneration on each move and keeps it stable across republishes', async () => {
    const name = 'generation-mover'
    const workerId = await createWorker(cellA, name)
    await deployWorker(cellA, name)
    const workerPathA = `/api/v1/cells/${cellA}/teams/${team}/workers/${name}`
    const workerPathB = `/api/v1/cells/${cellB}/teams/${team}/workers/${name}`

    const generationOf = async () => {
      const { rows } = await pool.query(
        'select placement_generation from plane_workers where id=$1',
        [workerId]
      )
      return Number(rows[0]?.placement_generation)
    }

    const initial = desiredWorkerFromEnvelope((await latestPublication(cellA)).envelope, workerId)
    expect(initial).not.toBeNull()
    expect('placementGeneration' in initial).toBe(false)
    expect(await generationOf()).toBe(0)

    const first = await call('POST', `${workerPathA}/move`, { targetCellId: cellB })
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    const firstMoveId = first.body.data.moveId as string
    const firstOverlap = await latestPublication(cellB)
    expect(firstOverlap.cause).toBe(`WORKER_MOVE_TARGET:${firstMoveId}`)
    const overlapWorker = desiredWorkerFromEnvelope(firstOverlap.envelope, workerId)
    expect(overlapWorker).not.toBeNull()
    expect('placementGeneration' in overlapWorker).toBe(false)

    await ackPublication(cellB, firstOverlap, 'APPLIED')
    const firstDone = await call('GET', `/api/v1/worker-moves/${firstMoveId}`)
    expect(firstDone.body.data.state).toBe('DONE')
    expect(await generationOf()).toBe(1)
    const firstCutover = await latestPublication(cellB)
    expect(firstCutover.cause).toBe(`WORKER_MOVE_CUTOVER:${firstMoveId}`)
    expect(desiredWorkerFromEnvelope(firstCutover.envelope, workerId).placementGeneration).toBe(1)

    await deployWorker(cellB, name, {
      versionId: `v-generation-redeploy-${suffix}`,
      label: `generation-redeploy-${suffix}`,
    })
    expect(await generationOf()).toBe(1)
    const redeployed = desiredWorkerFromEnvelope(
      (await latestPublication(cellB)).envelope,
      workerId
    )
    expect(redeployed.placementGeneration).toBe(1)

    const second = await call('POST', `${workerPathB}/move`, { targetCellId: cellA })
    expect(second.status, JSON.stringify(second.body)).toBe(200)
    const secondMoveId = second.body.data.moveId as string
    const secondOverlap = await latestPublication(cellA)
    expect(secondOverlap.cause).toBe(`WORKER_MOVE_TARGET:${secondMoveId}`)
    expect(desiredWorkerFromEnvelope(secondOverlap.envelope, workerId).placementGeneration).toBe(1)

    await ackPublication(cellA, secondOverlap, 'APPLIED')
    const secondDone = await call('GET', `/api/v1/worker-moves/${secondMoveId}`)
    expect(secondDone.body.data.state).toBe('DONE')
    expect(await generationOf()).toBe(2)
    const secondCutover = await latestPublication(cellA)
    expect(secondCutover.cause).toBe(`WORKER_MOVE_CUTOVER:${secondMoveId}`)
    expect(desiredWorkerFromEnvelope(secondCutover.envelope, workerId).placementGeneration).toBe(2)

    // A cell that does not report the capability would reject the unknown
    // field and refuse the whole snapshot, so the plane omits it there.
    const { placementGeneration: _omitted, ...capsWithoutGeneration } = ALL_CAPS
    await provisionCell(cellA, capsWithoutGeneration)
    try {
      await deployWorker(cellA, name, {
        versionId: `v-generation-nocap-${suffix}`,
        label: `generation-nocap-${suffix}`,
      })
      const withoutCap = desiredWorkerFromEnvelope(
        (await latestPublication(cellA)).envelope,
        workerId
      )
      expect(withoutCap).not.toBeNull()
      expect('placementGeneration' in withoutCap).toBe(false)
      expect(await generationOf()).toBe(2)
    } finally {
      await provisionCell(cellA, ALL_CAPS)
    }
  })

  it('fails on a rejected or expired target publication without moving routing', async () => {
    const rejectedName = 'rejected'
    const rejectedId = await createWorker(cellA, rejectedName)
    const rejectedHost = `rejected-${suffix}.example.test`
    await addVerifiedHostname(cellA, rejectedName, rejectedHost)
    await deployWorker(cellA, rejectedName)
    const rejectedPath = `/api/v1/cells/${cellA}/teams/${team}/workers/${rejectedName}`
    const started = await call('POST', `${rejectedPath}/move`, { targetCellId: cellB })
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    const rejectedMoveId = started.body.data.moveId as string
    const targetPub = await latestPublication(cellB)
    await ackPublication(cellB, targetPub, 'REJECTED', 'test rejection')
    const rejected = await call('GET', `/api/v1/worker-moves/${rejectedMoveId}`)
    expect(rejected.status).toBe(200)
    expect(rejected.body.data.state).toBe('FAILED')
    expect(rejected.body.data.reason).toMatch(/rejected/i)
    expect(await routeIndexCell(rejectedHost)).toBe(cellA)
    expect(
      (await pool.query('select cluster_id from plane_workers where id=$1', [rejectedId])).rows[0]
        .cluster_id
    ).toBe(cellA)
    const sourceStillHas = desiredWorkerFromEnvelope(
      (await latestPublication(cellA)).envelope,
      rejectedId
    )
    expect(sourceStillHas).not.toBeNull()
    // The failed move publishes a target cleanup revision so the cron-suppressed
    // overlap replica does not linger on the target cell.
    const rejectedCleanup = await latestPublication(cellB)
    expect(rejectedCleanup.cause).toBe(`WORKER_MOVE_ABORT:${rejectedMoveId}`)
    expect(desiredWorkerFromEnvelope(rejectedCleanup.envelope, rejectedId)).toBeNull()

    const expiredName = 'expired'
    const expiredId = await createWorker(cellA, expiredName)
    const expiredHost = `expired-${suffix}.example.test`
    await addVerifiedHostname(cellA, expiredName, expiredHost)
    await deployWorker(cellA, expiredName)
    const expiredPath = `/api/v1/cells/${cellA}/teams/${team}/workers/${expiredName}`
    const startedExpired = await call('POST', `${expiredPath}/move`, { targetCellId: cellB })
    expect(startedExpired.status, JSON.stringify(startedExpired.body)).toBe(200)
    const expiredMoveId = startedExpired.body.data.moveId as string
    const expiredPub = await latestPublication(cellB)
    await pool.query(
      `update plane_publications set expires_at = now() - interval '1 second'
        where cell_id=$1 and revision=$2`,
      [cellB, Number(expiredPub.revision)]
    )
    const expired = await call('GET', `/api/v1/worker-moves/${expiredMoveId}`)
    expect(expired.status).toBe(200)
    expect(expired.body.data.state).toBe('FAILED')
    expect(expired.body.data.reason).toMatch(/expired/i)
    expect(await routeIndexCell(expiredHost)).toBe(cellA)
    expect(
      (await pool.query('select cluster_id from plane_workers where id=$1', [expiredId])).rows[0]
        .cluster_id
    ).toBe(cellA)
    const expiredCleanup = await latestPublication(cellB)
    expect(expiredCleanup.cause).toBe(`WORKER_MOVE_ABORT:${expiredMoveId}`)
    expect(desiredWorkerFromEnvelope(expiredCleanup.envelope, expiredId)).toBeNull()
  })

  it('blocks Git-bound and previewed workers and fails a move that gains a Git binding before cutover', async () => {
    // A Git binding (and its deployment history) references
    // plane_workers(team_id, cluster_id, name) without ON UPDATE, so the
    // Worker must not be transferable while it exists.
    const gitBoundId = await createWorker(cellA, 'git-bound')
    await deployWorker(cellA, 'git-bound')
    await bindGitRepository(cellA, 'git-bound')
    const gitReport = await call(
      'GET',
      `/api/v1/cells/${cellA}/teams/${team}/workers/git-bound/transferability?target=${cellB}`
    )
    expect(gitReport.status).toBe(200)
    expect(gitReport.body.data.transferable).toBe(false)
    expect(gitReport.body.data.blockers).toContainEqual(
      expect.objectContaining({ code: 'GIT_BINDING_CELL_LOCAL' })
    )
    const gitMove = await call(
      'POST',
      `/api/v1/cells/${cellA}/teams/${team}/workers/git-bound/move`,
      { targetCellId: cellB }
    )
    expect(gitMove.status).toBe(409)
    expect(gitMove.body.error.blockers).toContainEqual(
      expect.objectContaining({ code: 'GIT_BINDING_CELL_LOCAL' })
    )
    expect(await moveRowCount(gitBoundId)).toBe(0)

    // A live version preview pins its base Worker to the preview's cell.
    const previewedId = await createWorker(cellA, 'previewed')
    const { versionId: previewedVersion } = await deployWorker(cellA, 'previewed')
    const previewId = `pv${sha256(`${suffix}:preview`).slice(0, 24)}`
    await pool.query(
      `insert into plane_version_previews
         (preview_id, team_id, cell_id, base_worker_id, base_worker_name, version_id,
          preview_worker_id, preview_worker_name, preview_version_id, hostname,
          access_mode, status, expires_at)
       values ($1,$2,$3,$4,'previewed',$5,$6,$7,$5,$8,'PUBLIC','ACTIVE',now() + interval '1 hour')`,
      [
        previewId,
        team,
        cellA,
        previewedId,
        previewedVersion,
        `${team}:previewed-pv`,
        'previewed-pv',
        `previewed-pv-${suffix}.example.test`,
      ]
    )
    const previewReport = await call(
      'GET',
      `/api/v1/cells/${cellA}/teams/${team}/workers/previewed/transferability`
    )
    expect(previewReport.body.data.blockers).toContainEqual(
      expect.objectContaining({ code: 'PREVIEW_CELL_LOCAL' })
    )
    await pool.query(`update plane_version_previews set status='DELETED' where preview_id=$1`, [
      previewId,
    ])
    const afterPreview = await call(
      'GET',
      `/api/v1/cells/${cellA}/teams/${team}/workers/previewed/transferability`
    )
    expect(afterPreview.body.data).toEqual({ transferable: true, blockers: [] })

    // A binding created while the move is in flight fails the move at the
    // cutover re-check (instead of a cutover transaction the foreign key
    // rolls back forever) and removes the target overlap replica.
    const name = 'git-late'
    const workerId = await createWorker(cellA, name)
    const hostname = `git-late-${suffix}.example.test`
    await addVerifiedHostname(cellA, name, hostname)
    await deployWorker(cellA, name, {
      crons: [{ scheduleId: 'every-5', expression: '*/5 * * * *' }],
    })
    const workerPath = `/api/v1/cells/${cellA}/teams/${team}/workers/${name}`
    const started = await call('POST', `${workerPath}/move`, { targetCellId: cellB })
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    const moveId = started.body.data.moveId as string
    const overlap = await latestPublication(cellB)
    expect(overlap.cause).toBe(`WORKER_MOVE_TARGET:${moveId}`)
    expect(desiredWorkerFromEnvelope(overlap.envelope, workerId)).not.toBeNull()

    await bindGitRepository(cellA, name)
    await ackPublication(cellB, overlap, 'APPLIED')
    const failed = await call('GET', `/api/v1/worker-moves/${moveId}`)
    expect(failed.status, JSON.stringify(failed.body)).toBe(200)
    expect(failed.body.data.state).toBe('FAILED')
    expect(failed.body.data.reason).toContain('GIT_BINDING_CELL_LOCAL')

    expect(
      (await pool.query('select cluster_id from plane_workers where id=$1', [workerId])).rows[0]
        .cluster_id
    ).toBe(cellA)
    expect(await routeIndexCell(hostname)).toBe(cellA)
    const cleanup = await latestPublication(cellB)
    expect(cleanup.cause).toBe(`WORKER_MOVE_ABORT:${moveId}`)
    expect(desiredWorkerFromEnvelope(cleanup.envelope, workerId)).toBeNull()
    const source = desiredWorkerFromEnvelope((await latestPublication(cellA)).envelope, workerId)
    expect(source).not.toBeNull()
    expect(source.crons).toHaveLength(1)

    // A later sweep leaves the finished move alone.
    const swept = await sweepStuckJobs(pool, { workerMoveSigning: signing })
    expect(swept.workerMoves.errors.filter((entry) => entry.moveId === moveId)).toEqual([])
    expect(
      (await pool.query('select state from plane_worker_moves where move_id=$1', [moveId])).rows[0]
        .state
    ).toBe('FAILED')
  })

  it('switches routing when the source never acknowledges its removal publication', async () => {
    const name = 'source-unreachable'
    const workerId = await createWorker(cellA, name)
    const hostname = `unreachable-${suffix}.example.test`
    await addVerifiedHostname(cellA, name, hostname)
    await deployWorker(cellA, name)
    const workerPath = `/api/v1/cells/${cellA}/teams/${team}/workers/${name}`
    const started = await call('POST', `${workerPath}/move`, { targetCellId: cellB })
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    const moveId = started.body.data.moveId as string
    const targetPub = await latestPublication(cellB)
    await ackPublication(cellB, targetPub, 'APPLIED')
    // Source removal is never acknowledged.
    const done = await call('GET', `/api/v1/worker-moves/${moveId}`)
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body.data).toEqual({
      moveId,
      state: 'DONE',
      sourceCellId: cellA,
      targetCellId: cellB,
      reason: null,
    })
    expect(await routeIndexCell(hostname)).toBe(cellB)
    expect(
      (await pool.query('select cluster_id from plane_workers where id=$1', [workerId])).rows[0]
        .cluster_id
    ).toBe(cellB)
    const sourceLatest = await latestPublication(cellA)
    expect(sourceLatest.cause).toBe(`WORKER_MOVE_SOURCE:${moveId}`)
    expect(sourceLatest.ack_status).toBe('PENDING')
    expect(desiredWorkerFromEnvelope(sourceLatest.envelope, workerId)).toBeNull()
  })

  it('finishes a move from a declared-lost source after the target ack without a source ack', async () => {
    const name = 'lost-source'
    const workerId = await createWorker(cellLostSource, name)
    const hostname = `lost-source-${suffix}.example.test`
    await addVerifiedHostname(cellLostSource, name, hostname)
    await deployWorker(cellLostSource, name)
    const workerPath = `/api/v1/cells/${cellLostSource}/teams/${team}/workers/${name}`

    const declared = await call('POST', `/api/v1/cells/${cellLostSource}/declare-lost`, {
      expectLastPollBefore: await databaseNow(pool),
      reason: 'host destroyed during worker move e2e',
    })
    expect(declared.status, JSON.stringify(declared.body)).toBe(200)
    const lossPublication = await latestPublication(cellLostSource)
    expect(lossPublication.cause).toBe('CELL_DECLARE_LOST')
    expect(lossPublication.envelope.payload.tenants ?? []).toEqual([])

    const started = await call('POST', `${workerPath}/move`, { targetCellId: cellB })
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    expect(started.body.data).toMatchObject({
      state: 'PENDING',
      sourceCellId: cellLostSource,
      targetCellId: cellB,
    })
    const moveId = started.body.data.moveId as string
    const overlap = await latestPublication(cellB)
    expect(overlap.cause).toBe(`WORKER_MOVE_TARGET:${moveId}`)
    expect(desiredWorkerFromEnvelope(overlap.envelope, workerId)).not.toBeNull()

    await ackPublication(cellB, overlap, 'APPLIED')
    // The source is still down and never acknowledges its removal revision.
    const done = await call('GET', `/api/v1/worker-moves/${moveId}`)
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body.data).toEqual({
      moveId,
      state: 'DONE',
      sourceCellId: cellLostSource,
      targetCellId: cellB,
      reason: null,
    })
    expect(await routeIndexCell(hostname)).toBe(cellB)
    expect(
      (await pool.query('select cluster_id from plane_workers where id=$1', [workerId])).rows[0]
        .cluster_id
    ).toBe(cellB)
    expect((await call('GET', workerPath)).status).toBe(404)
    expect((await call('GET', `/api/v1/cells/${cellB}/teams/${team}/workers/${name}`)).status).toBe(
      200
    )

    const sourceAfter = await latestPublication(cellLostSource)
    expect(sourceAfter.cause).toBe(`WORKER_MOVE_SOURCE:${moveId}`)
    expect(sourceAfter.ack_status).toBe('PENDING')
    expect(sourceAfter.envelope.payload.tenants ?? []).toEqual([])
    const targetAfter = await latestPublication(cellB)
    expect(targetAfter.cause).toBe(`WORKER_MOVE_CUTOVER:${moveId}`)
    expect(desiredWorkerFromEnvelope(targetAfter.envelope, workerId)).not.toBeNull()
  })

  it('advances active moves through the job sweeper and never fails on a signing-less sweep', async () => {
    const name = 'sweeper-moved'
    const workerId = await createWorker(cellA, name)
    await deployWorker(cellA, name)
    const workerPath = `/api/v1/cells/${cellA}/teams/${team}/workers/${name}`
    const started = await call('POST', `${workerPath}/move`, { targetCellId: cellB })
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    const moveId = started.body.data.moveId as string
    const targetPub = await latestPublication(cellB)
    await ackPublication(cellB, targetPub, 'APPLIED')

    // A sweep without signing advances PENDING -> TARGET_APPLIED and stops
    // there instead of failing the move.
    await sweepStuckJobs(pool)
    const waiting = await pool.query('select state from plane_worker_moves where move_id=$1', [
      moveId,
    ])
    expect(waiting.rows[0].state).toBe('TARGET_APPLIED')

    await sweepStuckJobs(pool, { workerMoveSigning: signing })
    const done = await pool.query('select state from plane_worker_moves where move_id=$1', [moveId])
    expect(done.rows[0].state).toBe('DONE')
    expect(
      (await pool.query('select cluster_id from plane_workers where id=$1', [workerId])).rows[0]
        .cluster_id
    ).toBe(cellB)
  })

  it('enforces workers API-key scopes on move endpoints', async () => {
    const name = 'scoped'
    await createWorker(cellA, name)
    await deployWorker(cellA, name)
    const workerPath = `/api/v1/cells/${cellA}/teams/${team}/workers/${name}`
    const readKey = await call('POST', '/api/v1/api-keys', {
      label: 'wm-read',
      scopes: ['workers:read'],
    })
    expect(readKey.status, JSON.stringify(readKey.body)).toBe(201)
    const writeKey = await call('POST', '/api/v1/api-keys', {
      label: 'wm-write',
      scopes: ['workers:write'],
    })
    expect(writeKey.status).toBe(201)
    const readToken = readKey.body.data.key.token as string
    const writeToken = writeKey.body.data.key.token as string
    expect(readToken).toMatch(/^ofk_/)
    expect(writeToken).toMatch(/^ofk_/)

    const reportWithRead = await call('GET', `${workerPath}/transferability`, undefined, {
      authorization: `Bearer ${readToken}`,
    })
    expect(reportWithRead.status).toBe(200)
    const moveWithRead = await call(
      'POST',
      `${workerPath}/move`,
      { targetCellId: cellB },
      { ...json, authorization: `Bearer ${readToken}` }
    )
    expect(moveWithRead.status).toBe(403)
    expect(moveWithRead.body.error.code).toBe('OF_API_KEY_SCOPE')

    const dryRunWithWrite = await call(
      'POST',
      `${workerPath}/move`,
      { targetCellId: cellB, dryRun: true },
      { ...json, authorization: `Bearer ${writeToken}` }
    )
    expect(dryRunWithWrite.status).toBe(200)
    const noReadWithWrite = await call('GET', `${workerPath}/transferability`, undefined, {
      authorization: `Bearer ${writeToken}`,
    })
    expect(noReadWithWrite.status).toBe(403)
  })
})
