/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Mediated read-only container exec: validation, capability/authorization,
 * cell-op payload handoff, strict ack verification, bounded-output metadata
 * and audit. No Docker is required here — execution itself is runtime-side.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'container-exec-e2e-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('container exec e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `cex-${suffix}`
  const team = `cex-team-${suffix}`
  const base = `/api/v1/cells/${cell}/teams/${team}/containers`
  const internal = `/api/internal/clusters/${cell}/of/cell-ops`

  async function call(method: string, path: string, body?: unknown, auth = `Bearer ${TOKEN}`) {
    const res = await app.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }
  const execBody = (command: unknown = { type: 'readFile', path: '/etc/hostname' }) => ({
    command,
    timeoutMs: 5_000,
  })

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
      signing: resolvePlaneSigningKey('container-exec-signing-secret-0123456789'),
      defaultWorkerDomain: 'apps.example.test',
      resolveImageDigest: async (image) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@sha256:${'a'.repeat(64)}`,
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true,"containerExec":true}'::jsonb
        where cell_id=$1`,
      [cell]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
    const created = await call('POST', base, {
      name: 'db',
      image: 'postgres:18-alpine',
      ports: [{ name: 'pg', containerPort: 5432 }],
      instance: 'basic',
    })
    expect(created.status).toBe(201)
  })
  afterAll(async () => {
    await pool.end()
  })

  it('rejects shells, write-shaped input, traversal and secret/kernel mounts', async () => {
    for (const command of [
      { type: 'shell', command: 'cat /etc/passwd' },
      { type: 'readFile', path: 'etc/passwd' },
      { type: 'readFile', path: '/../etc/passwd' },
      { type: 'readFile', path: '/x$(id)' },
      { type: 'readFile', path: '/run/secrets/token' },
      { type: 'listDirectory', path: '/proc' },
      { type: 'postgresDump', database: 'bad;drop' },
    ]) {
      const res = await call('POST', `${base}/db/exec`, execBody(command))
      expect(res.status, JSON.stringify(command)).toBe(400)
    }
    expect((await call('POST', `${base}/db/exec`, { command: 'cat /etc/passwd' })).status).toBe(400)
  })

  it('gates on the cell containerExec capability', async () => {
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    const res = await call('POST', `${base}/db/exec`, execBody())
    expect(res.status).toBe(409)
    expect(res.body.error?.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(res.body.error?.missing).toEqual(['containerExec'])
    expect(res.body.error?.cellId).toBe(cell)
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true,"containerExec":true}'::jsonb where cell_id=$1`,
      [cell]
    )
  })

  it('enqueues a generic cell op with the exact mediated payload and audits it', async () => {
    const res = await call('POST', `${base}/db/exec`, {
      command: { type: 'postgresDump', database: 'appdb', user: 'appuser' },
      replica: 1,
      timeoutMs: 5_000,
    })
    expect(res.status).toBe(202)
    const exec = res.body.data.exec
    expect(exec).toMatchObject({
      status: 'PENDING',
      replica: 1,
      timeoutMs: 5000,
      containerName: 'db',
    })
    const op = await pool.query('select * from plane_cell_ops where id=$1', [exec.opId])
    expect(op.rows[0]).toMatchObject({ cell_id: cell, kind: 'CONTAINER_EXEC', status: 'PENDING' })
    expect(op.rows[0].payload).toMatchObject({
      execId: exec.execId,
      tenant: team,
      containerId: exec.containerId,
      replica: 1,
      timeoutMs: 5000,
      command: { type: 'postgresDump', database: 'appdb', user: 'appuser' },
    })
    const audit = await pool.query(
      `select 1 from plane_audit_events where action='container.exec' and details->>'execId'=$1`,
      [exec.execId]
    )
    expect(audit.rowCount).toBe(1)
  })

  it('bounds active execs per team per cell and keeps the cell cap serialized (#891)', async () => {
    // Earlier tests in this shared suite leave straggler execs in live
    // states; expire everything so the counts below mean exactly what they
    // say, and do the same on the way out.
    await pool.query(
      `update plane_container_execs set status='EXPIRED' where status in ('PENDING','RUNNING')`
    )
    // Seed active exec rows directly: the admission count must see them
    // exactly as it would see live ones.
    const seedActive = async (seedTeam: string, count: number, label: string) => {
      for (let i = 0; i < count; i++) {
        const opId = `seed-op-${label}-${i}-${suffix}`
        await pool.query(
          `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
           values ($1,$2,null,'ctr_db','CONTAINER_EXEC','{}'::jsonb, now() + interval '1 hour')`,
          [opId, cell]
        )
        await pool.query(
          `insert into plane_container_execs
             (id, op_id, team_id, cluster_id, container_id, container_name, command, timeout_ms, status)
           values ($1,$2,$3,$4,'ctr_db','db','{"type":"listDirectory","path":"/"}'::jsonb,5000,'RUNNING')`,
          [`seed-exec-${label}-${i}-${suffix}`, opId, seedTeam, cell]
        )
      }
    }
    const execBody = { command: { type: 'listDirectory', path: '/' } }

    // Seven active for this team: the eighth is admitted, the ninth refused.
    await seedActive(team, 7, 'teamcap')
    const eighth = await call('POST', `${base}/db/exec`, execBody)
    expect(eighth.status).toBe(202)
    const ninth = await call('POST', `${base}/db/exec`, execBody)
    expect(ninth.status).toBe(409)
    expect(ninth.body.error.message).toContain('for this team')

    // Another team still admits — the bound is per team, not a disguised
    // global one.
    const otherTeam = `cex-other-${suffix}`
    expect(
      (await call('POST', '/api/v1/teams', { teamId: otherTeam, name: otherTeam })).status
    ).toBe(201)
    // Teams may not share containers, so the other team drives its own.
    const otherBase = `/api/v1/cells/${cell}/teams/${otherTeam}/containers`
    const other = await call('POST', otherBase, {
      name: 'otherdb',
      image: 'postgres:18-alpine',
      ports: [{ name: 'pg', containerPort: 5432 }],
      instance: 'basic',
    })
    expect(other.status).toBe(201)
    const otherExec = await call('POST', `${otherBase}/otherdb/exec`, execBody)
    expect(otherExec.status).toBe(202)
    await pool.query(
      `update plane_container_execs set status='EXPIRED' where status in ('PENDING','RUNNING')`
    )
  })

  it('requires containers write authorization for create but read suffices for status', async () => {
    const key = async (scopes: string[]) => {
      const res = await call('POST', '/api/v1/api-keys', {
        label: `cex-${scopes.join('-')}-${suffix}`,
        scopes,
      })
      expect(res.status).toBe(201)
      return `Bearer ${res.body.data.key.token}`
    }
    const reader = await key(['containers:read'])
    expect((await call('POST', `${base}/db/exec`, execBody(), reader)).status).toBe(403)
    expect((await call('GET', `${base}/db/exec`, undefined, reader)).status).toBe(200)
    const writer = await key(['containers:write'])
    expect((await call('POST', `${base}/db/exec`, execBody(), writer)).status).toBe(202)

    const member = async (login: string, role: string) => {
      const res = await call('POST', '/api/v1/members', { login, teamId: team, role })
      expect(res.status).toBe(201)
      return `Bearer ${res.body.data.credential}`
    }
    const tag = suffix.replace(/-/g, '').slice(-12)
    const viewer = await member(`xv${tag}`, 'viewer')
    const deployer = await member(`xd${tag}`, 'deployer')
    expect((await call('POST', `${base}/db/exec`, execBody(), viewer)).status).toBe(403)
    expect((await call('POST', `${base}/db/exec`, execBody(), deployer)).status).toBe(403)
    await call('PATCH', `/api/v1/teams/${team}`, { allowMemberContainerDeploy: true })
    // Exec is a step-up action: a member credential cannot confirm a second
    // factor, so it is refused unless the policy lets member credentials skip it.
    const refused = await call('POST', `${base}/db/exec`, execBody(), deployer)
    expect(refused.status).toBe(403)
    expect(refused.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'containers.exec',
    })
    try {
      const policy = await call('PUT', '/api/v1/auth/step-up/policy', {
        memberBearerAllowed: true,
      })
      expect(policy.status).toBe(200)
      expect((await call('POST', `${base}/db/exec`, execBody(), deployer)).status).toBe(202)
    } finally {
      await pool.query('delete from plane_step_up_policy where id = 1')
    }
  })

  it('marks pulled ops running, rejects malformed DONE output and accepts truthful truncated output', async () => {
    const created = await call('POST', `${base}/db/exec`, execBody())
    expect(created.status).toBe(202)
    const execId = created.body.data.exec.execId
    const pulled = await app.request(internal, { headers: { authorization: `Bearer ${TOKEN}` } })
    expect(pulled.status).toBe(200)
    const ops = ((await pulled.json()) as any).data.ops.filter(
      (op: any) => op.payload?.execId === execId
    )
    expect(ops).toHaveLength(1)
    const seq = ops[0].seq
    expect(ops[0].expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000))
    expect((await call('GET', `${base}/db/exec/${execId}`)).body.data.exec.status).toBe('RUNNING')

    const ack = async (acks: unknown[]) =>
      call('POST', `${internal}/ack`, { acks }, `Bearer ${TOKEN}`)
    const malformed = await ack([{ seq, status: 'DONE', result: { instance: 'db-1' } }])
    expect(malformed.body.data).toMatchObject({ acked: 0, malformed: 1 })
    expect((await call('GET', `${base}/db/exec/${execId}`)).body.data.exec.status).toBe('RUNNING')

    const stdout = Buffer.alloc(512 * 1024, 65).toString('base64')
    const result = {
      instance: 'db-1',
      exitCode: 0,
      stdoutBase64: stdout,
      stderrBase64: '',
      stdoutBytes: 512 * 1024 + 1,
      stderrBytes: 0,
      stdoutTruncated: true,
      stderrTruncated: false,
      durationMs: 42,
    }
    const done = await ack([{ seq, status: 'DONE', result }])
    expect(done.body.data).toMatchObject({ acked: 1, malformed: 0 })
    const readback = await call('GET', `${base}/db/exec/${execId}`)
    expect(readback.body.data.exec).toMatchObject({ status: 'DONE', error: null })
    expect(readback.body.data.exec.result.stdoutTruncated).toBe(true)
    expect(Buffer.from(readback.body.data.exec.result.stdoutBase64, 'base64').byteLength).toBe(
      512 * 1024
    )
    const listed = await call('GET', `${base}/db/exec`)
    const entry = listed.body.data.execs.find((e: any) => e.execId === execId)
    expect(entry).toMatchObject({ status: 'DONE', error: null })
    expect(entry).not.toHaveProperty('result')
    const op = await pool.query('select status,result from plane_cell_ops where id=$1', [
      created.body.data.exec.opId,
    ])
    expect(op.rows[0].status).toBe('DONE')
  })

  it('expires undelivered operations at the op deadline', async () => {
    const created = await call('POST', `${base}/db/exec`, execBody())
    expect(created.status).toBe(202)
    const exec = created.body.data.exec
    await pool.query(`update plane_cell_ops set expires_at=now()-interval '1 second' where id=$1`, [
      exec.opId,
    ])
    const readback = await call('GET', `${base}/db/exec/${exec.execId}`)
    expect(readback.body.data.exec.status).toBe('EXPIRED')
    const op = await pool.query('select status from plane_cell_ops where id=$1', [exec.opId])
    expect(op.rows[0].status).toBe('EXPIRED')
  })

  it('records cell-reported failures and nonzero exit codes truthfully', async () => {
    const created = await call(
      'POST',
      `${base}/db/exec`,
      execBody({ type: 'readFile', path: '/missing' })
    )
    const execId = created.body.data.exec.execId
    const pulled = await app.request(internal, { headers: { authorization: `Bearer ${TOKEN}` } })
    const op = ((await pulled.json()) as any).data.ops.find(
      (x: any) => x.payload?.execId === execId
    )
    const ack = await call(
      'POST',
      `${internal}/ack`,
      {
        acks: [
          {
            seq: op.seq,
            status: 'DONE',
            result: {
              instance: 'db-0',
              exitCode: 1,
              stdoutBase64: '',
              stderrBase64: Buffer.from('cat: /missing: No such file or directory\n').toString(
                'base64'
              ),
              stdoutBytes: 0,
              stderrBytes: Buffer.byteLength('cat: /missing: No such file or directory\n'),
              stdoutTruncated: false,
              stderrTruncated: false,
              durationMs: 4,
            },
          },
        ],
      },
      `Bearer ${TOKEN}`
    )
    expect(ack.body.data.acked).toBe(1)
    const readback = await call('GET', `${base}/db/exec/${execId}`)
    expect(readback.body.data.exec.status).toBe('DONE')
    expect(readback.body.data.exec.result.exitCode).toBe(1)
  })
})
