import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { OfControlError } from 'openflare-control'
import { buildRegistryRevisionAccessToken } from '../buildRegistryRevisionLookup.js'
import { registerInternalBuildRegistryRevisionRoutes } from './buildRegistryRevisionRoutes.js'

const SECRET = 'registry-secret-at-least-32-characters'

function revisionApp(rows: { revision: string | number }[]) {
  const calls: { text: string; values: unknown[] }[] = []
  const pool = {
    query: async (text: string, values: unknown[]) => {
      calls.push({ text, values })
      return { rows }
    },
  } as unknown as Pick<Pool, 'query'>
  const app = new Hono()
  app.onError((error, c) => {
    if (error instanceof OfControlError) {
      return c.json({ error: { code: error.errorCode } }, error.status as 400)
    }
    return c.json({ error: { code: 'INTERNAL_ERROR' } }, 500)
  })
  registerInternalBuildRegistryRevisionRoutes(app, { pool, credentialSecret: SECRET })
  return { app, calls }
}

function request(teamId = 'team-a', authorization?: string) {
  return new Request(
    `http://plane.test/api/internal/build-registry/credential-revisions/${teamId}`,
    {
      ...(authorization ? { headers: { authorization } } : {}),
    }
  )
}

describe('internal build registry revision routes', () => {
  it('rejects missing and wrong bearer tokens before querying', async () => {
    const { app, calls } = revisionApp([{ revision: '2' }])
    for (const authorization of [undefined, 'Bearer wrong']) {
      const response = await app.request(request('team-a', authorization))
      expect(response.status).toBe(401)
      await expect(response.json()).resolves.toEqual({
        error: { code: 'OF_BUILD_REGISTRY_REVISION_UNAUTHORIZED' },
      })
    }
    expect(calls).toHaveLength(0)
  })

  it('returns the stored current revision to the derived token holder', async () => {
    const { app, calls } = revisionApp([{ revision: '3' }])
    const response = await app.request(
      request('team-a', `Bearer ${buildRegistryRevisionAccessToken(SECRET)}`)
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ data: { teamId: 'team-a', revision: 3 } })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.values).toEqual(['team-a', 'build_registry_pull'])
  })

  it('returns revision 1 when the hidden row does not exist yet', async () => {
    const { app } = revisionApp([])
    const response = await app.request(
      request('new-team', `Bearer ${buildRegistryRevisionAccessToken(SECRET)}`)
    )
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ data: { teamId: 'new-team', revision: 1 } })
  })

  it('rejects malformed team ids', async () => {
    const { app, calls } = revisionApp([])
    const response = await app.request(
      request('Bad_Team', `Bearer ${buildRegistryRevisionAccessToken(SECRET)}`)
    )
    expect(response.status).toBe(404)
    expect(calls).toHaveLength(0)
  })
})
