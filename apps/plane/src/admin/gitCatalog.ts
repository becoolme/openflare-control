import { createHmac } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, cellId, parse, requireTeam, rows, s, teamId } from './context.js'
import { secretContexts } from '../secretContexts.js'
import { readBoundedResponseJson } from '../httpResponse.js'
import {
  fetchInstallationCatalog as fetchManagedInstallationCatalog,
  listAppInstallations,
} from '../gitProviders/githubAppApi.js'

const id = z.string().regex(/^[0-9]{1,39}$/)
const positive = z.number().int().positive().safe()
const pageNumber = z.coerce.number().int().min(1).safe().default(1)
const next = (page: number) => z.literal(page + 1).nullable()
const repository = z.object({
  id: positive,
  name: z.string().max(141),
  defaultBranch: z.string().max(255),
  /* Optional so a runner older than the plane still parses; null when GitHub
   * reports no activity time. Used only for recency ordering in the console. */
  pushedAt: z.string().max(40).nullable().optional(),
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

export const gitSourceInstallationsQuery = z.object({ page: pageNumber }).strict()
export const gitSourceCatalogQuery = z
  .object({
    page: pageNumber,
    repositoryId: z.coerce.number().int().min(1).safe().optional(),
  })
  .strict()

/** Team-scoped app GitHub source discovery, under the `containers` resource. */
export const gitSourceDiscoveryScope = '/api/v1/cells/:cellId/teams/:teamId/containers/git-deploy'

async function fetchCatalog(deps: AdminDeps, query: URLSearchParams, schema: z.ZodTypeAny) {
  if (!deps.gitCatalogUrl || !deps.gitRunnerToken)
    throw new OfControlError(503, 'GitHub catalog is not configured')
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
    if (result.status === 429) throw new OfControlError(429, 'GitHub catalog rate limit exceeded')
    if ([403, 404, 422].includes(result.status))
      throw new OfControlError(422, 'GitHub App cannot access this installation or repository')
    if (!result.ok) throw new OfControlError(503, 'GitHub catalog unavailable')
    return schema.parse(
      await readBoundedResponseJson(result, 1024 * 1024, 'GitHub catalog response')
    )
  } catch (error) {
    if (error instanceof OfControlError) throw error
    throw new OfControlError(503, 'GitHub catalog unavailable')
  }
}

/**
 * Repositories (or, with a repository id, that repository's branches) for one
 * installation, through the trusted runner catalog. The runner mints a
 * short-lived installation token scoped to the metadata (or single-repository
 * contents) read, so installation credentials never enter the plane response.
 */
async function fetchInstallationCatalog(
  deps: AdminDeps,
  appId: unknown,
  installationId: string,
  page: number,
  repositoryId: number | undefined
) {
  const query = new URLSearchParams({
    appId: String(appId),
    installationId,
    page: String(page),
  })
  if (repositoryId !== undefined) query.set('repositoryId', String(repositoryId))
  const schema =
    repositoryId === undefined
      ? z.object({ repositories: z.array(repository).max(100), nextPage: next(page) })
      : z.object({ branches: z.array(branch).max(100), nextPage: next(page) })
  return fetchCatalog(deps, query, schema)
}

/** The single v1 App whose credentials are managed by the console. */
async function managedApp(
  deps: AdminDeps
): Promise<{ app_id: string; private_key_enc: string } | null> {
  const [row] = await rows(
    deps,
    `select app_id, private_key_enc from plane_github_apps
      where status='ACTIVE' and private_key_enc is not null
      order by created_at asc limit 1`
  )
  return row ? { app_id: s(row.app_id), private_key_enc: s(row.private_key_enc) } : null
}

async function fetchManagedInstallations(
  deps: AdminDeps,
  managed: { app_id: string; private_key_enc: string },
  page: number
) {
  let privateKey: string
  try {
    privateKey = deps.secrets.decrypt(
      managed.private_key_enc,
      secretContexts.githubAppPrivateKey(managed.app_id)
    )
  } catch {
    throw new OfControlError(
      503,
      'GitHub App credentials are unavailable',
      'OF_GITHUB_APP_CREDENTIALS_UNAVAILABLE'
    )
  }
  const result = await listAppInstallations(managed.app_id, privateKey, page, deps.githubAppApi)
  return {
    installations: result.installations.map((installation) => ({
      installationId: installation.installationId,
      appId: managed.app_id,
      accountLogin: installation.accountLogin,
      accountType: installation.accountType,
      status: installation.status,
    })),
    nextPage: result.nextPage,
  }
}

export function registerGitCatalog(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/git-deploy/available-installations', async (c) => {
    const { page } = parse(z.object({ page: pageNumber }).strict(), c.req.query())
    c.header('Cache-Control', 'no-store')
    const managed = await managedApp(deps)
    if (managed) {
      const data = await fetchManagedInstallations(deps, managed, page)
      return c.json({ data })
    }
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
    const { page, repositoryId } = parse(gitSourceCatalogQuery, c.req.query())
    const [install] = await rows(
      deps,
      `select i.app_id, i.status, a.private_key_enc
         from plane_github_installations i
         left join plane_github_apps a on a.app_id=i.app_id
        where i.installation_id=$1`,
      [installationId]
    )
    if (!install) throw new OfControlError(404, 'GitHub installation not found')
    if (install.status !== 'ACTIVE')
      throw new OfControlError(409, 'GitHub installation is not active')
    c.header('Cache-Control', 'no-store')
    if (install.private_key_enc) {
      let privateKey: string
      try {
        privateKey = deps.secrets.decrypt(
          String(install.private_key_enc),
          secretContexts.githubAppPrivateKey(s(install.app_id))
        )
      } catch {
        throw new OfControlError(
          503,
          'GitHub App credentials are unavailable',
          'OF_GITHUB_APP_CREDENTIALS_UNAVAILABLE'
        )
      }
      const data = await fetchManagedInstallationCatalog(
        s(install.app_id),
        privateKey,
        installationId,
        page,
        repositoryId ?? null,
        deps.githubAppApi
      )
      return c.json({ data })
    }
    const data = await fetchInstallationCatalog(
      deps,
      install.app_id,
      installationId,
      page,
      repositoryId
    )
    return c.json({ data })
  })
}

/**
 * The first-team claim rule for an installation-wide GitHub App installation:
 * a team may use an installation while no other team binds it, or once it
 * binds the installation itself. This mirrors the ownership check the app
 * binding write performs when the first team claims the installation.
 */
const usableByTeam = `
  not exists (
    select 1 from plane_git_repositories b
     where b.installation_id=i.installation_id and b.team_id<>$1
  ) or exists (
    select 1 from plane_git_repositories b
     where b.installation_id=i.installation_id and b.team_id=$1
  )`

/**
 * Team-scoped discovery for the app GitHub source flow (import and source
 * settings). Members reach these reads with the containers write
 * authorization (see the authorization inventory): the lists are derived
 * through the installation token, like an upload detection preview. The
 * responses carry only the public installation account fields — never secret
 * references, secret values or webhook material.
 */
export function registerGitSourceDiscovery(app: Hono, deps: AdminDeps): void {
  app.get(`${gitSourceDiscoveryScope}/installations`, async (c) => {
    parse(cellId, c.req.param('cellId'))
    const team = parse(teamId, c.req.param('teamId'))
    const { page } = parse(gitSourceInstallationsQuery, c.req.query())
    await requireTeam(deps, team)
    const pageSize = 100
    const list = await rows(
      deps,
      `select i.installation_id, i.app_id, i.account_login, i.account_type, i.status
         from plane_github_installations i
        where i.status='ACTIVE' and (${usableByTeam})
        order by i.installation_id
        limit $2 offset $3`,
      [team, pageSize + 1, (page - 1) * pageSize]
    )
    const pageRows = list.slice(0, pageSize)
    c.header('Cache-Control', 'no-store')
    return c.json({
      data: {
        installations: pageRows.map((row) => ({
          installationId: s(row.installation_id),
          appId: s(row.app_id),
          accountLogin: s(row.account_login),
          accountType: s(row.account_type),
          status: s(row.status),
        })),
        nextPage: list.length > pageSize ? page + 1 : null,
      },
    })
  })

  app.get(`${gitSourceDiscoveryScope}/installations/:installationId/catalog`, async (c) => {
    parse(cellId, c.req.param('cellId'))
    const team = parse(teamId, c.req.param('teamId'))
    const installationId = parse(id, c.req.param('installationId'))
    const { page, repositoryId } = parse(gitSourceCatalogQuery, c.req.query())
    await requireTeam(deps, team)
    const [install] = await rows(
      deps,
      'select app_id,status from plane_github_installations where installation_id=$1',
      [installationId]
    )
    if (!install) {
      throw new OfControlError(
        404,
        'GitHub installation not found',
        'OF_GITHUB_INSTALLATION_NOT_FOUND'
      )
    }
    if (install.status !== 'ACTIVE') {
      throw new OfControlError(
        409,
        'GitHub installation is not active',
        'OF_GITHUB_INSTALLATION_INACTIVE'
      )
    }
    const [claim] = await rows(
      deps,
      `select exists(
         select 1 from plane_git_repositories
          where installation_id=$1 and team_id<>$2
       ) as other_team,
       exists(
         select 1 from plane_git_repositories
          where installation_id=$1 and team_id=$2
       ) as own_team`,
      [installationId, team]
    )
    if (claim?.other_team === true && claim?.own_team !== true) {
      throw new OfControlError(
        403,
        'GitHub installation is not owned by this team',
        'OF_GIT_INSTALLATION_NOT_OWNED'
      )
    }
    c.header('Cache-Control', 'no-store')
    const data = await fetchInstallationCatalog(
      deps,
      install.app_id,
      installationId,
      page,
      repositoryId
    )
    return c.json({ data })
  })
}
