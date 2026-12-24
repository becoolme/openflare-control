/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Bundle retention failure atomicity, byte-delete retry and stale quota-claim
 * reconciliation. Requires DATABASE_URL; skipped otherwise.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { buildRuntimeBundle, bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { uploadPlaneBundle } from './admin/bundles.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { deleteFailedDeployBytes, pruneBundleObjects } from './bundleRetention.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'bundle-retention-token-0123456789'
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  failNextDeletes = 0
  readonly failingKeys = new Set<string>()
  beforeDelete?: (key: string) => Promise<void> | void

  async put(key: string, body: Uint8Array) {
    this.objects.set(key, body)
    return { key, sha256: sha256(body) }
  }
  async has(key: string) {
    return this.objects.has(key)
  }
  async delete(key: string) {
    await this.beforeDelete?.(key)
    if (this.failingKeys.has(key)) throw new Error('injected persistent bundle delete failure')
    if (this.failNextDeletes > 0) {
      this.failNextDeletes -= 1
      throw new Error('injected bundle delete failure')
    }
    this.objects.delete(key)
  }
  async get(key: string) {
    const body = this.objects.get(key)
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

const sourceText = (label: string) =>
  `// ${label}\nexport default { fetch() { return new Response('ok') } }\n`
const sourceBody = (label: string) => ({
  modules: [{ name: 'main.js', type: 'esModule', text: sourceText(label) }],
  compatibilityDate: '2025-04-01',
  compatibilityFlags: ['nodejs_compat'],
})
const expectedBundle = (label: string) =>
  buildRuntimeBundle({
    mainModule: 'main.js',
    modules: [{ name: 'main.js', type: 'esModule', text: sourceText(label) }],
    compatibilityDate: '2025-04-01',
    compatibilityFlags: ['nodejs_compat'],
  })

maybe('bundle retention failure handling', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const bundles = new MemoryBundles()
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const quotaLabel = `atomic-${suffix}`
  /** Exactly one deploy-source bundle built from `quotaLabel`. */
  const QUOTA = expectedBundle(quotaLabel).bytes.length
  const worker = 'app'
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: bundles,
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('bundle-retention-signing-secret-0123456789'),
      secrets: createSecretsCipher('bundle-retention-secrets-key-001'),
      teamBundleQuotaBytes: QUOTA,
    })
  }, 60_000)
  afterAll(async () => {
    await pool.end()
  })

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers = json
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function provision(targetCell: string, targetTeam: string) {
    expect((await call('POST', '/api/v1/cells', { cellId: targetCell })).status).toBe(201)
    expect(
      (await call('POST', '/api/v1/teams', { teamId: targetTeam, name: targetTeam })).status
    ).toBe(201)
    expect(
      (
        await call('POST', `/api/v1/cells/${targetCell}/workers`, {
          teamId: targetTeam,
          name: worker,
        })
      ).status
    ).toBe(201)
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities)
       values ($1,$1,$2::jsonb)
       on conflict (cell_id) do update set capabilities=$2::jsonb`,
      [targetCell, JSON.stringify({ cron: true, assets: true, kv: true, jsonBindings: true })]
    )
  }

  const claimRows = async (teamId: string, digest: string) =>
    Number(
      (
        await pool.query(
          'select count(*)::int as n from plane_team_bundles where team_id=$1 and digest=$2',
          [teamId, digest]
        )
      ).rows[0].n
    )
  const bundleRow = async (digest: string) =>
    (await pool.query('select bytes from plane_bundle_objects where digest=$1', [digest]))
      .rows[0] as { bytes: string } | undefined
  const deletionRows = async (digest: string) =>
    Number(
      (
        await pool.query(
          'select count(*)::int as n from plane_bundle_object_deletions where digest=$1',
          [digest]
        )
      ).rows[0].n
    )

  async function insertPublicationReference(
    cellId: string,
    teamId: string,
    digest: string,
    reference: 'active' | 'trafficSplit' = 'active'
  ) {
    const primaryDigest = sha256(`primary-${cellId}-${digest}`)
    const worker =
      reference === 'trafficSplit'
        ? {
            activeVersion: { versionId: 'v-primary', artifactDigest: primaryDigest },
            trafficSplit: [
              { versionId: 'v-primary', artifactDigest: primaryDigest, percentage: 95 },
              { versionId: 'v-live', artifactDigest: digest, percentage: 5 },
            ],
          }
        : { activeVersion: { versionId: 'v-live', artifactDigest: digest } }
    await pool.query(
      `insert into plane_publications
         (cell_id,revision,envelope,payload_digest,envelope_digest,cause,issued_at,expires_at)
       values ($1,1,$2::jsonb,$3,$4,'TEST',now(),now()+interval '1 hour')`,
      [
        cellId,
        JSON.stringify({
          payload: {
            tenants: [
              {
                tenantId: teamId,
                workers: [worker],
              },
            ],
          },
        }),
        'a'.repeat(64),
        'b'.repeat(64),
      ]
    )
  }

  async function insertClaims(teamIds: readonly string[], digest: string, bytes: number) {
    for (const teamId of teamIds) {
      await pool.query(
        'insert into plane_team_bundles (team_id, digest, bytes) values ($1,$2,$3)',
        [teamId, digest, bytes]
      )
    }
  }

  async function seedExpiredBundle(digest: string, body: Uint8Array, teamIds: readonly string[]) {
    await bundles.put(bundleKeyFor(digest), body)
    await pool.query(
      `insert into plane_bundle_objects (digest, bytes, created_at, last_referenced_at)
       values ($1,$2,now() - interval '90 days',now() - interval '90 days')`,
      [digest, body.byteLength]
    )
    await insertClaims(teamIds, digest, body.byteLength)
  }

  async function waitForBundleAdvisoryLockWaiter() {
    const deadline = Date.now() + 10_000
    for (;;) {
      const { rows } = await pool.query<{ n: number }>(
        `select count(*)::int as n from pg_stat_activity
          where datname = current_database()
            and pid <> pg_backend_pid()
            and wait_event_type = 'Lock'
            and query like '%pg_advisory_xact_lock(hashtextextended%'`
      )
      if ((rows[0]?.n ?? 0) > 0) return
      if (Date.now() >= deadline) {
        throw new Error('timed out waiting for the same-digest upload to wait on the bundle lock')
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  it('keeps registry and claim rows together when claim deletion fails, then releases quota on retry', async () => {
    const cell = `br-atomic-${suffix}`
    const team = `br-atomic-team-${suffix}`
    await provision(cell, team)
    const raw = new Uint8Array(QUOTA)
    const digest = sha256(raw)
    await seedExpiredBundle(digest, raw, [team])
    expect(await claimRows(team, digest)).toBe(1)

    const triggerId = `br_claim_fail_${randomUUID().replaceAll('-', '')}`
    await pool.query(
      `create or replace function ${triggerId}_fn() returns trigger language plpgsql as $fn$
       begin
         if old.digest = '${digest}' then
           raise exception 'injected claim delete failure';
         end if;
         return old;
       end
       $fn$`
    )
    await pool.query(
      `create trigger ${triggerId} before delete on plane_team_bundles
       for each row execute function ${triggerId}_fn()`
    )
    try {
      await expect(pruneBundleObjects(pool, bundles, 7)).rejects.toThrow(
        'injected claim delete failure'
      )
      // Both database rows survive the injected failure: the registry DELETE
      // rolled back with the claim DELETE instead of orphaning the claim.
      expect(await bundleRow(digest)).toBeDefined()
      expect(await claimRows(team, digest)).toBe(1)
      expect(bundles.objects.has(bundleKeyFor(digest))).toBe(true)
    } finally {
      await pool.query(`drop trigger if exists ${triggerId} on plane_team_bundles`)
      await pool.query(`drop function if exists ${triggerId}_fn()`)
    }

    await pruneBundleObjects(pool, bundles, 7)
    expect(await bundleRow(digest)).toBeUndefined()
    expect(await claimRows(team, digest)).toBe(0)
    expect(await deletionRows(digest)).toBe(0)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(false)

    // The clean retry freed exactly enough headroom for this team's next
    // bundle; no manual claim cleanup is needed.
    const deployed = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/deploy-source`,
      sourceBody(quotaLabel)
    )
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
  })

  it('retries a failed object delete without restoring the quota claim', async () => {
    const cell = `br-object-${suffix}`
    const team = `br-object-team-${suffix}`
    await provision(cell, team)
    const raw = new TextEncoder().encode(`object-delete-${suffix}`)
    const digest = sha256(raw)
    await seedExpiredBundle(digest, raw, [team])

    bundles.failNextDeletes = 1
    await expect(pruneBundleObjects(pool, bundles, 7)).rejects.toThrow(
      'injected bundle delete failure'
    )
    // The database deletion committed atomically even though the external
    // byte delete failed: quota is no longer charged, and the queue row is
    // the retry record for the orphan bytes.
    expect(await bundleRow(digest)).toBeUndefined()
    expect(await claimRows(team, digest)).toBe(0)
    expect(await deletionRows(digest)).toBe(1)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(true)

    await pruneBundleObjects(pool, bundles, 7)
    expect(await deletionRows(digest)).toBe(0)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(false)
  })

  it('keeps sweeping past a digest whose byte delete keeps failing', async () => {
    const cell = `br-stuck-${suffix}`
    const team = `br-stuck-team-${suffix}`
    await provision(cell, team)
    const stuckRaw = new TextEncoder().encode(`stuck-delete-${suffix}`)
    const laterRaw = new TextEncoder().encode(`later-delete-${suffix}`)
    const stuck = sha256(stuckRaw)
    const later = sha256(laterRaw)
    await seedExpiredBundle(stuck, stuckRaw, [team])
    await seedExpiredBundle(later, laterRaw, [team])
    // The stuck digest sorts first in the retention scan, so an aborting sweep
    // would never reach the later one.
    await pool.query(
      `update plane_bundle_objects set last_referenced_at = now() - interval '120 days'
        where digest = $1`,
      [stuck]
    )

    bundles.failingKeys.add(bundleKeyFor(stuck))
    try {
      // Two passes: the second starts with the stuck digest already queued,
      // which is exactly where an aborting sweep would wedge forever.
      for (let pass = 0; pass < 2; pass++) {
        await expect(pruneBundleObjects(pool, bundles, 7)).rejects.toThrow(
          'injected persistent bundle delete failure'
        )
        expect(await bundleRow(later)).toBeUndefined()
        expect(await deletionRows(later)).toBe(0)
        expect(bundles.objects.has(bundleKeyFor(later))).toBe(false)
        expect(await bundleRow(stuck)).toBeUndefined()
        expect(await claimRows(team, stuck)).toBe(0)
        expect(await deletionRows(stuck)).toBe(1)
        expect(bundles.objects.has(bundleKeyFor(stuck))).toBe(true)
      }
    } finally {
      bundles.failingKeys.delete(bundleKeyFor(stuck))
    }

    await pruneBundleObjects(pool, bundles, 7)
    expect(await deletionRows(stuck)).toBe(0)
    expect(bundles.objects.has(bundleKeyFor(stuck))).toBe(false)
  })

  it('cancels a queued byte delete once the same digest is registered again', async () => {
    const cell = `br-requeue-${suffix}`
    const team = `br-requeue-team-${suffix}`
    await provision(cell, team)
    const raw = new TextEncoder().encode(`queued-reupload-${suffix}`)
    const digest = sha256(raw)
    await seedExpiredBundle(digest, raw, [team])

    bundles.failNextDeletes = 1
    await expect(pruneBundleObjects(pool, bundles, 7)).rejects.toThrow(
      'injected bundle delete failure'
    )
    expect(await deletionRows(digest)).toBe(1)
    // Model an uncertain object-store failure whose delete actually landed:
    // the locked reupload probe must restore the bytes before registration.
    bundles.objects.delete(bundleKeyFor(digest))
    const deps = {
      pool,
      store: createPlaneStore(pool),
      bundleStore: bundles,
      teamBundleQuotaBytes: QUOTA,
    } as unknown as Parameters<typeof uploadPlaneBundle>[0]
    await uploadPlaneBundle(deps, digest, raw, { teamId: team })
    expect(await bundleRow(digest)).toBeDefined()
    expect(await claimRows(team, digest)).toBe(1)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(true)

    await pruneBundleObjects(pool, bundles, 7)
    // The new registry row owns the content-addressed bytes now. Retrying the
    // stale delete would make that valid registration point at missing bytes.
    expect(await deletionRows(digest)).toBe(0)
    expect(await bundleRow(digest)).toBeDefined()
    expect(await claimRows(team, digest)).toBe(1)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(true)
  })

  it('serializes a byte delete with a concurrent same-digest reupload', async () => {
    const cell = `br-reupload-${suffix}`
    const team = `br-reupload-team-${suffix}`
    await provision(cell, team)
    const raw = new TextEncoder().encode(`same-digest-reupload-${suffix}`)
    const digest = sha256(raw)
    await seedExpiredBundle(digest, raw, [team])

    const deps = {
      pool,
      store: createPlaneStore(pool),
      bundleStore: bundles,
      teamBundleQuotaBytes: QUOTA,
    } as unknown as Parameters<typeof uploadPlaneBundle>[0]
    let reupload: Promise<void> | undefined
    let markUploadStarted!: () => void
    let releaseDelete!: () => void
    const uploadStarted = new Promise<void>((resolve) => {
      markUploadStarted = resolve
    })
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve
    })
    bundles.beforeDelete = (key) => {
      if (key !== bundleKeyFor(digest)) return
      if (!reupload) {
        // A team-attributed upload takes the bundle mutation lock before its
        // byte write. Starting it while retention is inside store.delete makes
        // it wait until the physical delete and lock release have completed.
        reupload = uploadPlaneBundle(deps, digest, raw, { teamId: team })
        markUploadStarted()
      }
      return deleteGate
    }

    try {
      const pruning = pruneBundleObjects(pool, bundles, 7)
      await uploadStarted
      // Do not finish the byte delete until the upload is observably blocked
      // on the same advisory lock; a fixed sleep would make this race test
      // depend on machine timing.
      await waitForBundleAdvisoryLockWaiter()
      releaseDelete()
      await pruning
      expect(reupload).toBeDefined()
      await reupload!
    } finally {
      bundles.beforeDelete = undefined
      releaseDelete()
    }

    expect(await bundleRow(digest)).toBeDefined()
    expect(await claimRows(team, digest)).toBe(1)
    expect(await deletionRows(digest)).toBe(0)
    // Retention deleted the old object while the upload was serialized behind
    // it; the upload's locked probe then restored the same content for its
    // newly committed registry row.
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(true)
  })

  it('reconciles pre-existing orphan claims for every team sharing a digest', async () => {
    const cellA = `br-orphan-a-${suffix}`
    const teamA = `br-orphan-team-a-${suffix}`
    const cellB = `br-orphan-b-${suffix}`
    const teamB = `br-orphan-team-b-${suffix}`
    await provision(cellA, teamA)
    await provision(cellB, teamB)
    const raw = new TextEncoder().encode(`orphan-shared-${suffix}`)
    const digest = sha256(raw)
    await bundles.put(bundleKeyFor(digest), raw)
    await insertClaims([teamA, teamB], digest, raw.byteLength)

    // Retention age zero disables new expiry decisions, not this repair:
    // the registry row is already gone, so the claims and bytes are unreachable.
    await pruneBundleObjects(pool, bundles, 0)
    expect(await claimRows(teamA, digest)).toBe(0)
    expect(await claimRows(teamB, digest)).toBe(0)
    expect(await deletionRows(digest)).toBe(0)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(false)
  })

  it('keeps orphan claims and bytes protected while a version references the digest', async () => {
    const cell = `br-version-${suffix}`
    const team = `br-version-team-${suffix}`
    await provision(cell, team)
    const raw = new TextEncoder().encode(`orphan-version-${suffix}`)
    const digest = sha256(raw)
    await bundles.put(bundleKeyFor(digest), raw)
    await insertClaims([team], digest, raw.byteLength)
    const workerRow = (
      await pool.query<{ id: string }>(
        'select id from plane_workers where team_id=$1 and cluster_id=$2 and name=$3',
        [team, cell, worker]
      )
    ).rows[0]
    if (!workerRow) throw new Error('expected the provisioned worker row')
    const versionId = `br-version-${randomUUID()}`
    await pool.query(
      `insert into plane_versions (version_id,worker_id,bundle_sha256,bindings_fingerprint,row)
       values ($1,$2,$3,'test-fingerprint','{}'::jsonb)`,
      [versionId, workerRow.id, digest]
    )

    await pruneBundleObjects(pool, bundles, 7)
    expect(await claimRows(team, digest)).toBe(1)
    expect(await deletionRows(digest)).toBe(0)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(true)

    await pool.query('delete from plane_versions where version_id=$1', [versionId])
    await pruneBundleObjects(pool, bundles, 7)
    expect(await claimRows(team, digest)).toBe(0)
    expect(await deletionRows(digest)).toBe(0)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(false)
  })

  it('keeps orphan claims and bytes protected while a publication references the digest', async () => {
    const cell = `br-live-${suffix}`
    const team = `br-live-team-${suffix}`
    await provision(cell, team)
    const raw = new TextEncoder().encode(`orphan-live-${suffix}`)
    const digest = sha256(raw)
    await bundles.put(bundleKeyFor(digest), raw)
    await insertClaims([team], digest, raw.byteLength)
    await insertPublicationReference(cell, team, digest)

    await pruneBundleObjects(pool, bundles, 7)
    expect(await claimRows(team, digest)).toBe(1)
    expect(await deletionRows(digest)).toBe(0)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(true)

    // Once the last live reference is gone, the same reconciliation path can
    // release the claim and collect the unreachable bytes.
    await pool.query('delete from plane_publications where cell_id=$1', [cell])
    await pruneBundleObjects(pool, bundles, 7)
    expect(await claimRows(team, digest)).toBe(0)
    expect(await deletionRows(digest)).toBe(0)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(false)
  })

  it('keeps orphan claims and bytes protected while a publication traffic split references the digest', async () => {
    const cell = `br-split-live-${suffix}`
    const team = `br-split-live-team-${suffix}`
    await provision(cell, team)
    const raw = new TextEncoder().encode(`orphan-split-live-${suffix}`)
    const digest = sha256(raw)
    await bundles.put(bundleKeyFor(digest), raw)
    await insertClaims([team], digest, raw.byteLength)
    await insertPublicationReference(cell, team, digest, 'trafficSplit')

    await pruneBundleObjects(pool, bundles, 7)
    expect(await claimRows(team, digest)).toBe(1)
    expect(await deletionRows(digest)).toBe(0)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(true)

    await pool.query('delete from plane_publications where cell_id=$1', [cell])
    await pruneBundleObjects(pool, bundles, 7)
    expect(await claimRows(team, digest)).toBe(0)
    expect(await deletionRows(digest)).toBe(0)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(false)
  })

  it('failed-deploy cleanup keeps bytes named by a publication without a registry row', async () => {
    const cell = `br-cleanup-live-${suffix}`
    const team = `br-cleanup-live-team-${suffix}`
    await provision(cell, team)
    const raw = new TextEncoder().encode(`failed-cleanup-live-${suffix}`)
    const digest = sha256(raw)
    await bundles.put(bundleKeyFor(digest), raw)
    await insertPublicationReference(cell, team, digest)

    await expect(deleteFailedDeployBytes(pool, bundles, digest)).resolves.toBe(false)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(true)

    await pool.query('delete from plane_publications where cell_id=$1', [cell])
    await expect(deleteFailedDeployBytes(pool, bundles, digest)).resolves.toBe(true)
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(false)
  })
})
