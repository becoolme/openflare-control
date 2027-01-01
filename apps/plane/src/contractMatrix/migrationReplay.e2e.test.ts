/* eslint-disable @typescript-eslint/no-explicit-any -- database rows are intentionally dynamic */
/**
 * G/pilot: replay published schema+data snapshots to the HEAD schema.
 *
 * The snapshots under contract/migrations/published are byte artifacts copied
 * from release tags, plus small representative data seeds. Each replay creates
 * an isolated database, applies the published schema and data first, migrates
 * with the real HEAD schema migration, checks invariants in SQL, then reads the
 * upgraded rows through the real management API.
 */
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { applySchema } from '../applySchema.js'
import { createApp } from '../routes.js'
import { createPlaneStore } from '../store.js'
import { resolvePlaneSigningKey } from '../signing.js'
import { createSecretsCipher } from '../secretsCipher.js'
import { secretContexts } from '../secretContexts.js'
import { migrateSecretsCipherToV2 } from '../secretCipherMigration.js'
import { testMetricsStore } from '../metrics/testing.js'

const databaseUrl = process.env.DATABASE_URL
const maybe = databaseUrl ? describe : describe.skip
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const manifestPath = path.join(root, 'contract/migrations/published/manifest.v1.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const TOKEN = 'migration-replay-admin-token'
const SECRETS_KEY = 'migration-replay-secrets-key'
const LEGACY_SECRET_PLAINTEXT = 'migration-secret-value'
const LEGACY_SECRET_PLACEHOLDER = 'enc:v1:migration-ciphertext'

function encryptLegacyV1(plaintext: string): string {
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(SECRETS_KEY),
      Buffer.from('openflare-secrets-v1'),
      Buffer.from('aes-256-gcm'),
      32
    )
  )
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return `enc:v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${body.toString('base64')}`
}

function seedWithDecryptableLegacySecret(seed: string): string {
  return seed.replaceAll(LEGACY_SECRET_PLACEHOLDER, encryptLegacyV1(LEGACY_SECRET_PLAINTEXT))
}

function connectionFor(database: string) {
  const u = new URL(databaseUrl ?? 'postgresql://skipped/')
  u.pathname = `/${database}`
  return u.toString()
}

function ident(name: string) {
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`unsafe generated database name ${name}`)
  return name
}

maybe('contract matrix migration replay', () => {
  const admin = new Pool({ connectionString: connectionFor('postgres') })
  afterAll(async () => {
    await admin.end()
  })

  async function replayOne(snapshot: any, seedOverride?: string) {
    const database = ident(`ofmig${Math.random().toString(16).slice(2, 12)}`)
    await admin.query(`create database ${database}`)
    const pool = new Pool({ connectionString: connectionFor(database) })
    const base = path.join(root, 'contract/migrations/published')
    try {
      const oldSchema = readFileSync(path.join(base, snapshot.schema), 'utf8')
      const seed = seedOverride ?? readFileSync(path.join(base, snapshot.seed), 'utf8')
      await pool.query(oldSchema)
      await pool.query(seedWithDecryptableLegacySecret(seed))
      const before = await invariantRows(pool)
      await applySchema(pool)
      const secretsCipher = createSecretsCipher(SECRETS_KEY)
      await migrateSecretsCipherToV2(pool, secretsCipher)
      const after = await invariantRows(pool)
      const app = createApp({
        metrics: testMetricsStore(),
        store: createPlaneStore(pool),
        pool,
        bundleStore: {
          put: async () => ({ key: 'x', sha256: 'x' }),
          get: async () => null,
        } as never,
        adminToken: TOKEN,
        secrets: secretsCipher,
        signing: resolvePlaneSigningKey('migration-replay-signing-secret-0123456789abcdef'),
      })
      const workerPath = `/api/v1/cells/${snapshot.expected.cellId}/teams/${snapshot.expected.teamId}/workers/${snapshot.expected.workerName}`
      const workerResponse = await app.request(workerPath, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      const workerText = await workerResponse.text()
      const varsResponse = await app.request(`${workerPath}/vars`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      const varsText = await varsResponse.text()
      const authHeaders = { authorization: `Bearer ${TOKEN}` }
      const [d1Response, r2Response, queuesResponse] = await Promise.all([
        app.request(`/api/v1/cells/${snapshot.expected.cellId}/d1/databases`, {
          headers: authHeaders,
        }),
        app.request(`/api/v1/cells/${snapshot.expected.cellId}/r2/buckets`, {
          headers: authHeaders,
        }),
        app.request(`/api/v1/cells/${snapshot.expected.cellId}/queues`, { headers: authHeaders }),
      ])
      const [d1Text, r2Text, queuesText] = await Promise.all([
        d1Response.text(),
        r2Response.text(),
        queuesResponse.text(),
      ])
      let containerDeploymentRows: any[] = []
      let containerDeploymentsStatus: number | null = null
      let containerDeploymentsBody: string | null = null
      if (snapshot.expected.containerDeploymentId) {
        containerDeploymentRows = (
          await pool.query(
            `select deployment_id, status, source, source_ref, build_id, error_code, error_message,
                    spec is not null as has_spec, activated_at = created_at as activated_at_backfilled,
                    finished_at
               from plane_container_deployments
              where deployment_id=$1`,
            [snapshot.expected.containerDeploymentId]
          )
        ).rows
        const containerDeploymentsResponse = await app.request(
          `/api/v1/cells/${snapshot.expected.cellId}/teams/${snapshot.expected.teamId}/containers/${snapshot.expected.containerName}/deployments`,
          { headers: authHeaders }
        )
        containerDeploymentsStatus = containerDeploymentsResponse.status
        containerDeploymentsBody = await containerDeploymentsResponse.text()
      }
      return {
        database,
        before,
        after,
        containerDeploymentRows,
        api: {
          workerStatus: workerResponse.status,
          workerBody: workerText,
          varsStatus: varsResponse.status,
          varsBody: varsText,
          d1Status: d1Response.status,
          d1Body: d1Text,
          r2Status: r2Response.status,
          r2Body: r2Text,
          queuesStatus: queuesResponse.status,
          queuesBody: queuesText,
          containerDeploymentsStatus,
          containerDeploymentsBody,
        },
      }
    } finally {
      await pool.end().catch(() => {})
      // Plain DROP (not WITH FORCE): a forced drop terminates any closing
      // socket and surfaces as an unrelated unhandled pg error. pool.end()
      // should already have drained clients; retry briefly if the server has
      // not finished closing them yet.
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          await admin.query(`drop database if exists ${database}`)
          break
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
    }
  }

  async function invariantRows(pool: Pool) {
    const [worker, vars, kv, secrets, d1, r2, queues] = await Promise.all([
      pool.query(
        'select id,team_id,cluster_id,name,runtime,status,entrypoint,compatibility_date from plane_workers where id=$1',
        ['mig-team:mig-worker']
      ),
      pool.query('select key,value from plane_vars where worker_id=$1 order by key', [
        'mig-team:mig-worker',
      ]),
      pool.query(
        'select namespace_id,physical_id,team_id,cluster_id,title from plane_kv_namespaces where namespace_id=$1',
        ['mig-kv']
      ),
      pool.query('select key,value from plane_secrets where worker_id=$1 order by key', [
        'mig-team:mig-worker',
      ]),
      pool.query(
        'select database_id,team_id,cluster_id,name from plane_d1_databases where database_id=$1',
        ['mig-d1']
      ),
      pool.query(
        'select bucket_name,bucket_id,team_id,cluster_id from plane_r2_buckets where bucket_name=$1',
        ['migration-r2']
      ),
      pool.query(
        'select queue_id,team_id,cluster_id,name,delivery_delay_seconds from plane_queues where queue_id=$1',
        ['mig-queue']
      ),
    ])
    return {
      worker: worker.rows,
      vars: vars.rows,
      kv: kv.rows,
      secrets: secrets.rows,
      d1: d1.rows,
      r2: r2.rows,
      queues: queues.rows,
    }
  }

  function expectMigrated(snapshot: any, result: any) {
    expect(result.after.worker).toHaveLength(1)
    expect(result.after.worker[0]).toMatchObject({
      id: snapshot.expected.workerId,
      team_id: snapshot.expected.teamId,
      cluster_id: snapshot.expected.cellId,
      name: snapshot.expected.workerName,
    })
    expect(result.after.vars).toEqual([
      { key: snapshot.expected.varKey, value: snapshot.expected.varValue },
    ])
    expect(result.after.kv).toHaveLength(1)
    expect(result.after.kv[0]).toMatchObject({
      namespace_id: snapshot.expected.kvNamespaceId,
      team_id: snapshot.expected.teamId,
      cluster_id: snapshot.expected.cellId,
    })
    expect(result.after.secrets).toHaveLength(1)
    expect(result.after.secrets[0]?.key).toBe(snapshot.expected.secretKey)
    expect(result.after.secrets[0]?.value).toMatch(/^enc:v2:/)
    expect(
      createSecretsCipher(SECRETS_KEY).decrypt(
        String(result.after.secrets[0]?.value),
        secretContexts.workerSecret(snapshot.expected.workerId, snapshot.expected.secretKey)
      )
    ).toBe(LEGACY_SECRET_PLAINTEXT)
    expect(result.after.d1).toEqual([
      {
        database_id: snapshot.expected.d1DatabaseId,
        team_id: snapshot.expected.teamId,
        cluster_id: snapshot.expected.cellId,
        name: 'migration-d1',
      },
    ])
    expect(result.after.r2).toEqual([
      {
        bucket_name: snapshot.expected.r2BucketName,
        bucket_id: 'mig-r2',
        team_id: snapshot.expected.teamId,
        cluster_id: snapshot.expected.cellId,
      },
    ])
    expect(result.after.queues).toHaveLength(1)
    expect(result.after.queues[0]).toMatchObject({
      queue_id: snapshot.expected.queueId,
      team_id: snapshot.expected.teamId,
      cluster_id: snapshot.expected.cellId,
      name: 'migration-queue',
      delivery_delay_seconds: snapshot.expected.queueDelaySeconds,
    })
    if (snapshot.expected.containerDeploymentId) {
      expect(result.containerDeploymentRows).toHaveLength(1)
      expect(result.containerDeploymentRows[0]).toMatchObject({
        deployment_id: snapshot.expected.containerDeploymentId,
        status: 'ACTIVE',
        source: 'image',
        source_ref: null,
        build_id: null,
        error_code: null,
        error_message: null,
        has_spec: true,
        activated_at_backfilled: true,
        finished_at: null,
      })
      expect(result.api.containerDeploymentsStatus, result.api.containerDeploymentsBody).toBe(200)
      const deployments = JSON.parse(result.api.containerDeploymentsBody).data.deployments
      const migrated = deployments.find(
        (deployment: any) => deployment.deploymentId === snapshot.expected.containerDeploymentId
      )
      expect(migrated).toMatchObject({
        status: 'ACTIVE',
        source: 'image',
        sourceRef: null,
        buildId: null,
        error: null,
      })
      expect(migrated.spec.imageDigest).toBe(
        'registry.example.test/acme/migration@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      )
    }
    expect(result.api.workerStatus, result.api.workerBody).toBe(200)
    expect(result.api.varsStatus, result.api.varsBody).toBe(200)
    const vars = JSON.parse(result.api.varsBody).data.vars
    expect(vars).toContainEqual({
      key: snapshot.expected.varKey,
      value: snapshot.expected.varValue,
    })
    expect(result.api.d1Status, result.api.d1Body).toBe(200)
    expect(result.api.d1Body).toContain(snapshot.expected.d1DatabaseId)
    expect(result.api.r2Status, result.api.r2Body).toBe(200)
    expect(result.api.r2Body).toContain(snapshot.expected.r2BucketName)
    expect(result.api.queuesStatus, result.api.queuesBody).toBe(200)
    expect(result.api.queuesBody).toContain(snapshot.expected.queueId)
  }

  it('replays the approved published snapshots to HEAD and reads them through the admin API', async () => {
    const results: any[] = []
    for (const snapshot of manifest.snapshots) {
      const result = await replayOne(snapshot)
      expectMigrated(snapshot, result)
      results.push({
        tag: snapshot.tag,
        api: {
          workerStatus: result.api.workerStatus,
          varsStatus: result.api.varsStatus,
          d1Status: result.api.d1Status,
          r2Status: result.api.r2Status,
          queuesStatus: result.api.queuesStatus,
        },
        rows: {
          workers: result.after.worker.length,
          vars: result.after.vars.length,
          kv: result.after.kv.length,
          secrets: result.after.secrets.length,
          d1: result.after.d1.length,
          r2: result.after.r2.length,
          queues: result.after.queues.length,
        },
      })
    }
    mkdirSync(path.join(root, 'contract/reports'), { recursive: true })
    writeFileSync(
      path.join(root, 'contract/reports/migration-replay.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          mechanism: 'G-migration-replay',
          generatedAt: new Date().toISOString(),
          snapshots: results,
          note: 'Every schema/tag snapshot locally present under contract/migrations/published is replayed; additional release snapshots must be added when locally available.',
        },
        null,
        2
      )}\n`
    )
  }, 60_000)

  it('negative control: a changed representative value is detected after replay', async () => {
    const snapshot = manifest.snapshots[0]
    const seed = readFileSync(
      path.join(root, 'contract/migrations/published', snapshot.seed),
      'utf8'
    ).replace(snapshot.expected.varValue, 'wrong-migrated-value')
    const result = await replayOne(snapshot, seed)
    expect(result.after.vars[0]?.value).toBe('wrong-migrated-value')
    expect(() => expectMigrated(snapshot, result)).toThrow()
  }, 60_000)
})
