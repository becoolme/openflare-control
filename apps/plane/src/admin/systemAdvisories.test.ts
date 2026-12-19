import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AdvisoryInputError } from '../advisories.js'
import { errorResponse } from '../routes.js'
import type { AdminDeps } from './context.js'
import { registerSystemAdvisories } from './systemAdvisories.js'

function advisoryApp(setDismissed: (actor: string, id: string, value: boolean) => Promise<void>) {
  const app = new Hono()
  app.onError((error, c) => errorResponse(c, error))
  registerSystemAdvisories(app, {
    advisories: { setDismissed },
  } as unknown as AdminDeps)
  return app
}

const dismiss = (app: Hono, id = 'OF-2026-0001') =>
  app.request(`/api/v1/system/advisories/${id}/dismiss`, { method: 'POST' })
const undismiss = (app: Hono, id = 'OF-2026-0001') =>
  app.request(`/api/v1/system/advisories/${id}/dismiss`, { method: 'DELETE' })

afterEach(() => {
  vi.restoreAllMocks()
})

describe('advisory dismissal error mapping', () => {
  it('keeps a database failure a server error and logs the cause', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failure = Object.assign(new Error('connection terminated unexpectedly'), {
      code: '57P01',
    })
    const app = advisoryApp(async () => {
      throw failure
    })
    const res = await dismiss(app)
    expect(res.status).toBe(500)
    expect((await res.json()).error.code).toBe('INTERNAL_ERROR')
    expect(logged.mock.calls.map((call) => String(call[0])).join(' ')).toContain(
      'advisory dismissal failed'
    )
    expect(logged.mock.calls.map((call) => String(call[1])).join(' ')).toContain(
      'connection terminated unexpectedly'
    )
  })

  it('maps a rejected dismissal to a 400 instead of a server error', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = advisoryApp(async () => {
      throw new AdvisoryInputError('invalid advisory id')
    })
    const res = await dismiss(app)
    expect(res.status).toBe(400)
    expect((await res.json()).error.message).toBe('invalid advisory id')
    expect(logged).not.toHaveBeenCalled()
  })

  it('applies the same mapping when un-dismissing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = advisoryApp(async () => {
      throw new Error('statement timeout')
    })
    expect((await undismiss(app)).status).toBe(500)
  })
})
