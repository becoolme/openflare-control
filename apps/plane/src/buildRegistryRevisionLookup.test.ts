import { serve, type ServerType } from '@hono/node-server'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import {
  buildRegistryRevisionAccessToken,
  createHttpBuildRegistryCurrentRevisionLookup,
  readBuildRegistryCurrentRevision,
  verifyBuildRegistryRevisionAccessToken,
} from './buildRegistryRevisionLookup.js'
import { registerInternalBuildRegistryRevisionRoutes } from './internal/buildRegistryRevisionRoutes.js'

function queryRunner(rows: { revision: string | number }[]) {
  const calls: { text: string; values: unknown[] }[] = []
  const pool = {
    query: async (text: string, values: unknown[]) => {
      calls.push({ text, values })
      return { rows }
    },
  } as unknown as Pick<Pool, 'query'>
  return { pool, calls }
}

describe('build registry revision lookup', () => {
  it("reads the hidden credential revision as the team's current revision", async () => {
    const { pool, calls } = queryRunner([{ revision: '3' }])
    await expect(readBuildRegistryCurrentRevision(pool, 'team-a')).resolves.toBe(3)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.text).toContain('kind=$2')
    expect(calls[0]?.values).toEqual(['team-a', 'build_registry_pull'])
  })

  it('uses revision 1 before the first build completion creates the hidden row', async () => {
    const { pool } = queryRunner([])
    await expect(readBuildRegistryCurrentRevision(pool, 'new-team')).resolves.toBe(1)
  })

  it('fails closed on a corrupt revision row', async () => {
    const { pool } = queryRunner([{ revision: '0' }])
    await expect(readBuildRegistryCurrentRevision(pool, 'team-a')).rejects.toThrow(/invalid/)
  })

  it('derives and verifies the endpoint token without transmitting the credential secret', () => {
    const secret = 'registry-secret-at-least-32-characters'
    const token = buildRegistryRevisionAccessToken(secret)
    expect(token).not.toBe(secret)
    expect(verifyBuildRegistryRevisionAccessToken(secret, token)).toBe(true)
    expect(verifyBuildRegistryRevisionAccessToken(secret, `${token}x`)).toBe(false)
    expect(verifyBuildRegistryRevisionAccessToken(secret, token.slice(0, -1))).toBe(false)
  })

  it('queries the narrow plane endpoint with the derived bearer token', async () => {
    const secret = 'registry-secret-at-least-32-characters'
    const requests: { url: string; authorization: string | null }[] = []
    const lookup = createHttpBuildRegistryCurrentRevisionLookup({
      planeUrl: 'http://plane.test:8787',
      credentialSecret: secret,
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init)
        requests.push({
          url: request.url,
          authorization: request.headers.get('authorization'),
        })
        return new Response(JSON.stringify({ data: { teamId: 'team-a', revision: 4 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    await expect(lookup('team-a')).resolves.toBe(4)
    expect(requests).toEqual([
      {
        url: 'http://plane.test:8787/api/internal/build-registry/credential-revisions/team-a',
        authorization: `Bearer ${buildRegistryRevisionAccessToken(secret)}`,
      },
    ])
  })

  it('round-trips the shim lookup through the real plane route', async () => {
    const secret = 'registry-secret-at-least-32-characters'
    const { pool } = queryRunner([{ revision: '5' }])
    const app = new Hono()
    registerInternalBuildRegistryRevisionRoutes(app, { pool, credentialSecret: secret })
    let server: ServerType | undefined
    try {
      const info = await new Promise<{ port: number }>((resolveInfo) => {
        server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (address) =>
          resolveInfo({ port: address.port })
        )
      })
      const lookup = createHttpBuildRegistryCurrentRevisionLookup({
        planeUrl: `http://127.0.0.1:${info.port}`,
        credentialSecret: secret,
      })
      await expect(lookup('team-a')).resolves.toBe(5)
    } finally {
      if (server) {
        const nodeServer = server as unknown as {
          close: (cb: () => void) => void
          closeIdleConnections?: () => void
        }
        nodeServer.closeIdleConnections?.()
        await new Promise<void>((resolveClose) => nodeServer.close(() => resolveClose()))
      }
    }
  })

  it('fails closed when the plane endpoint errors or returns malformed state', async () => {
    const makeLookup = (response: Response) =>
      createHttpBuildRegistryCurrentRevisionLookup({
        planeUrl: 'http://plane.test:8787',
        credentialSecret: 'registry-secret-at-least-32-characters',
        fetch: async () => response,
      })
    await expect(makeLookup(new Response('down', { status: 503 }))('team-a')).rejects.toThrow(
      /status 503/
    )
    for (const body of [
      { data: { teamId: 'team-a', revision: 0 } },
      { data: { teamId: 'team-a', revision: '2' } },
      { data: { teamId: 'team-b', revision: 2 } },
    ]) {
      await expect(makeLookup(new Response(JSON.stringify(body)))('team-a')).rejects.toThrow(
        /invalid revision/
      )
    }
  })
})
