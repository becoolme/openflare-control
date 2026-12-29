import { EventEmitter } from 'node:events'
import pg from 'pg'
import { describe, expect, it, vi } from 'vitest'
import {
  attachDbFailoverHandling,
  checkDatabaseReadiness,
  DbFailoverEviction,
  isDatabaseFailoverError,
} from './dbFailover.js'
import { attachPoolErrorHandler } from './dbPool.js'

/** Minimal stand-in for `pg.Client`, driven by the real pg-pool. Each client
 *  belongs to the "server" current when it connected; a demoted server
 *  answers writes with 25006. */
const servers = { current: 'old', demoted: new Set<string>() }
const ended: FakeClient[] = []

class FakeClient extends EventEmitter {
  server = ''
  _queryable = true
  _ending = false
  connection = { _connecting: true }
  connect(callback?: (error?: Error) => void): Promise<void> | void {
    this.server = servers.current
    if (callback) return void setImmediate(() => callback())
    return Promise.resolve()
  }
  query(text: unknown, values?: unknown, callback?: unknown): unknown {
    const cb = [values, callback].find((v) => typeof v === 'function') as
      ((error: unknown, result?: unknown) => void) | undefined
    const sql = typeof text === 'string' ? text : ''
    const run = (): Promise<{ rows: unknown[] }> => {
      if (!this._queryable) return Promise.reject(new Error('Client is not queryable'))
      if (sql.startsWith('dup')) {
        return Promise.reject(Object.assign(new Error('duplicate key'), { code: '23505' }))
      }
      if (this.server && servers.demoted.has(this.server) && sql.startsWith('insert')) {
        return Promise.reject(
          Object.assign(new Error('cannot execute INSERT in a read-only transaction'), {
            code: '25006',
          })
        )
      }
      return Promise.resolve({ rows: [{ server: this.server }] })
    }
    if (cb) {
      run().then(
        (result) => cb(undefined, result),
        (error) => cb(error)
      )
      return undefined
    }
    return run()
  }
  end(callback?: () => void): Promise<void> | void {
    this._ending = true
    ended.push(this)
    if (callback) return void setImmediate(callback)
    return Promise.resolve()
  }
  ref(): void {}
  unref(): void {}
}

function newPool() {
  servers.current = 'old'
  servers.demoted.clear()
  ended.length = 0
  const pool = new pg.Pool({ Client: FakeClient as unknown as typeof pg.Client, max: 4 })
  const poolErrors: Error[] = []
  attachPoolErrorHandler(pool, (error) => poolErrors.push(error))
  const switches: unknown[] = []
  const handling = attachDbFailoverHandling(pool, (error) => switches.push(error))
  return { pool, handling, poolErrors, switches }
}

const serverOf = async (client: pg.PoolClient) =>
  ((await client.query('select 1')) as unknown as { rows: { server: string }[] }).rows[0]!.server

describe('isDatabaseFailoverError', () => {
  it('matches read-only, shutdown and connection-class errors only', () => {
    for (const code of ['25006', '57P01', '57P02', '57P03', '08006', '08003', '08000']) {
      expect(isDatabaseFailoverError({ code })).toBe(true)
    }
    for (const code of ['23505', '40001', '55P03', '57014', undefined]) {
      expect(isDatabaseFailoverError({ code })).toBe(false)
    }
    expect(isDatabaseFailoverError(new Error('boom'))).toBe(false)
    expect(isDatabaseFailoverError(null)).toBe(false)
  })
})

describe('attachDbFailoverHandling', () => {
  it('discards idle and checked-out connections to a demoted primary', async () => {
    const { pool, handling, poolErrors, switches } = newPool()
    // Three clients connected to the old primary; one stays checked out.
    const a = await pool.connect()
    const b = await pool.connect()
    const held = await pool.connect()
    a.release()
    b.release()
    expect(pool.idleCount).toBe(2)

    // Primary switch: the old server is demoted, the address now resolves
    // to the new one.
    servers.demoted.add('old')
    servers.current = 'new'

    await expect(held.query('insert into t values (1)')).rejects.toMatchObject({ code: '25006' })
    expect(switches).toHaveLength(1)
    // Idle connections are gone at once; the held one survives until release
    // so its transaction can still roll back.
    expect(pool.idleCount).toBe(0)
    await expect(held.query('rollback')).resolves.toBeDefined()
    held.release()
    expect(pool.totalCount).toBe(0)
    expect(handling.evicted()).toBe(3)
    expect(poolErrors.some((error) => error instanceof DbFailoverEviction)).toBe(false)

    // Every new connection reaches the new primary, and writes succeed.
    const fresh = await pool.connect()
    expect(await serverOf(fresh)).toBe('new')
    await expect(fresh.query('insert into t values (2)')).resolves.toBeDefined()
    fresh.release()
    await pool.end()
  })

  it('counts one switch per primary change and keeps fresh connections', async () => {
    const { pool, handling } = newPool()
    const a = await pool.connect()
    const b = await pool.connect()
    servers.demoted.add('old')
    servers.current = 'new'
    await expect(a.query('insert into t values (1)')).rejects.toMatchObject({ code: '25006' })
    // The second stale client fails too, but no new switch is counted.
    await expect(b.query('insert into t values (1)')).rejects.toMatchObject({ code: '25006' })
    expect(handling.switches()).toBe(1)
    a.release()
    b.release()
    const fresh = await pool.connect()
    fresh.release()
    expect(pool.idleCount).toBe(1)
    await pool.end()
  })

  it('handles errors from pool.query (callback path)', async () => {
    const { pool, handling } = newPool()
    const idle = await pool.connect()
    idle.release()
    servers.demoted.add('old')
    await expect(pool.query('insert into t values (1)')).rejects.toMatchObject({ code: '25006' })
    expect(handling.switches()).toBe(1)
    expect(pool.totalCount).toBe(0)
    await pool.end()
  })

  it('ignores ordinary query errors', async () => {
    const { pool, handling } = newPool()
    const client = await pool.connect()
    await expect(client.query('dup')).rejects.toMatchObject({ code: '23505' })
    client.release()
    expect(handling.switches()).toBe(0)
    expect(pool.idleCount).toBe(1)
    await pool.end()
  })
})

describe('checkDatabaseReadiness', () => {
  const poolAnswering = (fn: () => Promise<unknown>) =>
    ({ query: vi.fn(fn) }) as unknown as Pick<pg.Pool, 'query'>

  it('is ready only on a writable primary', async () => {
    expect(
      await checkDatabaseReadiness(poolAnswering(async () => ({ rows: [{ in_recovery: false }] })))
    ).toEqual({ ready: true })
    expect(
      await checkDatabaseReadiness(poolAnswering(async () => ({ rows: [{ in_recovery: true }] })))
    ).toEqual({ ready: false, reason: 'database_in_recovery' })
  })

  it('reports an unreachable or slow database', async () => {
    expect(
      await checkDatabaseReadiness(
        poolAnswering(() => Promise.reject(new Error('connect ECONNREFUSED')))
      )
    ).toEqual({ ready: false, reason: 'database_unreachable' })
    expect(
      await checkDatabaseReadiness(
        poolAnswering(() => new Promise(() => {})),
        20
      )
    ).toEqual({ ready: false, reason: 'database_timeout' })
  })
})
