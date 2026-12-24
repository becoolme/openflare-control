/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * End-to-end management API: create a cell, worker, bundle, version, vars,
 * secrets, hostnames; publish; verify the cell channels (desired/ack, ops,
 * logs); read everything back through the API; then delete.
 *
 * Requires DATABASE_URL (CI provides Postgres); skipped otherwise.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'e2e-admin-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(_key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(digest, body)
    return { key: bundleKeyFor(digest), sha256: digest }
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
}

maybe('management API e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `e2e-${suffix}`
  const provisionCellToken = async (cellId: string) => {
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cellId]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cellId, createHash('sha256').update(TOKEN).digest('hex')]
    )
  }
  const team = `team-${suffix}`
  const worker = 'hello'
  const versionId = `v-${suffix}`
  const hostname = `hello-${suffix}.example.test`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }
  const base = `/api/v1/cells/${cell}`

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
      signing: resolvePlaneSigningKey('e2e-signing-secret-0123456789abcdef'),
      activationAckTimeoutMs: 0,
    })
    await provisionCellToken(cell)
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

  const seedLogWorker = async (name: string, cellId = cell) => {
    const logTeam = `${team}-${name}`
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [logTeam, logTeam])
    const id = `${logTeam}:${name}`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [id, logTeam, cellId, name]
    )
    return id
  }

  it('keeps proxy credentials scoped to a cell and admits only the verified mount incarnation', async () => {
    const owner = 'proxy-' + suffix
    const name = 'proxy-' + suffix
    const root = base + '/r2/buckets'
    await call('POST', '/api/v1/teams', { teamId: owner, name: owner })
    const credentials = { accessKeyId: 'fixture-id', secretAccessKey: 'fixture-secret' }
    const backend = {
      type: 's3',
      bucket: 'fixture-remote',
      region: 'us-east-1',
      prefix: 'tests/' + suffix + '/',
      credentials,
    }
    const create = (bucketName: string, config = backend) =>
      call('POST', root, { teamId: owner, bucketName, backend: config })
    const transient = await call('POST', base + '/r2/backend-tests', {
      teamId: owner,
      backend,
      writeTest: true,
    })
    expect(transient.status).toBe(202)
    expect((await create(name)).status).toBe(409)
    const {
      rows: [temp],
    } = await pool.query(
      'select m.bucket_id,o.seq,o.payload from plane_r2_mounts m join plane_cell_ops o on o.id=m.probe_id::text where o.id=$1',
      [transient.body.data.opId]
    )
    expect(temp.payload.writeTest).toBe(true)
    expect(JSON.stringify(temp.payload)).not.toContain(credentials.secretAccessKey)
    expect((await call('GET', root + '?teamId=' + owner)).body.data.buckets).toHaveLength(0)
    await call('POST', '/api/internal/clusters/' + cell + '/of/cell-ops/ack', {
      acks: [
        {
          seq: Number(temp.seq),
          status: 'DONE',
          result: { reachable: true, empty: true, readWrite: true },
        },
      ],
    })
    expect(
      (await pool.query('select 1 from plane_r2_mounts where bucket_id=$1', [temp.bucket_id]))
        .rowCount
    ).toBe(0)
    const first = await create(name)
    expect(first.status).toBe(201)
    const id = first.body.data.bucket.bucket_id
    expect(id).toMatch(/^ofp-[0-9a-f]{26}$/)
    expect((await create(name)).body.data.bucket.bucket_id).toBe(id)
    expect((await create(name, { ...backend, region: 'us-west-2' })).status).toBe(409)
    expect((await create(name + '-b', { ...backend, prefix: backend.prefix + 'b/' })).status).toBe(
      409
    )
    const path = '/api/internal/clusters/' + cell + '/of/r2-mounts/'
    const resolve = (key: string, team = owner) => call('GET', path + key + '?team=' + team)
    expect((await resolve(id)).status).toBe(404)
    expect(
      (await call('POST', root + '/' + name + '/ops', { kind: 'R2_LIST', payload: {} })).status
    ).toBe(409)
    expect((await call('GET', root + '/' + name + '/stats')).status).toBe(409)
    const probe = async () =>
      (
        await pool.query(
          'select m.*,o.seq from plane_r2_mounts m join plane_cell_ops o on o.id=m.probe_id::text where m.bucket_id=$1',
          [id]
        )
      ).rows[0]
    const initial = await probe()
    expect(initial.credentials).not.toContain(credentials.secretAccessKey)
    expect((await resolve(initial.probe_key, 'unrelated')).status).toBe(404)
    expect((await resolve(initial.probe_key)).body.secretAccessKey).toBe(
      credentials.secretAccessKey
    )
    const ack = async (seq: string, reachable: boolean) =>
      call('POST', '/api/internal/clusters/' + cell + '/of/cell-ops/ack', {
        acks: [
          {
            seq: Number(seq),
            status: reachable ? 'DONE' : 'FAILED',
            result: { reachable, empty: true, readWrite: reachable },
          },
        ],
      })
    await ack(initial.seq, true)
    expect((await resolve(id)).body.region).toBe('us-east-1')
    // Concurrent console refreshes share one cell scan: the pending-op claim
    // is a single critical section, not a check-then-insert race.
    await pool.query(
      `update plane_cells set capabilities='{"r2":true}'::jsonb where cluster_id=$1`,
      [cell]
    )
    const refreshes = await Promise.all(
      Array.from({ length: 4 }, () =>
        call('GET', root + '/' + name + '/stats?refresh=1&waitMs=150')
      )
    )
    expect(refreshes.map((res) => res.status)).toEqual([200, 200, 200, 200])
    const statsOps = await pool.query(
      `select id from plane_cell_ops
        where cell_id=$1 and resource_key=$2 and kind='R2_STATS' and status='PENDING'`,
      [cell, id]
    )
    expect(statsOps.rowCount).toBe(1)
    // The claim really is one critical section: a refresh waits for the
    // per-bucket claim lock instead of selecting and inserting concurrently.
    const blocker = await pool.connect()
    try {
      await blocker.query('begin')
      await blocker.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `r2-stats:${cell}:${String(id)}`,
      ])
      let settled = false
      const waiting = call('GET', root + '/' + name + '/stats?refresh=1&waitMs=100').finally(() => {
        settled = true
      })
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(settled).toBe(false)
      await blocker.query('rollback')
      expect((await waiting).status).toBe(200)
    } finally {
      blocker.release()
    }
    // Leave no pending scan behind for the later cell-ops dispatch assertions.
    await pool.query(
      `delete from plane_cell_ops where cell_id=$1 and resource_key=$2 and kind='R2_STATS'`,
      [cell, id]
    )
    const rotate = () =>
      call('POST', root + '/' + name + '/probe', {
        credentials: { ...credentials, secretAccessKey: 'replacement' },
      })
    await rotate()
    const older = await probe()
    await rotate()
    const newer = await probe()
    // Only the newest probe may stay dispatchable: superseded probes are
    // retired so they cannot pile up as pending cell ops or consume FIFO
    // dispatch slots for a mount that has moved on.
    const probeOps = await pool.query(
      `select id, status, expires_at from plane_cell_ops
        where cell_id=$1 and resource_key=$2 and kind='R2_PROXY_PROBE' order by seq`,
      [cell, id]
    )
    const pendingProbes = probeOps.rows.filter((op) => op.status === 'PENDING')
    expect(pendingProbes.map((op) => op.id)).toEqual([String(newer.probe_id)])
    expect(pendingProbes[0]!.expires_at).not.toBeNull()
    expect(probeOps.rows.filter((op) => op.status === 'EXPIRED').length).toBeGreaterThan(0)
    await ack(older.seq, true)
    await ack(newer.seq, false)
    expect((await resolve(id)).body.secretAccessKey).toBe(credentials.secretAccessKey)
    await rotate()
    const superseded = await probe()
    await call('POST', root + '/' + name + '/probe', {})
    const readOnly = await probe()
    expect((await resolve(readOnly.probe_key)).body.secretAccessKey).toBe(
      credentials.secretAccessKey
    )
    await ack(superseded.seq, true)
    await ack(readOnly.seq, true)
    expect((await resolve(id)).body.secretAccessKey).toBe(credentials.secretAccessKey)
    await rotate()
    await ack((await probe()).seq, true)
    expect((await resolve(id)).body.secretAccessKey).toBe('replacement')
    expect(JSON.stringify((await call('GET', root)).body)).not.toContain('replacement')
    const detach = async (emptyUploads: boolean) => {
      const request = await call('DELETE', root + '/' + name)
      expect(request.status).toBe(202)
      expect((await create(name)).body.data.bucket.backend_state).toBe('detaching')
      const {
        rows: [op],
      } = await pool.query('select seq from plane_cell_ops where id=$1', [request.body.data.opId])
      expect((await resolve(id)).status).toBe(404)
      await call('POST', '/api/internal/clusters/' + cell + '/of/cell-ops/ack', {
        acks: [{ seq: Number(op.seq), status: 'DONE', result: { emptyUploads } }],
      })
    }
    await detach(false)
    expect((await resolve(id)).body.secretAccessKey).toBe('replacement')
    await detach(true)
    expect((await resolve(id)).status).toBe(404)
    expect((await create(name)).status).toBe(409)
  })

  it('paginates matching worker logs without losing timestamp ties and tails newer inserts', async () => {
    const target = `${cell}-log-page`
    try {
      await pool.query(
        `insert into plane_logs (cell_id,worker_id,seq,ts_ms,level,message)
        values ($1,'a:x',1,100,'warn','disk 100%'),($1,'a:x',2,100,'warn','Disk 100%'),
        ($1,'b:x',3,100,'warn','disk 100%'),($1,'a:x',4,101,'info','disk 100%')`,
        [target]
      )
      const path = `/api/v1/cells/${target}/logs?workerId=a:x&level=warn&q=100%25&since=99&until=100&limit=1`
      const first = await call('GET', path)
      expect(first.status).toBe(200)
      expect(first.body.data.logs.map((r: { seq: number }) => r.seq)).toEqual([2])
      const next = await call('GET', path + '&before=' + first.body.data.nextCursor)
      expect(next.body.data.logs.map((r: { seq: number }) => r.seq)).toEqual([1])
      expect(next.body.data.nextCursor).toBeNull()
      await pool.query(
        `insert into plane_logs(cell_id,worker_id,seq,ts_ms,level,message)
        values($1,'a:x',5,99,'warn','Disk 100%')`,
        [target]
      )
      const tail = await call('GET', path + '&afterId=' + first.body.data.logs[0].id)
      expect(tail.body.data.logs.map((r: { seq: number }) => r.seq)).toEqual([5])
      for (const invalid of [
        'before=garbage',
        'afterId=9999999999999999999',
        'before=2:1&afterId=1',
        'limit=bad',
      ]) {
        expect((await call('GET', `/api/v1/cells/${target}/logs?${invalid}`)).status).toBe(400)
      }
    } finally {
      await pool.query('delete from plane_logs where cell_id=$1', [target])
    }
  })

  it('ignores legacy log records for workers assigned to another cell', async () => {
    const foreignCell = `${cell}-foreign`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [foreignCell])
    const ownedWorkerId = await seedLogWorker('ingest-owned')
    const foreignWorkerId = await seedLogWorker('ingest-foreign', foreignCell)
    const res = await call('POST', '/api/internal/clusters/' + cell + '/of/logs', {
      bootId: 'ownership-boot',
      records: [
        { workerId: ownedWorkerId, seq: 1, tsMs: Date.now(), message: 'owned' },
        { workerId: foreignWorkerId, seq: 1, tsMs: Date.now(), message: 'foreign' },
      ],
    })
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ accepted: 1, dropped: 1 })
    const stored = await pool.query(
      'select worker_id from plane_logs where cell_id=$1 and worker_id=any($2::text[])',
      [cell, [ownedWorkerId, foreignWorkerId]]
    )
    expect(stored.rows).toEqual([{ worker_id: ownedWorkerId }])
  })

  it('never exposes a higher tail id while an earlier upload for the same cell is pending', async () => {
    const workerId = await seedLogWorker('commit-order')
    const blocker = await pool.connect()
    const push = (seq: number) =>
      call('POST', '/api/internal/clusters/' + cell + '/of/logs', {
        records: [{ workerId, seq, tsMs: 42 }],
      })
    const timeline = '/api/v1/cells/' + cell + '/logs?workerId=' + workerId
    try {
      await blocker.query('begin')
      const pid = (await blocker.query('select pg_backend_pid() as pid')).rows[0].pid
      await blocker.query(
        'insert into plane_logs(cell_id,worker_id,seq,ts_ms) values ($1,$2,1,42)',
        [cell, workerId]
      )
      const first = push(1)
      async function waitingOn(pid: number) {
        const wait = await pool.query(
          'select pid from pg_stat_activity where $1=any(pg_blocking_pids(pid))',
          [pid]
        )
        return wait.rows[0]?.pid as number | undefined
      }
      await expect.poll(() => waitingOn(pid)).toBeTypeOf('number')
      const firstWriter = (await waitingOn(pid))!
      let secondFinished = false
      const second = push(2).then((result) => {
        secondFinished = true
        return result
      })
      // A regressed writer may finish here instead of waiting for the first.
      await expect
        .poll(async () => secondFinished || Boolean(await waitingOn(firstWriter)))
        .toBe(true)
      const interim = (await call('GET', timeline + '&afterId=0')).body.data.logs
      const cursor = interim.at(-1)?.id ?? '0'
      await blocker.query('rollback')
      expect((await first).body.data.accepted).toBe(1)
      expect((await second).body.data.accepted).toBe(1)
      const rest = (await call('GET', timeline + '&afterId=' + cursor)).body.data.logs
      expect([...interim, ...rest].map((record) => record.seq)).toEqual([1, 2])
    } finally {
      await blocker.query('rollback')
      blocker.release()
    }
  })

  it('drains concurrent pod uploads across pages and resumes after replay without gaps', async () => {
    const workerId = await seedLogWorker('tail')
    const path = '/api/v1/cells/' + cell + '/logs?workerId=' + workerId + '&limit=73'
    const upload = (podId: string) => {
      const records = Array.from({ length: 300 }, (_, seq) => ({
        workerId,
        seq,
        tsMs: 9000 - seq,
        message: podId + '-' + seq,
      }))
      return call('POST', '/api/internal/clusters/' + cell + '/of/logs', {
        podId,
        bootId: podId,
        records: [null, ...records],
      })
    }
    let cursor = '0'
    const seen = new Set<string>()
    async function drainPage() {
      const response = await call('GET', path + '&afterId=' + cursor)
      expect(response.status).toBe(200)
      for (const record of response.body.data.logs) {
        expect(BigInt(record.id)).toBeGreaterThan(BigInt(cursor))
        expect(seen.has(record.message)).toBe(false)
        seen.add(record.message)
        cursor = record.id
      }
      return response.body.data.hasMore
    }
    const pods = ['east', 'north', 'west']
    let finished = false
    const writes = Promise.all(pods.map(upload)).finally(() => {
      finished = true
    })
    do {
      await drainPage()
    } while (!finished)
    for (const result of await writes) {
      expect(result.body.data).toEqual({ accepted: 300, dropped: 1 })
    }
    expect((await upload('east')).body.data).toEqual({ accepted: 0, dropped: 301 })
    while (await drainPage()) {
      /* Resume from the last observed id. */
    }
    expect(seen.size).toBe(900)
  })

  it('runs the full resource lifecycle over HTTP', async () => {
    // cell + worker
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'E2E' })).status).toBe(201)
    expect(
      (
        await call('POST', `${base}/workers`, {
          teamId: team,
          name: worker,
          entrypoint: 'src/index.ts',
        })
      ).status
    ).toBe(201)

    // bundle upload is content-addressed and digest-checked
    const bundle = new TextEncoder().encode(
      `export default { fetch: () => new Response('${suffix}') }`
    )
    const digest = sha256(bundle)
    const put = await app.request(`${base}/bundles/${digest}`, {
      method: 'PUT',
      headers: auth,
      body: bundle,
    })
    expect(put.status).toBe(201)
    const badDigest = 'f'.repeat(64)
    expect(
      (
        await app.request(`${base}/bundles/${badDigest}`, {
          method: 'PUT',
          headers: auth,
          body: bundle,
        })
      ).status
    ).toBe(400)

    // vars / secrets / hostname
    expect(
      (
        await call('PUT', `${base}/teams/${team}/workers/${worker}/vars/GREETING`, {
          value: 'hi',
        })
      ).status
    ).toBe(200)
    expect(
      (
        await call('PUT', `${base}/teams/${team}/workers/${worker}/secrets/API_KEY`, {
          value: 'super-secret',
        })
      ).status
    ).toBe(200)
    expect(
      (await call('POST', `${base}/teams/${team}/workers/${worker}/hostnames`, { hostname })).status
    ).toBe(201)
    const storedSecret = await pool.query(
      'select value from plane_secrets where worker_id=$1 and key=$2',
      [`${team}:${worker}`, 'API_KEY']
    )
    const storedValue = (storedSecret.rows[0] as { value: string }).value
    expect(storedValue).not.toBe('super-secret')
    expect(TEST_SECRETS_CIPHER.isEncrypted(storedValue)).toBe(true)
    expect(
      TEST_SECRETS_CIPHER.decrypt(
        storedValue,
        secretContexts.workerSecret(`${team}:${worker}`, 'API_KEY')
      )
    ).toBe('super-secret')

    // Batch var/secret writes publish once per call and are all-or-nothing:
    // three vars and two secrets below each advance the publication count by
    // exactly one, and a conflicting entry rejects the whole batch.
    const publicationCount = async () =>
      Number(
        (
          await pool.query(
            'select count(*)::int as n from plane_publications where cell_id=$1 and worker_id=$2',
            [cell, `${team}:${worker}`]
          )
        ).rows[0].n
      )
    const beforeBatch = await publicationCount()
    const batchVars = await call('PUT', `${base}/teams/${team}/workers/${worker}/vars`, {
      entries: [
        { key: 'BATCH_A', value: '1' },
        { key: 'BATCH_B', value: '2' },
        { key: 'GREETING', value: 'hi2' },
      ],
    })
    expect(batchVars.status).toBe(200)
    expect(batchVars.body.data.keys).toEqual(['BATCH_A', 'BATCH_B', 'GREETING'])
    expect(await publicationCount()).toBe(beforeBatch + 1)
    const batchSecrets = await call('PUT', `${base}/teams/${team}/workers/${worker}/secrets`, {
      entries: [
        { key: 'BATCH_S1', value: 'v1' },
        { key: 'BATCH_S2', value: 'v2' },
      ],
    })
    expect(batchSecrets.status).toBe(200)
    expect(batchSecrets.body.data.keys).toEqual(['BATCH_S1', 'BATCH_S2'])
    expect(await publicationCount()).toBe(beforeBatch + 2)
    const conflict = await call('PUT', `${base}/teams/${team}/workers/${worker}/vars`, {
      entries: [
        { key: 'BATCH_C', value: 'x' },
        { key: 'API_KEY', value: 'y' },
      ],
    })
    expect(conflict.status).toBe(409)
    expect(await publicationCount()).toBe(beforeBatch + 2)
    const varsAfter = await call('GET', `${base}/teams/${team}/workers/${worker}/vars`)
    expect(varsAfter.body.data.vars).toEqual(
      expect.arrayContaining([
        { key: 'BATCH_A', value: '1' },
        { key: 'BATCH_B', value: '2' },
        { key: 'GREETING', value: 'hi2' },
      ])
    )
    expect(varsAfter.body.data.vars.some((v: { key: string }) => v.key === 'BATCH_C')).toBe(false)
    const duplicate = await call('PUT', `${base}/teams/${team}/workers/${worker}/vars`, {
      entries: [
        { key: 'BATCH_DUP', value: '1' },
        { key: 'BATCH_DUP', value: '2' },
      ],
    })
    expect(duplicate.status).toBe(400)
    expect(await publicationCount()).toBe(beforeBatch + 2)
    // A batch that would cross the 128-entry environment budget is rejected
    // whole: no partial import and no publication.
    const overBudget = await call('PUT', `${base}/teams/${team}/workers/${worker}/vars`, {
      entries: Array.from({ length: 128 }, (_, i) => ({ key: `BUDGET_${i}`, value: 'x' })),
    })
    expect(overBudget.status).toBe(409)
    expect(overBudget.body.error.code).toBe('OF_WORKER_ENV_LIMIT')
    expect(await publicationCount()).toBe(beforeBatch + 2)
    const varsAfterBudget = await call('GET', `${base}/teams/${team}/workers/${worker}/vars`)
    expect(varsAfterBudget.body.data.vars.some((v: { key: string }) => v.key === 'BUDGET_0')).toBe(
      false
    )

    // version + activate
    const created = await call('POST', `${base}/teams/${team}/workers/${worker}/versions`, {
      versionId,
      bundleSha256: digest,
      bundleBytes: bundle.byteLength,
      compatibilityDate: '2025-01-01',
      vars: { GREETING: 'hi' },
      crons: [],
    })
    expect(created.status).toBe(201)
    expect(
      (
        await call(
          'POST',
          `${base}/teams/${team}/workers/${worker}/versions/${versionId}/activate`,
          {}
        )
      ).status
    ).toBe(202)

    const detail = await call('GET', `${base}/teams/${team}/workers/${worker}`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.worker.activeVersionId).toBe(versionId)
    expect(detail.body.data.secretKeys).toEqual(['API_KEY', 'BATCH_S1', 'BATCH_S2'])

    // the list surfaces the active version's real upload time as deployedAt —
    // never the compatibility date, which is a runtime contract, not a timestamp
    const list = await call('GET', `${base}/workers`)
    expect(list.status).toBe(200)
    const row = list.body.data.workers.find((w: { name: string }) => w.name === worker)
    expect(row).toBeTruthy()
    expect(typeof row.deployedAt).toBe('string')
    const deployedMs = Date.parse(row.deployedAt)
    expect(Number.isNaN(deployedMs)).toBe(false)
    expect(Math.abs(Date.now() - deployedMs)).toBeLessThan(60_000)
    expect(row.deployedAt).not.toBe(row.compatibilityDate)
    const patched = await call('PATCH', `${base}/teams/${team}/workers/${worker}`, {
      entrypoint: 'src/other.ts',
      compatibilityDate: '2025-02-02',
    })
    expect(patched.status).toBe(200)
    expect(patched.body.data.worker.entrypoint).toBe('src/other.ts')

    // publish + cell desired
    const published = await call('POST', `${base}/publish`, { cause: 'E2E' })
    expect(published.status).toBe(201)
    const revision = published.body.data.revision as number
    const desired = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: auth,
    })
    expect(desired.status).toBe(200)
    const envelope = (await desired.json()) as {
      payload: {
        tenants: {
          tenantId: string
          workers: {
            workerId: string
            bindings: { type: string; name: string; varRef?: string; secretRef?: string }[]
          }[]
        }[]
      }
      payloadDigest: string
      envelopeDigest?: string
    }
    expect(envelope.payload.tenants[0]!.tenantId).toBe(team)
    expect(envelope.payload.tenants[0]!.workers[0]!.workerId).toBe(`${team}:${worker}`)
    const render = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: auth,
    })
    const inputs = (await render.json()) as {
      tenants: Record<string, { vars: Record<string, string>; secrets: Record<string, string> }>
    }
    const bindings = envelope.payload.tenants[0]!.workers[0]!.bindings
    const varRef = bindings.find((b) => b.type === 'var' && b.name === 'GREETING')!.varRef!
    const secretRef = bindings.find((b) => b.type === 'secret' && b.name === 'API_KEY')!.secretRef!
    expect(inputs.tenants[team]!.vars[varRef]).toBe('hi')
    expect(inputs.tenants[team]!.secrets[secretRef]).toBe('super-secret')
    const adminInputs = await call('GET', `${base}/render-inputs`)
    expect(adminInputs.status).toBe(200)
    expect(adminInputs.body.data.tenants[team].secrets[secretRef]).toBe('super-secret')

    // ACK from the cell; the management read sees APPLIED. The digests are
    // server-recorded publication fields (exactly what the cell echoes back).
    const detailPub = await call('GET', `${base}/publications/${revision}`)
    const publication = detailPub.body.data.publication as {
      payloadDigest: string
      envelopeDigest: string
    }
    const ack = await call(
      'POST',
      `/api/internal/clusters/${cell}/of/desired/ack`,
      {
        revision,
        payloadDigest: publication.payloadDigest,
        envelopeDigest: publication.envelopeDigest,
        fenceRevision: revision,
        status: 'APPLIED',
        capabilities: { cron: true, assets: true },
        podsApplied: true,
      },
      json
    )
    expect(ack.status).toBe(200)
    expect(ack.body.data.ackStatus).toBe('APPLIED')
    const publications = await call('GET', `${base}/publications?limit=5`)
    expect(publications.status).toBe(200)
    expect(publications.body.data.publications[0].revision).toBe(revision)

    // d1 + cell ops: enqueue over management, pull/ack over the cell channel.
    // The op can only target a database that exists on this cell.
    const db = await call('POST', `${base}/d1/databases`, {
      teamId: team,
      name: `e2e-db-${suffix}`.slice(0, 63),
    })
    expect(db.status).toBe(201)
    const databaseId = db.body.data.database.database_id as string
    const d1 = await call('POST', `${base}/d1-ops`, {
      databaseId,
      kind: 'EXECUTE',
      payload: { sql: 'create table if not exists t(v int)' },
    })
    expect(d1.status).toBe(201)
    const pulled = await app.request(`/api/internal/clusters/${cell}/of/d1-ops`, {
      headers: auth,
    })
    const ops = (await pulled.json()) as { data: { ops: { seq: number; databaseId: string }[] } }
    expect(ops.data.ops[0]!.databaseId).toBe(databaseId)
    const ackD1 = await call(
      'POST',
      `/api/internal/clusters/${cell}/of/d1-ops/ack`,
      { acks: [{ seq: ops.data.ops[0]!.seq, status: 'DONE', result: { ok: true } }] },
      json
    )
    expect(ackD1.body.data.acked).toBe(1)
    const done = await call('GET', `${base}/d1-ops?status=DONE`)
    expect(done.body.data.ops).toHaveLength(1)

    const cellOp = await call('POST', `${base}/cell-ops`, {
      kind: 'WF_GET',
      workerId: `${team}:${worker}`,
      payload: { workflow: 'wf', instanceId: 'i-1' },
    })
    expect(cellOp.status).toBe(201)
    const cellPulled = await app.request(`/api/internal/clusters/${cell}/of/cell-ops`, {
      headers: auth,
    })
    const cellOps = (await cellPulled.json()) as {
      data: { ops: { seq: number; kind: string; workerId: string }[] }
    }
    expect(cellOps.data.ops[0]!.kind).toBe('WF_GET')
    expect(
      (
        await call(
          'POST',
          `/api/internal/clusters/${cell}/of/cell-ops/ack`,
          { acks: [{ seq: cellOps.data.ops[0]!.seq, status: 'DONE' }] },
          json
        )
      ).body.data.acked
    ).toBe(1)

    // log ingest + query
    const logs = await call(
      'POST',
      `/api/internal/clusters/${cell}/of/logs`,
      {
        podId: 'pod-1',
        bootId: 'boot-1',
        records: [
          {
            seq: 1,
            workerId: `${team}:${worker}`,
            tsMs: Date.now(),
            level: 'info',
            kind: 'request',
            message: 'hello',
          },
        ],
      },
      json
    )
    expect(logs.body.data.accepted).toBe(1)
    const listed = await call(
      'GET',
      `${base}/logs?workerId=${encodeURIComponent(`${team}:${worker}`)}`
    )
    expect(listed.body.data.logs[0].message).toBe('hello')

    // update/delete resources
    expect(
      (
        await call('PUT', `${base}/teams/${team}/workers/${worker}/vars/GREETING`, {
          value: 'bye',
        })
      ).status
    ).toBe(200)
    expect(
      (await call('DELETE', `${base}/teams/${team}/workers/${worker}/vars/GREETING`)).status
    ).toBe(200)
    expect(
      (await call('DELETE', `${base}/teams/${team}/workers/${worker}/hostnames/${hostname}`)).status
    ).toBe(200)
    expect((await call('DELETE', `${base}/teams/${team}/workers/${worker}`)).status).toBe(200)
    expect((await call('DELETE', `/api/v1/cells/${cell}`)).status).toBe(200)
  })

  it('rejects unauthenticated management calls', async () => {
    expect((await app.request('/api/v1/cells')).status).toBe(401)
  })
})
