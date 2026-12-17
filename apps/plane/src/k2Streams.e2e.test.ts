/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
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
const TOKEN = 'k2-streams-e2e-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('k2 stream management e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `k2-${suffix}`
  const team = `team-${suffix}`
  const otherTeam = `other-${suffix}`
  const worker = 'w'
  const json = {
    authorization: `Bearer ${TOKEN}`,
    'content-type': 'application/json',
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const store = createPlaneStore(pool)
    app = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
      signing: resolvePlaneSigningKey('k2-signing-secret-0123456789abcdef'),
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

  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  it('owns streams by team/cell and validates version bindings at the write boundary', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    // The cell has acked with its inventory: null capabilities fail closed
    // (#911), so a K2-bound version needs the reported `d1`/`k2` bits.
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      cell,
      JSON.stringify({ cron: true, assets: true, d1: true, k2: true }),
    ])
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'K2' })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: otherTeam, name: 'Other' })).status).toBe(
      201
    )
    expect(
      (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: worker })).status
    ).toBe(201)

    const created = await call('POST', `/api/v1/cells/${cell}/k2/streams`, {
      teamId: team,
      name: 'events_01',
    })
    expect(created.status).toBe(201)
    const streamId = created.body.data.stream.stream_id as string
    expect(streamId).toMatch(/^[0-9a-f]{32}$/)

    const duplicate = await call('POST', `/api/v1/cells/${cell}/k2/streams`, {
      teamId: team,
      name: 'events_01',
    })
    expect(duplicate.status).toBe(200)
    expect(duplicate.body.data.stream.stream_id).toBe(streamId)

    const list = await call('GET', `/api/v1/cells/${cell}/k2/streams?teamId=${team}`)
    expect(list.body.data.streams).toHaveLength(1)
    const got = await call('GET', `/api/v1/cells/${cell}/k2/streams/${streamId}`)
    expect(got.body.data.stream.name).toBe('events_01')
    const binding = await call('GET', `/api/v1/cells/${cell}/k2/streams/${streamId}/binding`)
    expect(binding.body.data.binding).toEqual({
      type: 'K2',
      resourceId: streamId,
      permissionRead: true,
      permissionWrite: true,
    })

    const catalog = await call('GET', `/api/v1/cells/${cell}/services`)
    expect(catalog.body.data.k2).toContainEqual(
      expect.objectContaining({
        streamId,
        teamId: team,
        name: 'events_01',
        binding: expect.objectContaining({ type: 'K2', resourceId: streamId }),
      })
    )

    const source = {
      modules: [{ name: 'index.js', text: 'export default { fetch: () => new Response("ok") }' }],
      bindings: [
        {
          type: 'K2',
          name: 'K2',
          resourceId: streamId,
          permissionRead: true,
          permissionWrite: true,
        },
      ],
      publish: false,
    }
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/deploy-source`,
          source
        )
      ).status
    ).toBe(201)

    const missing = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/deploy-source`,
      {
        ...source,
        bindings: [{ ...source.bindings[0], resourceId: 'f'.repeat(32) }],
      }
    )
    expect(missing.status).toBe(400)
    expect(JSON.stringify(missing.body)).toContain('K2 stream is not declared')

    const otherCreated = await call('POST', `/api/v1/cells/${cell}/k2/streams`, {
      teamId: otherTeam,
      name: 'events_01',
    })
    expect(otherCreated.status).toBe(201)
    const crossTeam = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/deploy-source`,
      {
        ...source,
        bindings: [{ ...source.bindings[0], resourceId: otherCreated.body.data.stream.stream_id }],
      }
    )
    expect(crossTeam.status).toBe(400)

    // Rename: same id, new name, binding unchanged; names are unique per
    // team/cell, so another team's name does not collide.
    const renameMe = await call('POST', `/api/v1/cells/${cell}/k2/streams`, {
      teamId: team,
      name: 'rename_me',
    })
    expect(renameMe.status).toBe(201)
    const renameId = renameMe.body.data.stream.stream_id as string
    const renamed = await call('PATCH', `/api/v1/cells/${cell}/k2/streams/${renameId}`, {
      name: 'events_01',
    })
    expect(renamed.status).toBe(409)
    const renamedOk = await call('PATCH', `/api/v1/cells/${cell}/k2/streams/${renameId}`, {
      name: 'renamed_stream',
    })
    expect(renamedOk.status).toBe(200)
    expect(renamedOk.body.data.stream).toMatchObject({
      stream_id: renameId,
      team_id: team,
      name: 'renamed_stream',
    })
    const gotRenamed = await call('GET', `/api/v1/cells/${cell}/k2/streams/${renameId}`)
    expect(gotRenamed.body.data.stream.name).toBe('renamed_stream')
    const renamedBinding = await call('GET', `/api/v1/cells/${cell}/k2/streams/${renameId}/binding`)
    expect(renamedBinding.body.data.binding.resourceId).toBe(renameId)
    // Uniqueness is per (team, cell): a name only the other team uses does
    // not collide for this team.
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/k2/streams`, {
          teamId: otherTeam,
          name: 'other_only',
        })
      ).status
    ).toBe(201)
    const shared = await call('PATCH', `/api/v1/cells/${cell}/k2/streams/${renameId}`, {
      name: 'other_only',
    })
    expect(shared.status).toBe(200)
    expect(
      (
        await call('PATCH', `/api/v1/cells/${cell}/k2/streams/${renameId}`, {
          name: 'renamed_stream',
        })
      ).status
    ).toBe(200)
    // Validation first, then the resource lookup; unknown fields are rejected.
    expect(
      (
        await call('PATCH', `/api/v1/cells/${cell}/k2/streams/${'f'.repeat(32)}`, {
          name: 'bad/name',
        })
      ).status
    ).toBe(400)
    expect(
      (
        await call('PATCH', `/api/v1/cells/${cell}/k2/streams/${renameId}`, {
          name: 'ok_name',
          x: 1,
        })
      ).status
    ).toBe(400)
    expect(
      (
        await call('PATCH', `/api/v1/cells/${cell}/k2/streams/${'f'.repeat(32)}`, {
          name: 'ok_name',
        })
      ).status
    ).toBe(404)
    expect(
      (
        await call('PATCH', `/api/v1/cells/${cell}-elsewhere/k2/streams/${renameId}`, {
          name: 'ok_name',
        })
      ).status
    ).toBe(404)

    // Two streams racing for one name: exactly one rename wins and the
    // loser is a clean 409 (unique index), never a 500 or a duplicate.
    const raceA = await call('POST', `/api/v1/cells/${cell}/k2/streams`, {
      teamId: team,
      name: 'race_a',
    })
    const raceB = await call('POST', `/api/v1/cells/${cell}/k2/streams`, {
      teamId: team,
      name: 'race_b',
    })
    const [winA, winB] = await Promise.all([
      call('PATCH', `/api/v1/cells/${cell}/k2/streams/${raceA.body.data.stream.stream_id}`, {
        name: 'race_winner',
      }),
      call('PATCH', `/api/v1/cells/${cell}/k2/streams/${raceB.body.data.stream.stream_id}`, {
        name: 'race_winner',
      }),
    ])
    expect([winA.status, winB.status].sort()).toEqual([200, 409])

    expect((await call('DELETE', `/api/v1/cells/${cell}/k2/streams/${streamId}`)).status).toBe(409)

    // Version creation and delete-purge enqueueing serialize on the same
    // per-stream advisory lock. One side must win cleanly; they may never
    // both succeed and leave a version pointing at purged storage.
    const raceCreated = await call('POST', `/api/v1/cells/${cell}/k2/streams`, {
      teamId: team,
      name: 'race',
    })
    expect(raceCreated.status).toBe(201)
    const raceId = raceCreated.body.data.stream.stream_id as string
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      cell,
      // Keep `k2` claimed: the delete-purge path only needs d1/d1CellOps,
      // but stripping `k2` would turn a deploy that wins the lock race
      // into a capability 409 instead of either clean race outcome.
      JSON.stringify({ d1: true, d1CellOps: true, k2: true }),
    ])
    const [raceDeploy, raceDelete] = await Promise.all([
      call('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/deploy-source`, {
        ...source,
        // The race only needs a version row to exist. Activating it would
        // replace the worker's active K2 binding when deploy wins and make
        // the later desired-state assertion depend on the lock winner.
        activate: false,
        bindings: [{ ...source.bindings[0], resourceId: raceId }],
      }),
      call('DELETE', `/api/v1/cells/${cell}/k2/streams/${raceId}`),
    ])
    const deployWon = raceDeploy.status === 201 && raceDelete.status === 409
    const deleteWon = raceDeploy.status === 400 && raceDelete.status === 202
    expect(deployWon || deleteWon, JSON.stringify({ raceDeploy, raceDelete })).toBe(true)
    if (deleteWon) {
      const raceOp = await pool.query(
        `select seq from plane_cell_ops
          where cell_id=$1 and kind='DROP' and resource_key=$2 and payload->>'kind'='k2'`,
        [cell, raceId]
      )
      expect(raceOp.rows).toHaveLength(1)
      const raceAck = await call('POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
        acks: [
          {
            seq: Number(raceOp.rows[0].seq),
            status: 'DONE',
            result: { success: true, dropped: true },
          },
        ],
      })
      expect(raceAck.status).toBe(200)
    }

    expect((await call('POST', `/api/v1/cells/${cell}/publish`, { cause: 'K2' })).status).toBe(201)
    const desired = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(desired.status).toBe(200)
    const envelope = (await desired.json()) as any
    const served = envelope.payload.tenants
      .flatMap((tenant: any) => tenant.workers)
      .find((candidate: any) => candidate.workerId === `${team}:${worker}`)
    expect(served.bindings).toContainEqual(
      expect.objectContaining({ type: 'k2', name: 'K2', streamId })
    )

    const scratch = await call('POST', `/api/v1/cells/${cell}/k2/streams`, {
      teamId: team,
      name: 'scratch',
    })
    expect(scratch.status).toBe(201)
    const scratchId = scratch.body.data.stream.stream_id as string
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      cell,
      JSON.stringify({ d1: true, d1CellOps: true }),
    ])
    const purge = await call('DELETE', `/api/v1/cells/${cell}/k2/streams/${scratchId}`)
    expect(purge.status).toBe(202)
    expect(purge.body.data.status).toBe('PURGE_PENDING')
    const dupePurge = await call('DELETE', `/api/v1/cells/${cell}/k2/streams/${scratchId}`)
    expect(dupePurge.status).toBe(202)
    expect(dupePurge.body.data.opId).toBe(purge.body.data.opId)

    // A rename must not slip in while the purge is pending.
    const renameWhilePurging = await call(
      'PATCH',
      `/api/v1/cells/${cell}/k2/streams/${scratchId}`,
      { name: 'too_late' }
    )
    expect(renameWhilePurging.status).toBe(409)
    expect(JSON.stringify(renameWhilePurging.body)).toContain('deletion is pending')

    const pendingBinding = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/deploy-source`,
      {
        ...source,
        bindings: [{ ...source.bindings[0], resourceId: scratchId }],
      }
    )
    expect(pendingBinding.status).toBe(400)
    expect(JSON.stringify(pendingBinding.body)).toContain('deletion is pending')

    const op = await pool.query(
      `select seq from plane_cell_ops
        where cell_id=$1 and kind='DROP' and resource_key=$2 and payload->>'kind'='k2'`,
      [cell, scratchId]
    )
    expect(op.rows).toHaveLength(1)
    const ack = await call('POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      acks: [
        { seq: Number(op.rows[0].seq), status: 'DONE', result: { success: true, dropped: true } },
      ],
    })
    expect(ack.status).toBe(200)
    expect((await call('GET', `/api/v1/cells/${cell}/k2/streams/${scratchId}`)).status).toBe(404)

    // A contradictory DONE+failure ack must not retire the catalog row. The
    // terminal op is not reused, so a later DELETE can submit a fresh purge
    // and complete the recovery path.
    const guarded = await call('POST', `/api/v1/cells/${cell}/k2/streams`, {
      teamId: team,
      name: 'guarded-delete',
    })
    expect(guarded.status).toBe(201)
    const guardedId = guarded.body.data.stream.stream_id as string
    const badPurge = await call('DELETE', `/api/v1/cells/${cell}/k2/streams/${guardedId}`)
    expect(badPurge.status).toBe(202)
    const badOp = await pool.query(
      `select seq from plane_cell_ops
        where cell_id=$1 and kind='DROP' and resource_key=$2 and payload->>'kind'='k2'`,
      [cell, guardedId]
    )
    expect(badOp.rows).toHaveLength(1)
    const badAck = await call('POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      acks: [
        {
          seq: Number(badOp.rows[0].seq),
          status: 'DONE',
          result: { success: false, error: 'contradictory cell ack' },
        },
      ],
    })
    expect(badAck.status).toBe(200)
    expect((await call('GET', `/api/v1/cells/${cell}/k2/streams/${guardedId}`)).status).toBe(200)
    const retryPurge = await call('DELETE', `/api/v1/cells/${cell}/k2/streams/${guardedId}`)
    expect(retryPurge.status).toBe(202)
    expect(retryPurge.body.data.opId).not.toBe(badPurge.body.data.opId)
    const retryOp = await pool.query(
      `select seq from plane_cell_ops
        where cell_id=$1 and kind='DROP' and resource_key=$2 and status='PENDING'
          and payload->>'kind'='k2'`,
      [cell, guardedId]
    )
    expect(retryOp.rows).toHaveLength(1)
    const retryAck = await call('POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      acks: [
        {
          seq: Number(retryOp.rows[0].seq),
          status: 'DONE',
          result: { success: true, dropped: true },
        },
      ],
    })
    expect(retryAck.status).toBe(200)
    expect((await call('GET', `/api/v1/cells/${cell}/k2/streams/${guardedId}`)).status).toBe(404)

    const recreated = await call('POST', `/api/v1/cells/${cell}/k2/streams`, {
      teamId: team,
      name: 'scratch',
    })
    expect(recreated.status).toBe(201)
    expect(recreated.body.data.stream.stream_id).not.toBe(scratchId)

    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/k2/streams`, {
          teamId: team,
          name: 'bad/name',
        })
      ).status
    ).toBe(400)
  })

  it('enqueues subscription/consume ops, translates cell results, and maps typed errors', async () => {
    const created = await call('POST', `/api/v1/cells/${cell}/k2/streams`, {
      teamId: team,
      name: 'orders',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const streamId = created.body.data.stream.stream_id as string
    const base = `/api/v1/cells/${cell}/k2/streams/${streamId}`

    // Invalid declarative inputs are rejected before any op exists.
    expect(
      (await call('POST', `${base}/subscriptions`, { name: 'bad name!', startAt: 'earliest' }))
        .status
    ).toBe(400)
    expect(
      (await call('POST', `${base}/subscriptions`, { name: 'ok', startAt: 'middle' })).status
    ).toBe(400)

    // waitMs=0 returns the async acceptance immediately; the op row carries
    // the exact cell payload.
    const sub = await call('POST', `${base}/subscriptions?waitMs=0`, {
      name: 'ingest',
      startAt: 'earliest',
    })
    expect(sub.status, JSON.stringify(sub.body)).toBe(202)
    const [subOp] = (
      await pool.query('select kind, payload from plane_cell_ops where id=$1', [sub.body.data.opId])
    ).rows
    expect(subOp.kind).toBe('K2_OP')
    expect(subOp.payload).toMatchObject({
      op: 'subscribe',
      args: { name: 'ingest', startAt: 'earliest' },
    })
    // Complete the waitMs=0 op so later subscribe lookups cannot match it.
    await pool.query(`update plane_cell_ops set status='DONE', result=$2::jsonb where id=$1`, [
      sub.body.data.opId,
      JSON.stringify({
        success: true,
        subscription: { id: 'd'.repeat(32), name: 'ingest', startAt: 'earliest', createdMs: 1 },
      }),
    ])

    // Simulate the cell claiming and completing ops while the handler waits.
    async function completeNextOp(op: string, setup: (opId: string) => Promise<void>) {
      const deadline = Date.now() + 5_000
      for (;;) {
        const [row] = (
          await pool.query(
            `select id from plane_cell_ops
              where cell_id=$1 and kind='K2_OP' and payload->>'op'=$2 and status='PENDING'
              order by created_at desc limit 1`,
            [cell, op]
          )
        ).rows
        if (row) return setup(String(row.id))
        if (Date.now() > deadline) throw new Error(`no pending K2_OP for ${op}`)
        await new Promise((r) => setTimeout(r, 25))
      }
    }
    async function finishOp(opId: string, result: unknown) {
      await pool.query(`update plane_cell_ops set status='DONE', result=$2::jsonb where id=$1`, [
        opId,
        JSON.stringify(result),
      ])
    }

    const subId = 'a'.repeat(32)
    const consumePromise = call('POST', `${base}/subscriptions/${subId}/consume`, {
      workerId: 'worker-1',
      maxRecords: 10,
    })
    await completeNextOp('consume', async (opId) => {
      const [row] = (await pool.query('select payload from plane_cell_ops where id=$1', [opId]))
        .rows
      expect(row.payload).toMatchObject({
        op: 'consume',
        args: { subscriptionId: subId, workerId: 'worker-1', maxRecords: 10 },
      })
      await finishOp(opId, {
        success: true,
        batch: {
          batchId: 'b'.repeat(32),
          leasedUntilMs: 12345,
          records: [
            {
              seq: 3,
              timestampMs: 999,
              content: Buffer.from('hello k2').toString('hex'),
              headers: { 'event-type': 'order.created' },
            },
          ],
        },
      })
    })
    const consumed = await consumePromise
    expect(consumed.status, JSON.stringify(consumed.body)).toBe(200)
    expect(consumed.body.data.batchId).toBe('b'.repeat(32))
    expect(consumed.body.data.records[0].content).toBe(Buffer.from('hello k2').toString('base64'))
    expect(consumed.body.data.records[0].headers).toEqual({ 'event-type': 'order.created' })

    // Typed backend failures keep their code/status.
    const extendPromise = call(
      'POST',
      `${base}/subscriptions/${subId}/batches/${'b'.repeat(32)}/extend`,
      { workerId: 'worker-2' }
    )
    await completeNextOp('extend', async (opId) => {
      await finishOp(opId, {
        success: false,
        error: 'k2 lease lost',
        code: 'OF_K2_LEASE_LOST',
        retryable: false,
      })
    })
    const extended = await extendPromise
    expect(extended.status).toBe(409)
    expect(extended.body.error.code).toBe('OF_K2_LEASE_LOST')

    // Synchronous completions: subscribe returns the created subscription,
    // ack/nack settle, extend returns the new lease bound, config round-trips.
    const batchId = 'b'.repeat(32)
    const subscribePromise = call('POST', `${base}/subscriptions`, {
      name: 'sync-sub',
      startAt: 'latest',
    })
    await completeNextOp('subscribe', async (opId) =>
      finishOp(opId, {
        success: true,
        subscription: { id: subId, name: 'sync-sub', startAt: 'latest', createdMs: 42 },
      })
    )
    const subscribed = await subscribePromise
    expect(subscribed.status, JSON.stringify(subscribed.body)).toBe(201)
    expect(subscribed.body.data.subscription).toMatchObject({ id: subId, name: 'sync-sub' })

    for (const [action, op, expectKey] of [
      ['ack', 'ack', 'acked'],
      ['nack', 'nack', 'released'],
    ] as const) {
      const p = call('POST', `${base}/subscriptions/${subId}/batches/${batchId}/${action}`, {})
      await completeNextOp(op, async (opId) => finishOp(opId, { success: true }))
      const res = await p
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(res.body.data).toMatchObject({ batchId, [expectKey]: true })
    }

    const extendOk = call('POST', `${base}/subscriptions/${subId}/batches/${batchId}/extend`, {
      workerId: 'worker-1',
    })
    await completeNextOp('extend', async (opId) =>
      finishOp(opId, { success: true, leasedUntilMs: 777 })
    )
    expect((await extendOk).body.data).toEqual({ leasedUntilMs: 777 })

    const getSub = call('GET', `${base}/subscriptions/${subId}`)
    await completeNextOp('subscriptions', async (opId) =>
      finishOp(opId, {
        success: true,
        subscriptions: [{ id: subId, name: 'sync-sub', startAt: 'latest', createdMs: 42 }],
      })
    )
    const gotSub = await getSub
    expect(gotSub.status, JSON.stringify(gotSub.body)).toBe(200)
    expect(gotSub.body.data.subscription.name).toBe('sync-sub')

    const getMissing = call('GET', `${base}/subscriptions/${'c'.repeat(32)}`)
    await completeNextOp('subscriptions', async (opId) =>
      finishOp(opId, { success: true, subscriptions: [] })
    )
    const missingSub = await getMissing
    expect(missingSub.status).toBe(404)
    expect(missingSub.body.error.code).toBe('OF_K2_SUBSCRIPTION_NOT_FOUND')

    const unsub = call('DELETE', `${base}/subscriptions/${subId}`)
    await completeNextOp('unsubscribe', async (opId) =>
      finishOp(opId, { success: true, deleted: true })
    )
    expect((await unsub).status).toBe(200)

    const configure = call('PUT', `${base}/config`, { retentionSeconds: 86_400 })
    await completeNextOp('configure', async (opId) => finishOp(opId, { success: true }))
    const configured = await configure
    expect(configured.status, JSON.stringify(configured.body)).toBe(200)
    expect(configured.body.data.config).toEqual({ name: 'orders', retentionSeconds: 86_400 })

    const getConfig = call('GET', `${base}/config`)
    await completeNextOp('config', async (opId) =>
      finishOp(opId, {
        success: true,
        config: { name: 'orders', retentionSeconds: 86_400 },
      })
    )
    expect((await getConfig).body.data.config.retentionSeconds).toBe(86_400)

    // A FAILED cell op surfaces its typed code prefix as the HTTP error.
    const failing = call('GET', `${base}/subscriptions`)
    await completeNextOp('subscriptions', async (opId) => {
      await pool.query(`update plane_cell_ops set status='FAILED', error=$2 where id=$1`, [
        opId,
        'OF_K2_NOT_FOUND: k2 not found',
      ])
    })
    const failed = await failing
    expect(failed.status).toBe(404)
    expect(failed.body.error.code).toBe('OF_K2_NOT_FOUND')

    // A scoped read-only key may list subscriptions but not consume.
    const keyCreated = await call('POST', '/api/v1/api-keys', {
      label: 'k2-read',
      scopes: ['k2:read'],
    })
    expect(keyCreated.status).toBe(201)
    const keyAuth = { authorization: `Bearer ${keyCreated.body.data.key.token}` }
    const listAsKey = await app.request(`${base}/subscriptions?waitMs=0`, { headers: keyAuth })
    expect(listAsKey.status).toBe(202)
    await listAsKey.json()
    const consumeAsKey = await app.request(`${base}/subscriptions/${subId}/consume`, {
      method: 'POST',
      headers: { ...keyAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ workerId: 'worker-1' }),
    })
    expect(consumeAsKey.status).toBe(403)
    await consumeAsKey.json()
  })
})
