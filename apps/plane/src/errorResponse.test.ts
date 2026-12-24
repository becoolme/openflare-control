import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { errorResponse } from './routes.js'
import { cellCapabilityMissingError } from './capabilityMissing.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('errorResponse', () => {
  it('maps a PostgreSQL foreign-key violation to a 409 contract', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const app = new Hono()
    app.onError((error, c) => errorResponse(c, error))
    app.get('/foreign-key', () => {
      throw Object.assign(new Error('insert or update on table violates foreign key constraint'), {
        code: '23503',
        constraint: 'example_fk',
        table: 'example_table',
      })
    })

    const res = await app.request('/foreign-key')
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({
      data: null,
      error: {
        code: 'OF_RESOURCE_REFERENCED',
        message: 'Resource is still referenced; delete dependent resources first or retry',
      },
      errorId: expect.stringMatching(/^err_/),
    })
  })

  it('keeps unknown failures opaque', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const app = new Hono()
    app.onError((error, c) => errorResponse(c, error))
    app.get('/fault', () => {
      throw new Error('private failure detail')
    })

    const res = await app.request('/fault')
    expect(res.status).toBe(500)
    await expect(res.json()).resolves.toEqual({
      data: null,
      error: { code: 'INTERNAL_ERROR', message: 'internal error' },
      errorId: expect.stringMatching(/^err_/),
    })
  })
  it.each([
    ['pool wait', new Error('timeout exceeded when trying to connect')],
    [
      'lock_timeout',
      Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }),
    ],
    [
      'statement_timeout',
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
    ],
  ])('maps a %s overrun to a retryable 503', async (_name, thrown) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const app = new Hono()
    app.onError((error, c) => errorResponse(c, error))
    app.get('/busy', () => {
      throw thrown
    })

    const res = await app.request('/busy')
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('1')
    await expect(res.json()).resolves.toEqual({
      data: null,
      error: { code: 'OF_DATABASE_BUSY', message: 'Database is busy; retry shortly' },
      errorId: expect.stringMatching(/^err_/),
    })
  })

  it('adds Retry-After to a busy advisory lock', async () => {
    const app = new Hono()
    app.onError((error, c) => errorResponse(c, error))
    app.get('/locked', () => {
      throw new OfControlError(503, 'busy', 'OF_RESOURCE_BUSY')
    })

    const res = await app.request('/locked')
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('1')
    expect((await res.json()).error.code).toBe('OF_RESOURCE_BUSY')
  })

  it('serializes the unified capability refusal with machine-readable fields', async () => {
    const app = new Hono()
    app.onError((error, c) => errorResponse(c, error))
    app.get('/capability', () => {
      throw cellCapabilityMissingError('cell-a', ['containers', 'containerTcpPorts'], {
        containers: false,
      })
    })

    const res = await app.request('/capability')
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({
      data: null,
      error: {
        code: 'OF_CELL_CAPABILITY_MISSING',
        message: 'Cell cell-a lacks capabilities: containers, containerTcpPorts',
        missing: ['containers', 'containerTcpPorts'],
        cellId: 'cell-a',
      },
      errorId: expect.stringMatching(/^err_/),
    })
  })

  it('describes an unreported capability inventory as retryable', async () => {
    const app = new Hono()
    app.onError((error, c) => errorResponse(c, error))
    app.get('/capability-unknown', () => {
      throw cellCapabilityMissingError('cell-b', ['containers'], null, 'Cell lacks containers')
    })

    const res = await app.request('/capability-unknown')
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error).toMatchObject({
      code: 'OF_CELL_CAPABILITY_MISSING',
      missing: ['containers'],
      cellId: 'cell-b',
    })
    expect(body.error.message).toContain('has not reported its capabilities yet')
  })
})
