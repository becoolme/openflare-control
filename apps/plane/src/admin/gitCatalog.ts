import { createHmac } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { VrtControlError } from 'openflare-control'
import { type AdminDeps, parse, rows } from './context.js'
import { readBoundedResponseJson } from '../httpResponse.js'

const id = z.string().regex(/^[0-9]{1,39}$/)
const positive = z.number().int().positive().safe()
const pageNumber = z.coerce.number().int().positive().safe().default(1)
const next = (page: number) => z.literal(page + 1).nullable()
const repository = z.object({
  id: positive,
  name: z.string().max(141),
  defaultBranch: z.string().max(255),
})
const branch = z.object({
  name: z.string().min(1).max(255),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
})
const installation = z.object({
  installationId: id,
  appId: id,
  accountLogin: z.string().min(1).max(100),
  accountType: z.enum(['User', 'Organization']),
  status: z.enum(['ACTIVE', 'SUSPENDED']),
})

async function fetchCatalog(deps: AdminDeps, query: URLSearchParams, schema: z.ZodTypeAny) {
  if (!deps.gitCatalogUrl || !deps.gitRunnerToken)
    throw new VrtControlError(503, 'GitHub catalog is not configured')
  const bearer = createHmac('sha256', deps.gitRunnerToken)
    .update('openflare/git-catalog/v1')
    .digest('hex')
  try {
    const url = new URL(deps.gitCatalogUrl)
    url.search = query.toString()
    const result = await fetch(url, {
      headers: { authorization: 'Bearer ' + bearer },
      signal: AbortSignal.timeout(32_000),
      redirect: 'error',
    })
    if (result.status === 429) throw new VrtControlError(429, 'GitHub catalog rate limit exceeded')
    if ([403, 404, 422].includes(result.status))
      throw new VrtControlError(422, 'GitHub App cannot access this installation or repository')
    if (!result.ok) throw new VrtControlError(503, 'GitHub catalog unavailable')
    return schema.parse(
      await readBoundedResponseJson(result, 1024 * 1024, 'GitHub catalog response')
    )
  } catch (error) {
    if (error instanceof VrtControlError) throw error
    throw new VrtControlError(503, 'GitHub catalog unavailable')
  }
}

export function registerGitCatalog(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/git-deploy/available-installations', async (c) => {
    const { page } = parse(z.object({ page: pageNumber }).strict(), c.req.query())
    c.header('Cache-Control', 'no-store')
    const query = new URLSearchParams({ scope: 'installations', page: String(page) })
    const data = await fetchCatalog(
      deps,
      query,
      z.object({ installations: z.array(installation).max(100), nextPage: next(page) })
    )
    return c.json({ data })
  })
  app.get('/api/v1/git-deploy/installations/:installationId/catalog', async (c) => {
    const installationId = parse(id, c.req.param('installationId'))
    const { page, repositoryId } = parse(
      z
        .object({
          page: pageNumber,
          repositoryId: z.coerce.number().int().positive().safe().optional(),
        })
        .strict(),
      c.req.query()
    )
    const [install] = await rows(
      deps,
      'select app_id,status from plane_github_installations where installation_id=$1',
      [installationId]
    )
    if (!install) throw new VrtControlError(404, 'GitHub installation not found')
    if (install.status !== 'ACTIVE')
      throw new VrtControlError(409, 'GitHub installation is not active')
    const query = new URLSearchParams({
      appId: String(install.app_id),
      installationId,
      page: String(page),
    })
    if (repositoryId !== undefined) query.set('repositoryId', String(repositoryId))
    c.header('Cache-Control', 'no-store')
    const schema =
      repositoryId === undefined
        ? z.object({ repositories: z.array(repository).max(100), nextPage: next(page) })
        : z.object({ branches: z.array(branch).max(100), nextPage: next(page) })
    return c.json({ data: await fetchCatalog(deps, query, schema) })
  })
}
