/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Build-image GC and terminal build-row retention (§12.2, §12.3): the keep
 * window protects the active digest even outside it, tag deletion is
 * bounded and namespace-checked, failures retry unrecorded, and terminal
 * build rows (with their stage logs) survive until both the retention
 * window passes and the linked deployment is gone.
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import {
  pruneBuildImages,
  pruneBuildImageTags,
  pruneImageBuildRows,
  type BuildImageTagDeleter,
} from './imageBuildGc.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN_TOKEN = 'image-build-gc-admin-token-0123456789'
const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
const REGISTRY = `gc-registry-${suffix}.example.test`
const cell = `gcc-${suffix}`
const team = `gc-${suffix}`
const base = `/api/v1/cells/${cell}/teams/${team}/containers`

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

const digestFor = (label: string): string =>
  `sha256:${createHash('sha256').update(`${suffix}:${label}`).digest('hex')}`

maybe('build image GC and build-row retention e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const createdContainers: string[] = []
  let counter = 0

  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function createContainer(name: string) {
    const res = await call('POST', base, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(res.status).toBe(201)
    const containerId = res.body.data.container.containerId as string
    const deploymentId = res.body.data.deployment.deploymentId as string
    createdContainers.push(containerId)
    // The API-created image deployment is the oldest history row, so the
    // build deployments inserted below own the recent keep window.
    await pool.query(
      `update plane_container_deployments
          set activated_at = now() - interval '30 days', created_at = now() - interval '30 days'
        where deployment_id = $1`,
      [deploymentId]
    )
    return { containerId, deploymentId }
  }

  interface SeededBuild {
    buildId: string
    deploymentId: string
    digest: string
    tag: string
  }

  async function seedDeploymentBuild(
    container: { containerId: string },
    name: string,
    input: {
      label: string
      ageHours: number
      buildStatus?: string
      deploymentStatus?: string
      digest?: string
      imageRef?: string
      specDigest?: string
      active?: boolean
      stageLog?: boolean
    }
  ): Promise<SeededBuild> {
    counter += 1
    const buildId = `bld_${createHash('sha256')
      .update(`${suffix}:${input.label}:${counter}:${randomBytes(4).toString('hex')}`)
      .digest('hex')
      .slice(0, 24)}`
    const deploymentId = `dep_gc_${counter}_${suffix}`
    const digest = input.digest ?? digestFor(`${input.label}:${counter}`)
    const tag = `build-${buildId}`
    const imageRef = input.imageRef ?? `${REGISTRY}/${team}/${name}:${tag}`
    const specDigest = input.specDigest ?? digest
    const buildStatus = input.buildStatus ?? 'SUCCEEDED'
    const deploymentStatus = input.deploymentStatus ?? 'ACTIVE'
    await pool.query(
      `insert into plane_container_deployments
         (deployment_id, container_id, spec, cause, created_by, image_digest, freeze_state,
          status, source, source_ref, activated_at, created_at, finished_at)
       values ($1,$2,$3,'CREATE','test',$4,'frozen',$5,'upload',$6,
               now() - ($7::int * interval '1 hour'), now() - ($7::int * interval '1 hour'),
               case when $5 in ('FAILED','CANCELED','SUPERSEDED') then now() - ($7::int * interval '1 hour') end)`,
      [
        deploymentId,
        container.containerId,
        JSON.stringify({
          image: `${REGISTRY}/${team}/${name}@${specDigest}`,
          imageRef,
          env: [],
          ports: [{ name: 'http', containerPort: 8080 }],
        }),
        digest,
        deploymentStatus,
        'c'.repeat(64),
        input.ageHours,
      ]
    )
    await pool.query(
      `insert into plane_image_builds
         (build_id, team_id, cell_id, container_id, deployment_id, strategy, strategy_version,
          dockerfile_path, source_kind, source_ref, source_bytes, status, digest, image_ref,
          attempt_count, claimed_at, finished_at, created_at)
       values ($1,$2,$3,$4,$5,'dockerfile','dockerfile-v1','Dockerfile','upload',$6,128,$7,
               case when $7 in ('SUCCEEDED','PUSHING') then $8 end,
               case when $7 in ('SUCCEEDED','PUSHING') then $9 end,
               1, now() - ($10::int * interval '1 hour') - interval '1 hour',
               case when $7 <> 'QUEUED' and $7 not in ('PREPARING','BUILDING','PUSHING')
                    then now() - ($10::int * interval '1 hour') end,
               now() - ($10::int * interval '1 hour') - interval '2 hours')`,
      [
        buildId,
        team,
        cell,
        container.containerId,
        deploymentId,
        'c'.repeat(64),
        buildStatus,
        digest,
        imageRef,
        input.ageHours,
      ]
    )
    await pool.query('update plane_container_deployments set build_id=$2 where deployment_id=$1', [
      deploymentId,
      buildId,
    ])
    if (input.stageLog) {
      await pool.query(
        `insert into plane_build_stage_logs (build_id, attempt, stage, stdout, stderr, truncated)
         values ($1,1,'build','out','err',false)`,
        [buildId]
      )
    }
    if (input.active) {
      await pool.query(
        'update plane_containers set active_deployment_id=$2 where container_id=$1',
        [container.containerId, deploymentId]
      )
    }
    return { buildId, deploymentId, digest, tag }
  }

  function fakeDeleter(behavior?: (tag: string) => 'deleted' | 'gone' | Error) {
    const calls: { registry: string; repository: string; tag: string; username: string }[] = []
    const deleteTag: BuildImageTagDeleter = async (input) => {
      calls.push({
        registry: input.registry,
        repository: input.repository,
        tag: input.tag,
        username: input.username,
      })
      const outcome = behavior?.(input.tag) ?? 'deleted'
      if (outcome instanceof Error) throw outcome
      return outcome
    }
    return {
      calls,
      deps: {
        registry: REGISTRY,
        deleteTag,
        pushCredentialProvider: () => ({
          registry: REGISTRY,
          username: 'gc-push-user',
          password: 'gc-push-password',
        }),
      },
    }
  }

  async function seedSucceededBuildForDeployment(
    container: { containerId: string },
    name: string,
    input: { label: string; deploymentId: string; digest: string; ageHours: number }
  ): Promise<SeededBuild> {
    counter += 1
    const buildId = `bld_${createHash('sha256')
      .update(`${suffix}:${input.label}:${counter}:${randomBytes(4).toString('hex')}`)
      .digest('hex')
      .slice(0, 24)}`
    const tag = `build-${buildId}`
    const imageRef = `${REGISTRY}/${team}/${name}:${tag}`
    await pool.query(
      `insert into plane_image_builds
         (build_id, team_id, cell_id, container_id, deployment_id, strategy, strategy_version,
          dockerfile_path, source_kind, source_ref, source_bytes, status, digest, image_ref,
          attempt_count, claimed_at, finished_at, created_at)
       values ($1,$2,$3,$4,$5,'dockerfile','dockerfile-v1','Dockerfile','upload',$6,128,'SUCCEEDED',
               $7,$8,1, now() - ($9::int * interval '1 hour') - interval '1 hour',
               now() - ($9::int * interval '1 hour'),
               now() - ($9::int * interval '1 hour') - interval '2 hours')`,
      [
        buildId,
        team,
        cell,
        container.containerId,
        input.deploymentId,
        'c'.repeat(64),
        input.digest,
        imageRef,
        input.ageHours,
      ]
    )
    await pool.query('update plane_container_deployments set build_id=$2 where deployment_id=$1', [
      input.deploymentId,
      buildId,
    ])
    return { buildId, deploymentId: input.deploymentId, digest: input.digest, tag }
  }

  function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  async function waitForAdvisoryWaiter(lockKey: string): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const { rows: lockRows } = await pool.query(
        `select count(*)::int as n from pg_locks
           where locktype='advisory' and not granted and objsubid=1
             and ((classid::bigint << 32) | objid::bigint) = hashtext($1)::bigint`,
        [lockKey]
      )
      if (Number(lockRows[0]?.n ?? 0) > 0) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('timed out waiting for the rollback to block on the container lock')
  }

  async function collectedDigests(containerId: string): Promise<string[]> {
    const { rows } = await pool.query(
      'select digest from plane_collected_build_images where container_id=$1 order by digest',
      [containerId]
    )
    return rows.map((row: any) => row.digest as string)
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN_TOKEN,
      signing: resolvePlaneSigningKey('image-build-gc-signing-secret-0001'),
      secrets: createSecretsCipher('image-build-gc-secrets-key-00000001'),
      resolveImageDigest: async (image: string) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${digestFor('api-image')}`,
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'gc' })).status).toBe(201)
  })

  afterEach(async () => {
    for (const containerId of createdContainers.splice(0)) {
      await pool.query('delete from plane_containers where container_id=$1', [containerId])
    }
  })

  afterAll(async () => {
    await pool.end()
  })

  it('keeps the last K successful deployment digests and deletes older tags', async () => {
    const container = await createContainer('gcwin')
    const builds = [
      await seedDeploymentBuild(container, 'gcwin', { label: 'win1', ageHours: 96 }),
      await seedDeploymentBuild(container, 'gcwin', { label: 'win2', ageHours: 72 }),
      await seedDeploymentBuild(container, 'gcwin', { label: 'win3', ageHours: 48 }),
      await seedDeploymentBuild(container, 'gcwin', { label: 'win4', ageHours: 24, active: true }),
    ]
    const fake = fakeDeleter()
    const report = await pruneBuildImageTags(pool, { keep: 2 }, fake.deps)
    expect(report.buildImagesDeleted).toBe(2)
    // Oldest first; the active (newest) and the second-newest are kept.
    expect(fake.calls.map((entry) => entry.tag)).toEqual([builds[0]!.tag, builds[1]!.tag])
    expect(fake.calls.every((entry) => entry.repository === `${team}/gcwin`)).toBe(true)
    expect(fake.calls.every((entry) => entry.registry === REGISTRY)).toBe(true)
    expect((await collectedDigests(container.containerId)).sort()).toEqual(
      [builds[0]!.digest, builds[1]!.digest].sort()
    )
    // A second pass finds nothing new: collected digests are skipped.
    const again = fakeDeleter()
    const second = await pruneBuildImageTags(pool, { keep: 2 }, again.deps)
    expect(second.buildImagesDeleted).toBe(0)
    expect(again.calls).toEqual([])
  })

  it('never deletes the active digest even outside the keep window', async () => {
    const container = await createContainer('gcact')
    // The active deployment is the OLDEST build; three newer successful
    // deployments push it outside a keep window of 1.
    const oldest = await seedDeploymentBuild(container, 'gcact', {
      label: 'act1',
      ageHours: 96,
      active: true,
    })
    const middle = await seedDeploymentBuild(container, 'gcact', { label: 'act2', ageHours: 72 })
    const newer = await seedDeploymentBuild(container, 'gcact', { label: 'act3', ageHours: 48 })
    const newest = await seedDeploymentBuild(container, 'gcact', { label: 'act4', ageHours: 24 })
    const fake = fakeDeleter()
    const report = await pruneBuildImageTags(pool, { keep: 1 }, fake.deps)
    expect(report.buildImagesDeleted).toBe(2)
    expect(fake.calls.map((entry) => entry.tag).sort()).toEqual([middle.tag, newer.tag].sort())
    expect(fake.calls.map((entry) => entry.tag)).not.toContain(oldest.tag)
    expect(fake.calls.map((entry) => entry.tag)).not.toContain(newest.tag)
    expect(await collectedDigests(container.containerId)).not.toContain(oldest.digest)
  })

  it('protects digests referenced by non-terminal builds', async () => {
    const container = await createContainer('gcpend')
    const sharedDigest = digestFor('pend-shared')
    const succeeded = await seedDeploymentBuild(container, 'gcpend', {
      label: 'pend1',
      ageHours: 72,
      digest: sharedDigest,
    })
    // A later build is still pushing the same digest content.
    await seedDeploymentBuild(container, 'gcpend', {
      label: 'pend2',
      ageHours: 1,
      buildStatus: 'PUSHING',
      deploymentStatus: 'BUILDING',
      digest: sharedDigest,
    })
    const deletable = await seedDeploymentBuild(container, 'gcpend', {
      label: 'pend3',
      ageHours: 96,
    })
    const fake = fakeDeleter()
    // keep=0: only the active deployment (the API-created image row) and
    // the non-terminal build protect digests.
    const report = await pruneBuildImageTags(pool, { keep: 0 }, fake.deps)
    expect(fake.calls.map((entry) => entry.tag)).toEqual([deletable.tag])
    expect(report.buildImagesDeleted).toBe(1)
    expect(await collectedDigests(container.containerId)).toEqual([deletable.digest])
    expect(succeeded.digest).toBe(sharedDigest)
  })

  it('bounds tag deletion per pass and reports truncation', async () => {
    const container = await createContainer('gcbatch')
    const builds: SeededBuild[] = []
    for (let i = 0; i < 5; i++) {
      builds.push(
        await seedDeploymentBuild(container, 'gcbatch', {
          label: `batch${i}`,
          ageHours: 120 - i * 24,
          active: i === 4,
        })
      )
    }
    const fake = fakeDeleter()
    const first = await pruneBuildImageTags(pool, { keep: 0 }, fake.deps, { batchSize: 2 })
    expect(first.buildImagesDeleted).toBe(2)
    expect(first.truncated).toBe(true)
    expect(fake.calls.map((entry) => entry.tag)).toEqual([builds[0]!.tag, builds[1]!.tag])

    const second = await pruneBuildImageTags(pool, { keep: 0 }, fake.deps, { batchSize: 2 })
    expect(second.buildImagesDeleted).toBe(2)
    expect(fake.calls.map((entry) => entry.tag)).toEqual([
      builds[0]!.tag,
      builds[1]!.tag,
      builds[2]!.tag,
      builds[3]!.tag,
    ])
  })

  it('deletes sibling tags for one digest across separate pages before collecting it', async () => {
    const container = await createContainer('gcdup')
    const sharedDigest = digestFor('dup-shared')
    const older = await seedDeploymentBuild(container, 'gcdup', {
      label: 'dup1',
      ageHours: 96,
      digest: sharedDigest,
    })
    const newer = await seedDeploymentBuild(container, 'gcdup', {
      label: 'dup2',
      ageHours: 72,
      digest: sharedDigest,
    })
    await seedDeploymentBuild(container, 'gcdup', { label: 'dup3', ageHours: 24, active: true })
    const blobDigest = digestFor('dup-layer')
    await pool.query(
      `insert into plane_team_image_blobs
         (team_id, registry, repository, image_digest, digest, bytes)
       values ($1,$2,$3,$4,$5,256)`,
      [team, REGISTRY, `${team}/gcdup`, sharedDigest, blobDigest]
    )
    const blobRows = async () =>
      (
        await pool.query(
          `select count(*)::int as n from plane_team_image_blobs
            where registry=$1 and repository=$2 and image_digest=$3`,
          [REGISTRY, `${team}/gcdup`, sharedDigest]
        )
      ).rows[0].n as number
    const recordedTags = async () =>
      (
        await pool.query(
          `select tag from plane_collected_build_image_tags
            where registry=$1 and repository=$2 order by tag`,
          [REGISTRY, `${team}/gcdup`]
        )
      ).rows.map((row: any) => row.tag as string)

    const firstFake = fakeDeleter()
    const first = await pruneBuildImageTags(pool, { keep: 0 }, firstFake.deps, { batchSize: 1 })
    expect(first.buildImagesDeleted).toBe(1)
    expect(first.truncated).toBe(true)
    expect(firstFake.calls.map((entry) => entry.tag)).toEqual([older.tag])
    expect(await collectedDigests(container.containerId)).not.toContain(sharedDigest)
    expect((await recordedTags()).sort()).toEqual([older.tag])
    expect(await blobRows()).toBe(1)

    const secondFake = fakeDeleter()
    const second = await pruneBuildImageTags(pool, { keep: 0 }, secondFake.deps, { batchSize: 1 })
    expect(second.buildImagesDeleted).toBe(1)
    expect(secondFake.calls.map((entry) => entry.tag)).toEqual([newer.tag])
    expect(await collectedDigests(container.containerId)).toContain(sharedDigest)
    expect((await recordedTags()).sort()).toEqual([older.tag, newer.tag].sort())
    expect(await blobRows()).toBe(0)

    const thirdFake = fakeDeleter()
    const third = await pruneBuildImageTags(pool, { keep: 0 }, thirdFake.deps, { batchSize: 1 })
    expect(third.buildImagesDeleted).toBe(0)
    expect(thirdFake.calls).toEqual([])
  })

  it('keeps a digest and its blobs referenced when a sibling tag fails, then retries', async () => {
    const container = await createContainer('gcretry')
    const sharedDigest = digestFor('retry-shared')
    const first = await seedDeploymentBuild(container, 'gcretry', {
      label: 'retry1',
      ageHours: 96,
      digest: sharedDigest,
    })
    const second = await seedDeploymentBuild(container, 'gcretry', {
      label: 'retry2',
      ageHours: 72,
      digest: sharedDigest,
    })
    await seedDeploymentBuild(container, 'gcretry', { label: 'retry3', ageHours: 24, active: true })
    await pool.query(
      `insert into plane_team_image_blobs
         (team_id, registry, repository, image_digest, digest, bytes)
       values ($1,$2,$3,$4,$5,512)`,
      [team, REGISTRY, `${team}/gcretry`, sharedDigest, digestFor('retry-layer')]
    )
    const blobRows = async () =>
      (
        await pool.query(
          `select count(*)::int as n from plane_team_image_blobs
            where registry=$1 and repository=$2 and image_digest=$3`,
          [REGISTRY, `${team}/gcretry`, sharedDigest]
        )
      ).rows[0].n as number

    const failing = fakeDeleter((tag) =>
      tag === second.tag ? new Error('registry unavailable') : 'deleted'
    )
    const report = await pruneBuildImageTags(pool, { keep: 0 }, failing.deps)
    expect(report.buildImagesDeleted).toBe(1)
    expect(report.buildImageDeleteFailures).toBe(1)
    expect(failing.calls.map((entry) => entry.tag)).toEqual([first.tag, second.tag])
    expect(await collectedDigests(container.containerId)).not.toContain(sharedDigest)
    expect(await blobRows()).toBe(1)

    const retryFake = fakeDeleter()
    const retry = await pruneBuildImageTags(pool, { keep: 0 }, retryFake.deps)
    expect(retry.buildImagesDeleted).toBe(1)
    expect(retryFake.calls.map((entry) => entry.tag)).toEqual([second.tag])
    expect(await collectedDigests(container.containerId)).toContain(sharedDigest)
    expect(await blobRows()).toBe(0)
  })

  it('protects a shared digest across all sibling tags with idempotent sweeps', async () => {
    const container = await createContainer('gcprot')
    const sharedDigest = digestFor('prot-shared')
    const first = await seedDeploymentBuild(container, 'gcprot', {
      label: 'prot1',
      ageHours: 96,
      digest: sharedDigest,
      active: true,
    })
    const second = await seedDeploymentBuild(container, 'gcprot', {
      label: 'prot2',
      ageHours: 72,
      digest: sharedDigest,
    })
    await pool.query(
      `insert into plane_team_image_blobs
         (team_id, registry, repository, image_digest, digest, bytes)
       values ($1,$2,$3,$4,$5,1024)`,
      [team, REGISTRY, `${team}/gcprot`, sharedDigest, digestFor('prot-layer')]
    )
    for (let pass = 0; pass < 2; pass++) {
      const fake = fakeDeleter()
      const report = await pruneBuildImageTags(pool, { keep: 0 }, fake.deps)
      expect(report.buildImagesDeleted).toBe(0)
      expect(fake.calls).toEqual([])
    }
    expect(first.digest).toBe(sharedDigest)
    expect(second.digest).toBe(sharedDigest)
    expect(await collectedDigests(container.containerId)).not.toContain(sharedDigest)
    const tags = (
      await pool.query(
        `select count(*)::int as n from plane_collected_build_image_tags
          where registry=$1 and repository=$2`,
        [REGISTRY, `${team}/gcprot`]
      )
    ).rows[0].n
    expect(tags).toBe(0)
    const blobs = (
      await pool.query(
        `select count(*)::int as n from plane_team_image_blobs
          where registry=$1 and repository=$2 and image_digest=$3`,
        [REGISTRY, `${team}/gcprot`, sharedDigest]
      )
    ).rows[0].n
    expect(blobs).toBe(1)
  })

  it('skips deletion when activation commits during credential lookup', async () => {
    const name = 'gcactrace'
    const container = await createContainer(name)
    const older = await seedDeploymentBuild(container, name, { label: 'act-old', ageHours: 96 })
    const newer = await seedDeploymentBuild(container, name, {
      label: 'act-new',
      ageHours: 12,
      active: true,
    })
    const calls: string[] = []
    const deleteTag: BuildImageTagDeleter = async (input) => {
      calls.push(input.tag)
      return 'deleted'
    }
    const activationCommitted = deferred<void>()
    const finishCredentials = deferred<void>()
    const gc = pruneBuildImageTags(
      pool,
      { keep: 0 },
      {
        registry: REGISTRY,
        deleteTag,
        pushCredentialProvider: async (input) => {
          if (input.buildId === older.buildId) {
            await pool.query(
              'update plane_containers set active_deployment_id=$2 where container_id=$1',
              [container.containerId, older.deploymentId]
            )
            activationCommitted.resolve()
            await finishCredentials.promise
          }
          return { registry: REGISTRY, username: 'gc-push-user', password: 'gc-push-password' }
        },
      },
      { batchSize: 1 }
    )
    await activationCommitted.promise
    finishCredentials.resolve()
    const report = await gc
    expect(newer.deploymentId).not.toBe(older.deploymentId)
    expect(calls).toEqual([])
    expect(report).toMatchObject({
      buildImagesDeleted: 0,
      buildImagesAlreadyGone: 0,
      buildImageDeleteFailures: 0,
    })
    expect(await collectedDigests(container.containerId)).toEqual([])
  })

  it('serializes a winning delete with a concurrent rollback validation', async () => {
    const name = 'gcdelrace'
    const created = await call('POST', base, {
      name,
      image: `${REGISTRY}/${team}/${name}:base`,
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(created.status).toBe(201)
    const containerId = created.body.data.container.containerId as string
    createdContainers.push(containerId)
    const firstDeploymentId = created.body.data.deployment.deploymentId as string
    const firstDigest = digestFor('api-image')
    const collected = await seedSucceededBuildForDeployment({ containerId }, name, {
      label: 'del-old',
      deploymentId: firstDeploymentId,
      digest: firstDigest,
      ageHours: 96,
    })
    const secondDigest = digestFor('del-new')
    const patched = await call('PATCH', `${base}/${name}`, {
      image: `${REGISTRY}/${team}/${name}@${secondDigest}`,
    })
    expect(patched.status).toBe(200)
    const secondDeploymentId = patched.body.data.deployment.deploymentId as string

    const planned = await call('GET', `${base}/${name}/rollback/${firstDeploymentId}/plan`)
    expect(planned.status).toBe(200)
    expect(planned.body.data.plan).toMatchObject({
      rollbackable: true,
      mode: 're-pull-digest',
    })

    const deleteEntered = deferred<void>()
    const finishDelete = deferred<void>()
    const calls: string[] = []
    const deleteTag: BuildImageTagDeleter = async (input) => {
      calls.push(input.tag)
      deleteEntered.resolve()
      await finishDelete.promise
      return 'deleted'
    }
    const gc = pruneBuildImageTags(
      pool,
      { keep: 0 },
      {
        registry: REGISTRY,
        deleteTag,
        pushCredentialProvider: () => ({
          registry: REGISTRY,
          username: 'gc-push-user',
          password: 'gc-push-password',
        }),
      },
      { batchSize: 1 }
    )
    await deleteEntered.promise
    const rollback = call('POST', `${base}/${name}/rollback`, {
      deploymentId: firstDeploymentId,
      confirmation: {
        activeDeploymentId: planned.body.data.plan.activeDeploymentId,
        mode: planned.body.data.plan.mode,
        envDiff: planned.body.data.envDiff,
      },
    })
    try {
      await waitForAdvisoryWaiter(`plane-container:${team}:${cell}:${name}`)
    } finally {
      finishDelete.resolve()
    }
    const [report, refused] = await Promise.all([gc, rollback])
    expect(calls).toEqual([collected.tag])
    expect(report.buildImagesDeleted).toBe(1)
    expect(await collectedDigests(containerId)).toEqual([firstDigest])
    expect(refused.status).toBe(409)
    expect(refused.body.error?.code ?? refused.body.code).toBe('OF_DEPLOYMENT_IMAGE_GONE')
    const active = (
      await pool.query('select active_deployment_id from plane_containers where container_id=$1', [
        containerId,
      ])
    ).rows[0]
    expect(active.active_deployment_id).toBe(secondDeploymentId)
    const published = (
      await pool.query(
        `select count(*)::int as n from plane_container_deployments
          where container_id=$1 and image_digest=$2 and deployment_id <> $3`,
        [containerId, firstDigest, firstDeploymentId]
      )
    ).rows[0]
    expect(published.n).toBe(0)
  })

  it('reaches later eligible tags past a protected first page within a fixed budget', async () => {
    const container = await createContainer('gcprog')
    // Protected oldest row: the active deployment is kept with keep=0.
    const active = await seedDeploymentBuild(container, 'gcprog', {
      label: 'prog-active',
      ageHours: 96,
      active: true,
    })
    // Four eligible builds share a finish time; build_id breaks the tie.
    const eligible: SeededBuild[] = []
    for (let i = 0; i < 4; i++) {
      eligible.push(
        await seedDeploymentBuild(container, 'gcprog', {
          label: `prog-${i}`,
          ageHours: 72,
        })
      )
    }
    eligible.sort((a, b) => (a.buildId < b.buildId ? -1 : a.buildId > b.buildId ? 1 : 0))
    await pool.query(
      `update plane_image_builds
          set finished_at = now() - interval '72 hours'
        where build_id = any($1::text[])`,
      [eligible.map((build) => build.buildId)]
    )
    const fake = fakeDeleter()

    const first = await pruneBuildImageTags(pool, { keep: 0 }, fake.deps, { batchSize: 1 })
    expect(first.buildImagesDeleted).toBe(1)
    expect(first.truncated).toBe(true)
    expect(fake.calls.map((entry) => entry.tag)).toEqual([eligible[0]!.tag])

    const second = await pruneBuildImageTags(pool, { keep: 0 }, fake.deps, { batchSize: 1 })
    expect(second.buildImagesDeleted).toBe(1)
    expect(fake.calls.map((entry) => entry.tag)).toEqual([eligible[0]!.tag, eligible[1]!.tag])

    // Exit on the time budget after the first row of a two-row page.
    const clock = [0, 2]
    let tick = 0
    const third = await pruneBuildImageTags(pool, { keep: 0 }, fake.deps, {
      batchSize: 2,
      budgetMs: 1,
      now: () => clock[Math.min(tick++, clock.length - 1)]!,
    })
    expect(third.buildImagesDeleted).toBe(1)
    expect(third.truncated).toBe(true)
    expect(fake.calls.map((entry) => entry.tag)).toEqual([
      eligible[0]!.tag,
      eligible[1]!.tag,
      eligible[2]!.tag,
    ])

    const fourth = await pruneBuildImageTags(pool, { keep: 0 }, fake.deps, { batchSize: 1 })
    expect(fourth.buildImagesDeleted).toBe(1)
    expect(fake.calls.map((entry) => entry.tag)).toEqual([
      eligible[0]!.tag,
      eligible[1]!.tag,
      eligible[2]!.tag,
      eligible[3]!.tag,
    ])

    // A further sweep finds nothing and never touches the active image.
    const settled = await pruneBuildImageTags(pool, { keep: 0 }, fake.deps, { batchSize: 1 })
    expect(settled.buildImagesDeleted).toBe(0)
    expect(settled.truncated).toBe(false)
    expect(fake.calls.map((entry) => entry.tag)).not.toContain(active.tag)
    expect(await collectedDigests(container.containerId)).not.toContain(active.digest)
    expect((await collectedDigests(container.containerId)).sort()).toEqual(
      eligible.map((build) => build.digest).sort()
    )
  })

  it('records already-gone tags as collected and leaves failures for retry', async () => {
    const container = await createContainer('gcfail')
    const failing = await seedDeploymentBuild(container, 'gcfail', { label: 'fail1', ageHours: 96 })
    const gone = await seedDeploymentBuild(container, 'gcfail', { label: 'fail2', ageHours: 72 })
    await seedDeploymentBuild(container, 'gcfail', { label: 'fail3', ageHours: 24, active: true })
    const fake = fakeDeleter((tag) =>
      tag === failing.tag ? new Error('registry unavailable') : 'gone'
    )
    const report = await pruneBuildImageTags(pool, { keep: 0 }, fake.deps)
    expect(report.buildImagesDeleted).toBe(0)
    expect(report.buildImagesAlreadyGone).toBe(1)
    expect(report.buildImageDeleteFailures).toBe(1)
    expect(await collectedDigests(container.containerId)).toEqual([gone.digest])

    // The failed tag is retried (and now deleted) on the next pass.
    const retry = fakeDeleter()
    const second = await pruneBuildImageTags(pool, { keep: 0 }, retry.deps)
    expect(second.buildImagesDeleted).toBe(1)
    expect(retry.calls.map((entry) => entry.tag)).toEqual([failing.tag])
  })

  it('never deletes outside the configured registry namespace', async () => {
    const container = await createContainer('gcns')
    const foreign = await seedDeploymentBuild(container, 'gcns', {
      label: 'ns1',
      ageHours: 96,
      imageRef: `other.example.test/${team}/gcns:build-placeholder`,
    })
    // Re-point the seeded rid at the canonical tag spelling under a foreign
    // registry so only the namespace check can refuse it.
    await pool.query('update plane_image_builds set image_ref=$2 where build_id=$1', [
      foreign.buildId,
      `other.example.test/${team}/gcns:${foreign.tag}`,
    ])
    const wrongRepo = await seedDeploymentBuild(container, 'gcns', {
      label: 'ns2',
      ageHours: 72,
      imageRef: `${REGISTRY}/other-team/gcns:build-placeholder`,
    })
    await pool.query('update plane_image_builds set image_ref=$2 where build_id=$1', [
      wrongRepo.buildId,
      `${REGISTRY}/other-team/gcns:${wrongRepo.tag}`,
    ])
    const fake = fakeDeleter()
    const report = await pruneBuildImageTags(pool, { keep: 0 }, fake.deps)
    expect(fake.calls).toEqual([])
    expect(report.buildImagesDeleted).toBe(0)
    expect(await collectedDigests(container.containerId)).toEqual([])
  })

  it('retains terminal build rows until both the window passes and the deployment is gone', async () => {
    const container = await createContainer('gcrows')
    // Old, but its deployment row is still retained: kept regardless.
    const keptByDeployment = await seedDeploymentBuild(container, 'gcrows', {
      label: 'rows-kept',
      ageHours: 24 * 40,
      buildStatus: 'FAILED',
      deploymentStatus: 'FAILED',
      stageLog: true,
    })
    // Old with the deployment pruned (history pruning): deleted with logs.
    const expired = await seedDeploymentBuild(container, 'gcrows', {
      label: 'rows-expired',
      ageHours: 24 * 40,
      stageLog: true,
    })
    await pool.query('delete from plane_container_deployments where deployment_id=$1', [
      expired.deploymentId,
    ])
    const expiredRow = (
      await pool.query('select deployment_id from plane_image_builds where build_id=$1', [
        expired.buildId,
      ])
    ).rows[0]
    expect(expiredRow.deployment_id).toBeNull()
    // Fresh with the deployment pruned: inside the window, kept.
    const fresh = await seedDeploymentBuild(container, 'gcrows', {
      label: 'rows-fresh',
      ageHours: 24 * 2,
      stageLog: true,
    })
    await pool.query('delete from plane_container_deployments where deployment_id=$1', [
      fresh.deploymentId,
    ])

    const report = await pruneImageBuildRows(pool, { retentionDays: 30 })
    expect(report.imageBuildsDeleted).toBeGreaterThanOrEqual(1)
    expect(report.buildStageLogsDeleted).toBeGreaterThanOrEqual(1)

    const remaining = (
      await pool.query('select build_id from plane_image_builds where container_id=$1', [
        container.containerId,
      ])
    ).rows.map((row: any) => row.build_id)
    expect(remaining).toContain(keptByDeployment.buildId)
    expect(remaining).toContain(fresh.buildId)
    expect(remaining).not.toContain(expired.buildId)
    const orphanLogs = (
      await pool.query('select count(*)::int as n from plane_build_stage_logs where build_id=$1', [
        expired.buildId,
      ])
    ).rows[0].n
    expect(orphanLogs).toBe(0)
    const keptLogs = (
      await pool.query('select count(*)::int as n from plane_build_stage_logs where build_id=$1', [
        keptByDeployment.buildId,
      ])
    ).rows[0].n
    expect(keptLogs).toBe(1)
  })

  it('prunes rows without registry deps through the combined pass', async () => {
    const container = await createContainer('gccmb')
    const expired = await seedDeploymentBuild(container, 'gccmb', {
      label: 'cmb-expired',
      ageHours: 24 * 40,
      stageLog: true,
    })
    await pool.query('delete from plane_container_deployments where deployment_id=$1', [
      expired.deploymentId,
    ])
    const report = await pruneBuildImages(pool, { keep: 10, retentionDays: 30 }, undefined)
    expect(report.buildImagesDeleted).toBe(0)
    const remaining = (
      await pool.query('select build_id from plane_image_builds where build_id=$1', [
        expired.buildId,
      ])
    ).rows
    expect(remaining).toEqual([])
  })
})
