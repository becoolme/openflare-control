/**
 * The standalone-app preview routes address a container by name. Container
 * names follow the container-name rule, which (unlike the canonical worker
 * rule) allows `--`: a container named `a--b` is publishable and its
 * git-deploy/preview routes must keep resolving it.
 */
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import { createSecretsCipher } from '../secretsCipher.js'
import type { AdminDeps } from './context.js'
import { registerGitPreviews } from './gitPreviews.js'

function harness() {
  const queries: { sql: string; values: unknown[] }[] = []
  const pool = {
    query: async (sql: string, values: unknown[] = []) => {
      queries.push({ sql, values })
      if (sql.includes('plane_git_repositories')) return { rows: [{ binding_id: 'gb1' }] }
      return { rows: [] }
    },
  }
  const deps = {
    pool,
    secrets: createSecretsCipher('git-previews-scope-test-secrets-0'),
  } as unknown as AdminDeps
  const app = new Hono()
  app.onError((error, c) => {
    if (!(error instanceof OfControlError)) throw error
    return c.json({ error: { code: error.errorCode, message: error.message } }, error.status as 400)
  })
  registerGitPreviews(app, deps)
  return { app, queries }
}

describe('standalone app git scope', () => {
  it('resolves a container name containing `--`', async () => {
    const { app, queries } = harness()
    const res = await app.request(
      '/api/v1/cells/cell-1/teams/team-1/containers/a--b/git-deploy/preview-settings'
    )
    expect(res.status).toBe(200)
    expect(queries[0]!.values).toContain('a--b')
  })

  it('still rejects a malformed container name', async () => {
    const { app } = harness()
    const res = await app.request(
      '/api/v1/cells/cell-1/teams/team-1/containers/Bad_Name/git-deploy/preview-settings'
    )
    expect(res.status).toBe(400)
  })
})
