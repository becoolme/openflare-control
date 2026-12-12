import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  attachPoolErrorHandler,
  dbPoolConfigFromEnv,
  dbPoolOptions,
  isDatabaseBusyError,
} from './dbPool.js'

describe('dbPoolConfigFromEnv', () => {
  it('defaults keep the pg pool size and bound waits', () => {
    expect(dbPoolConfigFromEnv({})).toEqual({
      max: 10,
      connectionTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      statementTimeoutMs: 0,
      lockTimeoutMs: 0,
      advisoryLockTimeoutMs: 30_000,
    })
  })

  it('reads every setting from the environment', () => {
    expect(
      dbPoolConfigFromEnv({
        PLANE_DB_POOL_MAX: '25',
        PLANE_DB_CONNECTION_TIMEOUT_MS: '5000',
        PLANE_DB_IDLE_TIMEOUT_MS: '60000',
        PLANE_DB_STATEMENT_TIMEOUT_MS: '120000',
        PLANE_DB_LOCK_TIMEOUT_MS: '15000',
        PLANE_DB_ADVISORY_LOCK_TIMEOUT_MS: ' 2000 ',
      })
    ).toEqual({
      max: 25,
      connectionTimeoutMs: 5000,
      idleTimeoutMs: 60_000,
      statementTimeoutMs: 120_000,
      lockTimeoutMs: 15_000,
      advisoryLockTimeoutMs: 2000,
    })
  })

  it('treats blank values as unset and accepts 0 to disable a bound', () => {
    const config = dbPoolConfigFromEnv({
      PLANE_DB_POOL_MAX: '',
      PLANE_DB_CONNECTION_TIMEOUT_MS: '0',
      PLANE_DB_ADVISORY_LOCK_TIMEOUT_MS: '0',
    })
    expect(config.max).toBe(10)
    expect(config.connectionTimeoutMs).toBe(0)
    expect(config.advisoryLockTimeoutMs).toBe(0)
  })

  it.each([
    ['PLANE_DB_POOL_MAX', '0'],
    ['PLANE_DB_POOL_MAX', '1001'],
    ['PLANE_DB_POOL_MAX', '2.5'],
    ['PLANE_DB_CONNECTION_TIMEOUT_MS', '-1'],
    ['PLANE_DB_IDLE_TIMEOUT_MS', 'soon'],
    ['PLANE_DB_STATEMENT_TIMEOUT_MS', '1e3'],
    ['PLANE_DB_LOCK_TIMEOUT_MS', '86400001'],
    ['PLANE_DB_ADVISORY_LOCK_TIMEOUT_MS', '0x10'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => dbPoolConfigFromEnv({ [name]: value })).toThrow(name)
  })
})

describe('dbPoolOptions', () => {
  it('maps the config onto pg pool options', () => {
    expect(
      dbPoolOptions('postgres://db/plane', {
        max: 20,
        connectionTimeoutMs: 1000,
        idleTimeoutMs: 2000,
        statementTimeoutMs: 3000,
        lockTimeoutMs: 4000,
        advisoryLockTimeoutMs: 5000,
      })
    ).toEqual({
      connectionString: 'postgres://db/plane',
      max: 20,
      connectionTimeoutMillis: 1000,
      idleTimeoutMillis: 2000,
      statement_timeout: 3000,
      lock_timeout: 4000,
    })
  })

  it('leaves server-side timeouts at the database default when 0', () => {
    const options = dbPoolOptions('postgres://db/plane', dbPoolConfigFromEnv({}))
    expect(options).not.toHaveProperty('statement_timeout')
    expect(options).not.toHaveProperty('lock_timeout')
  })
})

describe('attachPoolErrorHandler', () => {
  it('reports an idle-client pool error instead of letting Node throw it (issue #805)', () => {
    // A pg Pool with no `error` listener throws the event as an uncaught
    // exception: a database connection drop while clients are idle (Postgres
    // recreated mid-upgrade) used to exit the plane process outright.
    const pool = new EventEmitter()
    const onError = vi.fn()
    attachPoolErrorHandler(pool as never, onError)
    const failure = new Error('Connection terminated unexpectedly')
    expect(() => pool.emit('error', failure)).not.toThrow()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(failure)
  })

  it('never throws through the reporter path', () => {
    const pool = new EventEmitter()
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      attachPoolErrorHandler(pool as never, () => {
        throw new Error('reporter boom')
      })
      expect(() => pool.emit('error', new Error('idle client dropped'))).not.toThrow()
      expect(logged).toHaveBeenCalledWith(
        '[openflare-plane] postgres pool error reporter failed:',
        'reporter boom'
      )
    } finally {
      logged.mockRestore()
    }
  })
})

describe('isDatabaseBusyError', () => {
  it.each([
    new Error('timeout exceeded when trying to connect'),
    new Error('Connection terminated due to connection timeout'),
    Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }),
    Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
  ])('recognizes %s', (error) => {
    expect(isDatabaseBusyError(error)).toBe(true)
  })

  it.each([
    null,
    'timeout exceeded when trying to connect',
    new Error('boom'),
    Object.assign(new Error('canceling statement due to user request'), { code: '57014' }),
    Object.assign(new Error('timeout exceeded when trying to connect'), { code: 'XX000' }),
    Object.assign(new Error('duplicate key'), { code: '23505' }),
  ])('ignores %s', (error) => {
    expect(isDatabaseBusyError(error)).toBe(false)
  })
})
