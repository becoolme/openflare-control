import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { errorResponse } from './routes.js'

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
})
