import { describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import {
  buildRegistryRevisionAccessToken,
  createHttpBuildRegistryCurrentRevisionLookup,
  readBuildRegistryCurrentRevision,
  verifyBuildRegistryRevisionAccessToken,
} from './buildRegistryRevisionLookup.js'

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
    expect(calls[0]?.text).toContain("kind='build_registry_pull'")
    expect(calls[0]?.values).toEqual(['team-a'])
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
        return new Response(JSON.stringify({ data: { revision: 4 } }), {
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
    await expect(
      makeLookup(new Response(JSON.stringify({ data: { revision: 0 } })))('team-a')
    ).rejects.toThrow(/invalid revision/)
  })
})
