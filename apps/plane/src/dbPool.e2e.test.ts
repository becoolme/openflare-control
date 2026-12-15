import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { Pool, type PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type AdminDeps, withAdvisoryLocks } from './admin/context.js'
import {
  acquireAdvisoryXactLocks,
  lockWorkerEnvAndKeysBeforeCell,
} from './admin/workerVersionLocks.js'
import { dbPoolConfigFromEnv, dbPoolOptions, isDatabaseBusyError } from './dbPool.js'
import { errorResponse } from './routes.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip

maybe('plane pool and advisory-lock wait bounds', () => {
  let holderPool: Pool
  let holder: PoolClient
  const prefix = `db-pool-e2e:${randomUUID()}`

  const deps = (pool: Pool, advisoryLockTimeoutMs?: number): AdminDeps =>
    ({ pool, advisoryLockTimeoutMs }) as unknown as AdminDeps
  const lockPool = (max = 1) =>
    new Pool(
      dbPoolOptions(url!, {
        ...dbPoolConfigFromEnv({}),
        max,
        connectionTimeoutMs: 2_000,
      })
    )
  const hold = (key: string) =>
    holder.query('select pg_advisory_lock(hashtextextended($1, 0))', [key])
  const unhold = (key: string) =>
    holder.query('select pg_advisory_unlock(hashtextextended($1, 0))', [key])
  const isFree = async (key: string): Promise<boolean> => {
    const { rows } = await holder.query<{ locked: boolean }>(
      'select pg_try_advisory_lock(hashtextextended($1, 0)) as locked',
      [key]
    )
    if (rows[0]?.locked) await unhold(key)
    return rows[0]?.locked === true
  }

  beforeAll(async () => {
    holderPool = new Pool({ connectionString: url, max: 1 })
    holder = await holderPool.connect()
  })

  afterAll(async () => {
    holder?.release()
    await holderPool?.end()
  })

  it('runs an uncontended critical section and releases its locks', async () => {
    const pool = lockPool()
    try {
      const keys = [`${prefix}:free-a`, `${prefix}:free-b`]
      const result = await withAdvisoryLocks(deps(pool, 500), keys, async (client) => {
        expect(await isFree(keys[0]!)).toBe(false)
        const { rows } = await client.query<{ one: number }>('select 1 as one')
        return rows[0]!.one
      })
      expect(result).toBe(1)
      expect(await isFree(keys[0]!)).toBe(true)
      expect(await isFree(keys[1]!)).toBe(true)
    } finally {
      await pool.end()
    }
  })

  it('fails a contended wait with a retryable 503 instead of hanging', async () => {
    const pool = lockPool()
    const free = `${prefix}:contended-a`
    const held = `${prefix}:contended-b`
    await hold(held)
    try {
      let ran = false
      const started = Date.now()
      const failure = await withAdvisoryLocks(deps(pool, 300), [held, free], async () => {
        ran = true
      }).catch((error: unknown) => error)
      const elapsed = Date.now() - started
      expect(ran).toBe(false)
      expect(failure).toBeInstanceOf(OfControlError)
      expect(failure).toMatchObject({ status: 503, errorCode: 'OF_RESOURCE_BUSY' })
      expect(elapsed).toBeGreaterThanOrEqual(250)
      expect(elapsed).toBeLessThan(5_000)

      // The key taken before the contended one was released, and the pooled
      // connection went back clean: no open transaction, no leaked timeout.
      expect(await isFree(free)).toBe(true)
      const client = await pool.connect()
      try {
        // now() is the transaction start: it matches the statement start only
        // when no transaction was left open on this connection.
        const { rows } = await client.query<{ lock_timeout: string; fresh: boolean }>(
          "select current_setting('lock_timeout') as lock_timeout, " +
            'now() = statement_timestamp() as fresh'
        )
        expect(rows[0]).toEqual({ lock_timeout: '0', fresh: true })
      } finally {
        client.release()
      }

      // Over HTTP the same failure is a 503 with Retry-After.
      const app = new Hono()
      app.onError((error, c) => errorResponse(c, error))
      app.post('/locked', async (c) => {
        await withAdvisoryLocks(deps(pool, 200), [held], async () => undefined)
        return c.json({ ok: true })
      })
      const res = await app.request('/locked', { method: 'POST' })
      expect(res.status).toBe(503)
      expect(res.headers.get('Retry-After')).toBe('1')
      expect((await res.json()).error.code).toBe('OF_RESOURCE_BUSY')
    } finally {
      await unhold(held)
      await pool.end()
    }
  })

  it('still waits for a lock released within the bound', async () => {
    const pool = lockPool()
    const key = `${prefix}:released`
    await hold(key)
    try {
      const release = setTimeout(() => void unhold(key), 150)
      const started = Date.now()
      await withAdvisoryLocks(deps(pool, 5_000), [key], async () => undefined)
      clearTimeout(release)
      expect(Date.now() - started).toBeGreaterThanOrEqual(100)
      expect(await isFree(key)).toBe(true)
    } finally {
      await pool.end()
    }
  })

  it('discards the client when an aborted transaction makes the unlock fail', async () => {
    const pool = lockPool()
    const key = `${prefix}:aborted`
    try {
      // A callback whose rollback was swallowed leaves the transaction
      // aborted; pg_advisory_unlock then fails in the finally block.
      const failure = await withAdvisoryLocks(deps(pool, 500), [key], async (client) => {
        await client.query('begin')
        await client.query('select 1/0').catch(() => undefined)
        throw new Error('callback failed after aborting its transaction')
      }).catch((error: unknown) => error)
      expect((failure as Error).message).toBe('callback failed after aborting its transaction')
      // Destroying the connection releases the held session lock too. The
      // server tears the backend down asynchronously after the socket closes,
      // so the lock frees shortly after, not necessarily before this query.
      await expect.poll(() => isFree(key), { timeout: 5_000 }).toBe(true)
      // The broken connection was not returned to the pool.
      expect(pool.totalCount).toBe(0)
    } finally {
      await pool.end()
    }
  })

  it('discards the client when an unlock reports the lock was not held', async () => {
    const pool = lockPool()
    const key = `${prefix}:self-unlocked`
    try {
      // A callback that unlocks the key itself makes the finally-block unlock
      // return false; the session's lock state is no longer trustworthy.
      await withAdvisoryLocks(deps(pool, 500), [key], async (client) => {
        await client.query('select pg_advisory_unlock(hashtextextended($1, 0))', [key])
      })
      expect(pool.totalCount).toBe(0)
    } finally {
      await pool.end()
    }
  })

  it('fails a pool checkout fast once every connection is busy', async () => {
    const pool = new Pool(
      dbPoolOptions(url!, { ...dbPoolConfigFromEnv({}), max: 1, connectionTimeoutMs: 200 })
    )
    const busy = await pool.connect()
    try {
      const started = Date.now()
      const failure = await pool.connect().catch((error: unknown) => error)
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(isDatabaseBusyError(failure)).toBe(true)
    } finally {
      busy.release()
      await pool.end()
    }
  })

  it('bounds a contended version-admission lock wait and maps it to a retryable 503', async () => {
    const pool = lockPool()
    const key = `${prefix}:admission`
    await hold(key)
    const client = await pool.connect()
    try {
      await client.query('begin')
      const started = Date.now()
      const failure = await acquireAdvisoryXactLocks(client, [key], 250).catch(
        (error: unknown) => error
      )
      const elapsed = Date.now() - started
      expect(failure).toBeInstanceOf(OfControlError)
      expect(failure).toMatchObject({ status: 503, errorCode: 'OF_RESOURCE_BUSY' })
      expect(elapsed).toBeGreaterThanOrEqual(200)
      expect(elapsed).toBeLessThan(5_000)
      await client.query('rollback')
      // The bound is transaction-local and never leaks back into the pool.
      const { rows } = await client.query<{ lock_timeout: string }>(
        "select current_setting('lock_timeout') as lock_timeout"
      )
      expect(rows[0]!.lock_timeout).toBe('0')
    } finally {
      client.release()
      await unhold(key)
      await pool.end()
    }
  })

  it('bounds the per-worker env admission lock with the same timeout', async () => {
    const pool = lockPool()
    const worker = `${prefix}:worker`
    const envKey = `plane-env:${worker}`
    // The env lock is taken with hashtext, like publish.ts does.
    await holder.query('select pg_advisory_lock(hashtext($1))', [envKey])
    const client = await pool.connect()
    try {
      await client.query('begin')
      const started = Date.now()
      const failure = await lockWorkerEnvAndKeysBeforeCell(
        worker,
        [],
        200
      )(client).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(OfControlError)
      expect(failure).toMatchObject({ status: 503, errorCode: 'OF_RESOURCE_BUSY' })
      expect(Date.now() - started).toBeLessThan(5_000)
      await client.query('rollback')
    } finally {
      client.release()
      await holder.query('select pg_advisory_unlock(hashtext($1))', [envKey])
      await pool.end()
    }
  })

  it('applies a pool-wide lock_timeout to other lock waits', async () => {
    const pool = new Pool(
      dbPoolOptions(url!, { ...dbPoolConfigFromEnv({}), max: 1, lockTimeoutMs: 200 })
    )
    const key = `${prefix}:xact`
    await hold(key)
    const client = await pool.connect()
    try {
      await client.query('begin')
      const failure = await client
        .query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [key])
        .catch((error: unknown) => error)
      await client.query('rollback')
      expect(isDatabaseBusyError(failure)).toBe(true)
    } finally {
      client.release()
      await unhold(key)
      await pool.end()
    }
  })
})
