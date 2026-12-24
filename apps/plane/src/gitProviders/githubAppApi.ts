/**
 * Minimal GitHub App REST client used by the control plane.
 *
 * It covers exactly the calls the console setup flow needs: manifest code
 * conversion, `GET /app`, installation lookup, installation-token minting,
 * installation discovery and the repository/branch catalog. Responses are
 * byte-bounded. Error bodies and conversion payloads are never logged.
 */
import { createPrivateKey, createSign } from 'node:crypto'
import { OfControlError } from 'openflare-control'
import { isValidGitHubOwner, isValidGitHubRepositoryName } from '../gitDeploymentModel.js'
import { readBoundedResponseJson } from '../httpResponse.js'

const GITHUB_API_VERSION = '2022-11-28'
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_BODY_BYTES = 4 * 1024 * 1024
const SHA = /^[0-9a-f]{40}$/
const APP_ID = /^[0-9]{1,39}$/
const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/

export interface GitHubAppApiDeps {
  apiBaseUrl?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  now?: () => number
}

export interface GitHubApiResponse {
  status: number
  body: unknown
  hasNext: boolean
}

export function createGitHubAppJwt(
  appId: string,
  privateKey: string,
  now: () => number = () => Date.now()
): string {
  if (!APP_ID.test(appId)) throw new Error('GitHub App id must be numeric')
  const nowSeconds = Math.floor(now() / 1000)
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = base64url(
    JSON.stringify({ iss: appId, iat: nowSeconds - 60, exp: nowSeconds + 9 * 60 })
  )
  const unsigned = `${header}.${payload}`
  const signer = createSign('RSA-SHA256')
  signer.update(unsigned)
  signer.end()
  return `${unsigned}.${base64url(signer.sign(createPrivateKey(privateKey)))}`
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
}

function apiBase(deps: GitHubAppApiDeps): string {
  return (deps.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
}

/**
 * One bounded GitHub request. Network failures and non-2xx statuses return a
 * response with a null body; callers translate that into a stable public
 * error without echoing GitHub's body.
 */
export async function githubApiRequest(
  path: string,
  init: {
    method?: 'GET' | 'POST'
    token: string
    body?: Record<string, unknown>
    accept?: string
  },
  deps: GitHubAppApiDeps = {}
): Promise<GitHubApiResponse> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  try {
    const method = init.method ?? 'GET'
    const response = await (deps.fetchImpl ?? globalThis.fetch)(`${apiBase(deps)}${path}`, {
      method,
      headers: {
        accept: init.accept ?? 'application/vnd.github+json',
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        'user-agent': 'openflare-plane',
        'x-github-api-version': GITHUB_API_VERSION,
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      body: method === 'POST' ? JSON.stringify(init.body ?? {}) : undefined,
      redirect: 'error',
      signal: controller.signal,
    })
    const hasNext = /;\s*rel="next"/i.test(response.headers.get('link') ?? '')
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return { status: response.status, body: null, hasNext }
    }
    return {
      status: response.status,
      body: await readBoundedResponseJson(response, MAX_BODY_BYTES, 'GitHub response'),
      hasNext,
    }
  } catch {
    // ignore: network, timeout and oversized-body failures become status 0 so callers map them to a stable error without echoing GitHub data
    return { status: 0, body: null, hasNext: false }
  } finally {
    clearTimeout(timer)
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export interface GitHubAppIdentity {
  appId: string
  slug: string
  ownerLogin: string
  ownerType: string
}

function parseAppIdentity(body: unknown): GitHubAppIdentity {
  const app = record(body)
  const owner = record(app?.owner)
  const appId = app?.id
  const slug = app?.slug
  const login = owner?.login
  const type = owner?.type
  if (
    !Number.isSafeInteger(appId) ||
    Number(appId) <= 0 ||
    typeof slug !== 'string' ||
    !SLUG.test(slug) ||
    typeof login !== 'string' ||
    !isValidGitHubOwner(login) ||
    (type !== 'User' && type !== 'Organization')
  ) {
    throw new OfControlError(
      502,
      'GitHub returned an invalid App identity',
      'OF_GITHUB_API_UNAVAILABLE'
    )
  }
  return {
    appId: String(appId),
    slug,
    ownerLogin: login,
    ownerType: type,
  }
}

export async function fetchAuthenticatedApp(
  appId: string,
  privateKey: string,
  deps: GitHubAppApiDeps = {}
): Promise<GitHubAppIdentity> {
  const jwt = createGitHubAppJwt(appId, privateKey, deps.now)
  const response = await githubApiRequest('/app', { token: jwt }, deps)
  if (!response.body) {
    throw new OfControlError(
      response.status === 401 || response.status === 404 ? 400 : 502,
      response.status === 401 || response.status === 404
        ? 'GitHub rejected the App credentials'
        : 'GitHub API is unavailable',
      response.status === 401 || response.status === 404
        ? 'OF_GITHUB_APP_CREDENTIALS_INVALID'
        : 'OF_GITHUB_API_UNAVAILABLE'
    )
  }
  const identity = parseAppIdentity(response.body)
  if (identity.appId !== appId) {
    throw new OfControlError(
      400,
      'GitHub App credentials do not match the supplied App id',
      'OF_GITHUB_APP_CREDENTIALS_INVALID'
    )
  }
  return identity
}

export interface GitHubManifestConversion extends GitHubAppIdentity {
  privateKey: string
  webhookSecret: string
  clientId: string
  clientSecret: string
}

export async function convertManifestCode(
  code: string,
  deps: GitHubAppApiDeps = {}
): Promise<GitHubManifestConversion> {
  const response = await githubApiRequest(
    `/app-manifests/${encodeURIComponent(code)}/conversions`,
    { method: 'POST', token: '', accept: 'application/vnd.github+json' },
    deps
  )
  const payload = record(response.body)
  if (!payload) {
    throw new OfControlError(
      response.status === 404 || response.status === 422 ? 400 : 502,
      response.status === 404 || response.status === 422
        ? 'GitHub App manifest code is invalid or expired'
        : 'GitHub API is unavailable',
      response.status === 404 || response.status === 422
        ? 'OF_GITHUB_MANIFEST_CODE_INVALID'
        : 'OF_GITHUB_API_UNAVAILABLE'
    )
  }
  const identity = parseAppIdentity(payload)
  const pem = payload.pem
  const webhookSecret = payload.webhook_secret
  if (
    typeof pem !== 'string' ||
    pem.length < 32 ||
    pem.length > 32 * 1024 ||
    !pem.includes('PRIVATE KEY') ||
    typeof webhookSecret !== 'string' ||
    webhookSecret.length < 16 ||
    webhookSecret.length > 512
  ) {
    throw new OfControlError(
      502,
      'GitHub returned an invalid App manifest conversion',
      'OF_GITHUB_API_UNAVAILABLE'
    )
  }
  return {
    ...identity,
    privateKey: pem,
    webhookSecret,
    clientId: str(payload.client_id),
    clientSecret: str(payload.client_secret),
  }
}

export interface GitHubInstallationIdentity {
  installationId: string
  accountLogin: string
  accountType: 'User' | 'Organization'
  status: 'ACTIVE' | 'SUSPENDED'
}

function parseInstallation(body: unknown, expectedAppId: string): GitHubInstallationIdentity {
  const row = record(body)
  const account = record(row?.account)
  const installationId = row?.id
  const appId = row?.app_id
  const login = account?.login
  const type = account?.type
  if (
    !Number.isSafeInteger(installationId) ||
    Number(installationId) <= 0 ||
    !Number.isSafeInteger(appId) ||
    String(appId) !== expectedAppId ||
    typeof login !== 'string' ||
    !isValidGitHubOwner(login) ||
    (type !== 'User' && type !== 'Organization')
  ) {
    throw new OfControlError(
      409,
      'GitHub installation does not belong to this App',
      'OF_GITHUB_INSTALLATION_APP_MISMATCH'
    )
  }
  return {
    installationId: String(installationId),
    accountLogin: login,
    accountType: type,
    status: row?.suspended_at ? 'SUSPENDED' : 'ACTIVE',
  }
}

export async function fetchInstallation(
  appId: string,
  privateKey: string,
  installationId: string,
  deps: GitHubAppApiDeps = {}
): Promise<GitHubInstallationIdentity> {
  const jwt = createGitHubAppJwt(appId, privateKey, deps.now)
  const response = await githubApiRequest(
    `/app/installations/${encodeURIComponent(installationId)}`,
    { token: jwt },
    deps
  )
  if (!response.body) {
    throw new OfControlError(
      502,
      'GitHub installation could not be verified',
      'OF_GITHUB_INSTALLATION_VERIFY_FAILED'
    )
  }
  return parseInstallation(response.body, appId)
}

export async function listAppInstallations(
  appId: string,
  privateKey: string,
  page: number,
  deps: GitHubAppApiDeps = {}
): Promise<{ installations: GitHubInstallationIdentity[]; nextPage: number | null }> {
  const jwt = createGitHubAppJwt(appId, privateKey, deps.now)
  const response = await githubApiRequest(
    `/app/installations?per_page=100&page=${page}`,
    { token: jwt },
    deps
  )
  if (!Array.isArray(response.body)) {
    throw new OfControlError(502, 'GitHub API is unavailable', 'OF_GITHUB_API_UNAVAILABLE')
  }
  return {
    installations: response.body.map((row) => parseInstallation(row, appId)),
    nextPage: response.hasNext ? page + 1 : null,
  }
}

export async function mintInstallationToken(
  appId: string,
  privateKey: string,
  installationId: string,
  scope: {
    repositories?: string[]
    repository_ids?: number[]
    permissions?: Record<string, string>
  },
  deps: GitHubAppApiDeps = {}
): Promise<{ token: string; expiresAt: string | null }> {
  const jwt = createGitHubAppJwt(appId, privateKey, deps.now)
  const response = await githubApiRequest(
    `/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
    { method: 'POST', token: jwt, body: scope },
    deps
  )
  const payload = record(response.body)
  const token = payload?.token
  if (
    typeof token !== 'string' ||
    token.length < 10 ||
    token.length > 512 ||
    !/^[!-~]+$/.test(token)
  ) {
    throw new OfControlError(
      502,
      'GitHub installation token exchange failed',
      'OF_GITHUB_TOKEN_EXCHANGE_FAILED'
    )
  }
  return {
    token,
    expiresAt: typeof payload?.expires_at === 'string' ? payload.expires_at : null,
  }
}

export interface GitHubCatalogRepository {
  id: number
  name: string
  defaultBranch: string
  /** Last push (GitHub `pushed_at`, else `updated_at`), for recency ordering. */
  pushedAt: string | null
}

function catalogTimestamp(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length <= 40 &&
    /^\d{4}-\d{2}-\d{2}T/.test(value) &&
    Number.isFinite(Date.parse(value))
    ? value
    : null
}

export interface GitHubCatalogBranch {
  name: string
  sha: string
}

/**
 * Catalog through an installation token. `repositoryId` switches from the
 * installation's repositories to that repository's branches; the repository
 * is resolved by GitHub and never supplied as an arbitrary URL.
 */
export async function fetchInstallationCatalog(
  appId: string,
  privateKey: string,
  installationId: string,
  page: number,
  repositoryId: number | null,
  deps: GitHubAppApiDeps = {}
): Promise<{
  repositories?: GitHubCatalogRepository[]
  branches?: GitHubCatalogBranch[]
  nextPage: number | null
}> {
  const { token } = await mintInstallationToken(
    appId,
    privateKey,
    installationId,
    repositoryId === null
      ? { permissions: { metadata: 'read' } }
      : { permissions: { contents: 'read' }, repository_ids: [repositoryId] },
    deps
  )
  const paging = `per_page=100&page=${page}`
  const repos = await githubApiRequest(
    `/installation/repositories?${repositoryId === null ? paging : 'per_page=1'}`,
    { token },
    deps
  )
  const repositoryList = record(repos.body)?.repositories
  if (!Array.isArray(repositoryList)) {
    throw new OfControlError(502, 'GitHub returned an invalid catalog', 'OF_GITHUB_API_UNAVAILABLE')
  }
  const repositories = repositoryList.map((row) => {
    const repository = record(row)
    const owner = record(repository?.owner)?.login
    const id = repository?.id
    const name = repository?.name
    const defaultBranch = repository?.default_branch
    if (
      !Number.isSafeInteger(id) ||
      Number(id) <= 0 ||
      typeof owner !== 'string' ||
      !isValidGitHubOwner(owner) ||
      typeof name !== 'string' ||
      !isValidGitHubRepositoryName(name) ||
      typeof defaultBranch !== 'string'
    ) {
      throw new OfControlError(
        502,
        'GitHub returned an invalid catalog',
        'OF_GITHUB_API_UNAVAILABLE'
      )
    }
    return {
      id: Number(id),
      name: `${owner}/${name}`,
      defaultBranch,
      pushedAt: catalogTimestamp(repository?.pushed_at ?? repository?.updated_at),
    } satisfies GitHubCatalogRepository
  })
  if (repositoryId === null) {
    return { repositories, nextPage: repos.hasNext ? page + 1 : null }
  }
  const repository = repositories[0]
  if (!repository || repository.id !== repositoryId || repositories.length !== 1) {
    throw new OfControlError(
      422,
      'GitHub App cannot access this installation or repository',
      'OF_GIT_REPOSITORY_NOT_FOUND'
    )
  }
  const branches = await githubApiRequest(
    `/repos/${repository.name}/branches?${paging}`,
    { token },
    deps
  )
  if (!Array.isArray(branches.body)) {
    throw new OfControlError(502, 'GitHub returned an invalid catalog', 'OF_GITHUB_API_UNAVAILABLE')
  }
  return {
    branches: branches.body.map((row) => {
      const branch = record(row)
      const name = branch?.name
      const sha = record(branch?.commit)?.sha
      if (
        typeof name !== 'string' ||
        name.length === 0 ||
        name.length > 255 ||
        typeof sha !== 'string' ||
        !SHA.test(sha)
      ) {
        throw new OfControlError(
          502,
          'GitHub returned an invalid catalog',
          'OF_GITHUB_API_UNAVAILABLE'
        )
      }
      return { name, sha }
    }),
    nextPage: branches.hasNext ? page + 1 : null,
  }
}
