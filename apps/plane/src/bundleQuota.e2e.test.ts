/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Per-team bundle quota: repeated successful deploy-source submissions of
 * distinct sources must stop at the team's distinct-byte limit, before any
 * new bytes or registry rows land, while redeploying an already-charged
 * source stays allowed. /versions admission is bounded by the same quota;
 * direct PUT staging has no owning team yet and is bounded by its own
 * plane-wide staged cap, independent of the per-team quota.
 * Requires DATABASE_URL; skipped otherwise.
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
import { pruneBundleObjects } from './bundleRetention.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'bundle-quota-token-0123456789'
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    this.objects.set(key, body)
    return { key, sha256: sha256(body) }
  }
  async has(key: string) {
    return this.objects.has(key)
  }
  async delete(key: string) {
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

maybe('per-team bundle quota', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const bundles = new MemoryBundles()
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  /** Exactly the size of one `first-<suffix>` bundle: it fits, a second distinct one does not. */
  const QUOTA = expectedBundle('first-' + suffix).bytes.length
  const cell = `bq-${suffix}`
  const team = `bq-team-${suffix}`
  const worker = 'app'
  const base = `/api/v1/cells/${cell}`
  const workerPath = `${base}/teams/${team}/workers/${worker}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }
  let firstDigest = ''
  let firstVersionId = ''

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: bundles,
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('bundle-quota-signing-secret-0123456789'),
      secrets: createSecretsCipher('bundle-quota-secrets-key-000001'),
      teamBundleQuotaBytes: QUOTA,
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
       on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
  })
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

  async function provision(targetCell: string, targetTeam: string, name: string) {
    expect((await call('POST', '/api/v1/cells', { cellId: targetCell })).status).toBe(201)
    expect(
      (await call('POST', '/api/v1/teams', { teamId: targetTeam, name: targetTeam })).status
    ).toBe(201)
    expect(
      (
        await call('POST', `/api/v1/cells/${targetCell}/workers`, {
          teamId: targetTeam,
          name,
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

  it('admits the first distinct bundle and refuses the next before storing it', async () => {
    await provision(cell, team, worker)
    const first = await call('POST', workerPath + '/deploy-source', sourceBody('first-' + suffix))
    expect(first.status, JSON.stringify(first.body)).toBe(201)
    firstDigest = first.body.data.bundleDigest
    firstVersionId = first.body.data.version.versionId
    expect(firstDigest).toBe(expectedBundle('first-' + suffix).digest)
    expect(Number((await bundleRow(firstDigest))?.bytes)).toBe(QUOTA)
    expect(await claimRows(team, firstDigest)).toBe(1)
    expect(bundles.objects.has(bundleKeyFor(firstDigest))).toBe(true)

    // A second, distinct source would exceed the quota: refused with no
    // bytes, registry row, claim or version left behind.
    const second = expectedBundle('second-' + suffix)
    const refused = await call(
      'POST',
      workerPath + '/deploy-source',
      sourceBody('second-' + suffix)
    )
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('TEAM_BUNDLE_QUOTA_EXCEEDED')
    expect(bundles.objects.has(bundleKeyFor(second.digest))).toBe(false)
    expect(await bundleRow(second.digest)).toBeUndefined()
    expect(await claimRows(team, second.digest)).toBe(0)
    const versions = await pool.query(
      'select count(*)::int as n from plane_versions where worker_id=$1 and bundle_sha256=$2',
      [`${team}:${worker}`, second.digest]
    )
    expect(Number(versions.rows[0].n)).toBe(0)

    // Redeploying the already-charged source is not refused: its bytes are
    // already counted, so the quota boundary does not block it.
    const again = await call('POST', workerPath + '/deploy-source', {
      ...sourceBody('first-' + suffix),
      baseVersionId: firstVersionId,
    })
    expect([200, 201]).toContain(again.status)
  })

  it('refuses a /versions admission whose bundle would exceed the quota', async () => {
    const raw = new TextEncoder().encode('export default { fetch() { return new Response("v") } }')
    const digest = sha256(raw)
    // Stage the bundle directly; the behaviour under test is the version
    // admission claim, not the upload endpoint (covered separately below).
    await pool.query(
      'insert into plane_bundle_objects (digest, bytes) values ($1,$2) on conflict do nothing',
      [digest, raw.byteLength]
    )
    await bundles.put(bundleKeyFor(digest), raw)
    const created = await call('POST', workerPath + '/versions', {
      versionId: 'v-quota-' + suffix,
      bundleSha256: digest,
      bundleBytes: raw.byteLength,
    })
    expect(created.status).toBe(409)
    expect(created.body.error.code).toBe('TEAM_BUNDLE_QUOTA_EXCEEDED')
    expect(await claimRows(team, digest)).toBe(0)
    const versions = await pool.query(
      'select count(*)::int as n from plane_versions where worker_id=$1 and bundle_sha256=$2',
      [`${team}:${worker}`, digest]
    )
    expect(Number(versions.rows[0].n)).toBe(0)
    await pool.query('delete from plane_bundle_objects where digest=$1', [digest])
    await bundles.delete(bundleKeyFor(digest))
  })

  it('refuses a team-attributed upload past the quota before storing bytes', async () => {
    // The exact helper the scoped git-runner artifact endpoint calls with the
    // job's team: at the quota boundary it must refuse without registering
    // the digest or writing its bytes.
    const bundle = expectedBundle('second-' + suffix)
    const deps = {
      pool,
      store: createPlaneStore(pool),
      bundleStore: bundles,
      teamBundleQuotaBytes: QUOTA,
    } as unknown as Parameters<typeof uploadPlaneBundle>[0]
    await expect(
      uploadPlaneBundle(deps, bundle.digest, new Uint8Array(bundle.bytes), {
        requireRuntimeBundle: true,
        teamId: team,
      })
    ).rejects.toMatchObject({ status: 409, errorCode: 'TEAM_BUNDLE_QUOTA_EXCEEDED' })
    expect(bundles.objects.has(bundleKeyFor(bundle.digest))).toBe(false)
    expect(await bundleRow(bundle.digest)).toBeUndefined()
    expect(await claimRows(team, bundle.digest)).toBe(0)
  })

  /** Bytes currently staged plane-wide (registry rows no version references). */
  const stagedBytes = async () =>
    Number(
      (
        await pool.query(
          `select coalesce(sum(b.bytes),0)::bigint as n
             from plane_bundle_objects b
            where not exists (select 1 from plane_versions v where v.bundle_sha256 = b.digest)`
        )
      ).rows[0].n
    )
  const fillerDigest = () =>
    (randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')).slice(0, 64)

  it('budgets team uploads per team and direct PUTs on their own cap (two teams)', async () => {
    // Team A (`team`) is already at its per-team quota from the first test.
    // Team B is a fresh team on its own cell.
    const cellB = `bq-b-${suffix}`
    const teamB = `bq-team-b-${suffix}`
    await provision(cellB, teamB, worker)
    const deps = (stagedBundleQuotaBytes: number) =>
      ({
        pool,
        store: createPlaneStore(pool),
        bundleStore: bundles,
        teamBundleQuotaBytes: QUOTA,
        stagedBundleQuotaBytes,
      }) as unknown as Parameters<typeof uploadPlaneBundle>[0]
    const roomy = (await stagedBytes()) + 64 * 1024 * 1024

    // A direct PUT larger than the (tiny) per-team quota is admitted: the
    // per-team setting no longer gates the unattributed staging path.
    const raw = new TextEncoder().encode(`/* staged-two-teams-${suffix} */`.padEnd(QUOTA * 2, ' '))
    const stagedDigest = sha256(raw)
    try {
      await uploadPlaneBundle(deps(roomy), stagedDigest, raw, { cellId: cellB })
      expect(Number((await bundleRow(stagedDigest))?.bytes)).toBe(raw.byteLength)

      // Team A's claims and staged bytes do not consume team B's budget:
      // a team-attributed upload for B fits B's quota while A is full.
      const forB = expectedBundle('teamb-' + suffix)
      await uploadPlaneBundle(deps(roomy), forB.digest, new Uint8Array(forB.bytes), {
        requireRuntimeBundle: true,
        teamId: teamB,
      })
      expect(await claimRows(teamB, forB.digest)).toBe(1)
      expect(await claimRows(team, forB.digest)).toBe(0)

      // Team A, already at its quota, is still refused on its own budget.
      const forA = expectedBundle('third-' + suffix)
      await expect(
        uploadPlaneBundle(deps(roomy), forA.digest, new Uint8Array(forA.bytes), {
          requireRuntimeBundle: true,
          teamId: team,
        })
      ).rejects.toMatchObject({ status: 409, errorCode: 'TEAM_BUNDLE_QUOTA_EXCEEDED' })
      expect(await claimRows(team, forA.digest)).toBe(0)
      expect(bundles.objects.has(bundleKeyFor(forA.digest))).toBe(false)
    } finally {
      await pool.query('delete from plane_bundle_objects where digest=$1', [stagedDigest])
      await bundles.delete(bundleKeyFor(stagedDigest))
    }
  })

  it('refuses a direct bundle PUT once the plane-wide staged cap is full', async () => {
    // Its own cap, deliberately much larger than the per-team quota: fill
    // the staged set up to it with a row no version references.
    const cap = (await stagedBytes()) + QUOTA * 8
    const stagedApp = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: bundles,
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('bundle-quota-signing-secret-0123456789'),
      secrets: createSecretsCipher('bundle-quota-secrets-key-000001'),
      teamBundleQuotaBytes: QUOTA,
      stagedBundleQuotaBytes: cap,
    })
    const filler = fillerDigest()
    await pool.query('insert into plane_bundle_objects (digest, bytes) values ($1,$2)', [
      filler,
      cap - (await stagedBytes()),
    ])
    try {
      // Unique per run: re-uploading an already-registered digest is exempt
      // from the staged budget (no growth), so the test needs a fresh one.
      const raw = new TextEncoder().encode(`export default { /* staged-${suffix} */ }`)
      const digest = sha256(raw)
      const put = await stagedApp.request(`${base}/bundles/${digest}`, {
        method: 'PUT',
        headers: auth,
        body: raw,
      })
      const text = await put.text()
      expect(put.status).toBe(409)
      expect(JSON.parse(text).error.code).toBe('STAGED_BUNDLE_QUOTA_EXCEEDED')
      expect(bundles.objects.has(bundleKeyFor(digest))).toBe(false)
      expect(await bundleRow(digest)).toBeUndefined()
    } finally {
      await pool.query('delete from plane_bundle_objects where digest=$1', [filler])
    }
  })

  it('frees the claim when bundle retention deletes the bytes', async () => {
    const gcCell = `bq-gc-${suffix}`
    const gcTeam = `bq-gc-team-${suffix}`
    await provision(gcCell, gcTeam, worker)
    const path = `/api/v1/cells/${gcCell}/teams/${gcTeam}/workers/${worker}`
    // Same-length label as the first deploy (so the bundle is exactly QUOTA
    // bytes for this team too) but different text, hence a different digest
    // that no other team's versions reference.
    const label = 'FIRST-' + suffix
    const deployed = await call('POST', path + '/deploy-source', {
      ...sourceBody(label),
      activate: false,
      publish: false,
    })
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    const digest = deployed.body.data.bundleDigest as string
    expect(await claimRows(gcTeam, digest)).toBe(1)

    // Age the bundle past the retention grace with no surviving version or
    // publication naming it, then run the real sweep: row, bytes and claim
    // all go away together.
    await pool.query('delete from plane_versions where worker_id=$1', [`${gcTeam}:${worker}`])
    await pool.query('delete from plane_publications where cell_id=$1', [gcCell])
    await pool.query(
      `update plane_bundle_objects set last_referenced_at = now() - interval '30 days' where digest=$1`,
      [digest]
    )
    await pruneBundleObjects(pool, bundles, 7)
    expect(await bundleRow(digest)).toBeUndefined()
    expect(bundles.objects.has(bundleKeyFor(digest))).toBe(false)
    expect(await claimRows(gcTeam, digest)).toBe(0)

    // The freed headroom admits the same source again.
    const redeployed = await call('POST', path + '/deploy-source', {
      ...sourceBody(label),
      activate: false,
      publish: false,
    })
    expect(redeployed.status, JSON.stringify(redeployed.body)).toBe(201)
  })
})
