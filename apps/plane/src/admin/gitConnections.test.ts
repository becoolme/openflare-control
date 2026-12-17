/**
 * Forge connections are installation-global credential material: creating
 * or patching one (including webhook-secret rotation, whose new value is
 * returned once) is master-only. A scoped `git-deploy:write` API key must be
 * refused before any write, while reads keep their scoped-key rules. The
 * bare app reproduces the management auth middleware's principal resolution
 * without a database.
 */
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import { createSecretsCipher } from '../secretsCipher.js'
import type { AdminDeps } from './context.js'
import { registerGitConnections } from './gitConnections.js'

const ADMIN = 'git-connections-unit-admin-token'
const API_KEY = `ofk_${'a'.repeat(48)}`
const CONNECTION_ID = `gc${'0'.repeat(24)}`
const ROW = {
  connection_id: CONNECTION_ID,
  provider: 'gitlab',
  display_name: 'Forge',
  base_url: 'https://git.example.test/forge',
  token_username: null,
  status: 'ACTIVE',
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-01T00:00:00Z'),
  bindings: 0,
}

function harness() {
  const queries: string[] = []
  const pool = {
    query: async (sql: string) => {
      queries.push(sql)
      if (sql.includes('from plane_git_connections gc')) return { rows: [] }
      return { rows: [{ ...ROW }] }
    },
  }
  const deps = {
    pool,
    adminToken: ADMIN,
    secrets: createSecretsCipher('git-connections-unit-secrets-key-01'),
  } as unknown as AdminDeps
  const app = new Hono()
  app.use('*', async (c, next) => {
    const header = c.req.header('authorization') ?? ''
    if (header === `Bearer ${ADMIN}` || header === 'Session admin-session') {
      c.set('masterPrincipal', true)
    }
    if (header.startsWith('Bearer ofk_')) {
      c.set('apiKey', {
        id: 'key1',
        scopes: ['git-deploy:read', 'git-deploy:write'],
        label: 'deploy key',
        createdAt: null,
        expiresAt: null,
        lastUsedAt: null,
      })
    }
    await next()
  })
  registerGitConnections(app, deps)
  app.onError((error, c) => {
    if (!(error instanceof OfControlError)) throw error
    return c.json({ error: { code: error.errorCode, message: error.message } }, error.status as 400)
  })
  return { app, queries }
}

const createBody = JSON.stringify({
  provider: 'gitlab',
  displayName: 'Forge',
  baseUrl: 'https://git.example.test/forge/',
  accessToken: 'glpat-test-access-token-0001',
})
const json = (authorization: string) => ({
  authorization,
  'content-type': 'application/json',
})

describe('forge connection master gate', () => {
  it('refuses a git-deploy:write API key on create, before any write', async () => {
    const { app, queries } = harness()
    const res = await app.request('/api/v1/git-deploy/connections', {
      method: 'POST',
      headers: json(`Bearer ${API_KEY}`),
      body: createBody,
    })
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: { code?: string } }
    expect(body.error.code).toBe('OF_GIT_CONNECTION_MASTER_ONLY')
    expect(queries).toEqual([])
  })

  it('refuses a member session on create', async () => {
    const { app, queries } = harness()
    const res = await app.request('/api/v1/git-deploy/connections', {
      method: 'POST',
      headers: json('Session member-session'),
      body: createBody,
    })
    expect(res.status).toBe(403)
    expect(queries).toEqual([])
  })

  it('refuses a git-deploy:write API key on patch and never returns a rotated secret', async () => {
    const { app, queries } = harness()
    const res = await app.request(`/api/v1/git-deploy/connections/${CONNECTION_ID}`, {
      method: 'PATCH',
      headers: json(`Bearer ${API_KEY}`),
      body: JSON.stringify({ rotateWebhookSecret: true }),
    })
    expect(res.status).toBe(403)
    const text = await res.text()
    expect(text).toContain('OF_GIT_CONNECTION_MASTER_ONLY')
    expect(text).not.toContain('webhookSecret')
    expect(queries).toEqual([])
  })

  it('still creates and rotates connections for the master token', async () => {
    const { app, queries } = harness()
    const created = await app.request('/api/v1/git-deploy/connections', {
      method: 'POST',
      headers: json(`Bearer ${ADMIN}`),
      body: createBody,
    })
    expect(created.status).toBe(201)
    const patched = await app.request(`/api/v1/git-deploy/connections/${CONNECTION_ID}`, {
      method: 'PATCH',
      headers: json(`Bearer ${ADMIN}`),
      body: JSON.stringify({ rotateWebhookSecret: true }),
    })
    expect(patched.status).toBe(200)
    const body = (await patched.json()) as { data: { webhookSecret?: string } }
    expect(typeof body.data.webhookSecret).toBe('string')
    expect(queries).toHaveLength(2)
  })

  it('still admits an admin console session on create', async () => {
    const { app } = harness()
    const res = await app.request('/api/v1/git-deploy/connections', {
      method: 'POST',
      headers: json('Session admin-session'),
      body: createBody,
    })
    expect(res.status).toBe(201)
  })

  it('counts display-name length in code points, like the database check', async () => {
    // 100 emoji are 200 UTF-16 code units but 100 characters: the Postgres
    // `length(display_name) <= 100` check accepts them, so Zod must too.
    const { app } = harness()
    const emojiBody = (n: number) =>
      JSON.stringify({
        provider: 'gitlab',
        displayName: '😀'.repeat(n),
        baseUrl: 'https://git.example.test/forge/',
        accessToken: 'glpat-test-access-token-0001',
      })
    const jsonAdmin = json(`Bearer ${ADMIN}`)
    expect(
      (
        await app.request('/api/v1/git-deploy/connections', {
          method: 'POST',
          headers: jsonAdmin,
          body: emojiBody(51),
        })
      ).status
    ).toBe(201)
    expect(
      (
        await app.request('/api/v1/git-deploy/connections', {
          method: 'POST',
          headers: jsonAdmin,
          body: emojiBody(100),
        })
      ).status
    ).toBe(201)
    expect(
      (
        await app.request('/api/v1/git-deploy/connections', {
          method: 'POST',
          headers: jsonAdmin,
          body: emojiBody(101),
        })
      ).status
    ).toBe(400)
  })

  it('keeps connection reads available to a scoped key', async () => {
    const { app } = harness()
    const res = await app.request('/api/v1/git-deploy/connections', {
      headers: json(`Bearer ${API_KEY}`),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: { connections: unknown[] } }
    expect(body.data.connections).toEqual([])
  })
})
