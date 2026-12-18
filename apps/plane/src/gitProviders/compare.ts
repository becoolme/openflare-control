/**
 * Provider compare-API fallback for push changed-file routing.
 *
 * A push webhook can be truncated (providers cap the commit list) or forced
 * (a rewritten ref), so its per-commit file lists are not always complete.
 * These helpers ask the provider for the diff between the previous deployed
 * commit and the new head instead. Every failure returns null and the caller
 * deploys every service, never skips one.
 */
import { createPrivateKey, createSign } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { readBoundedResponseJson } from '../httpResponse.js'
import {
  addressGuardFor,
  createPinnedLookup,
  loopbackOrMetadataHostname,
  unbracketIpLiteral,
  type OutboundDnsLookup,
} from '../outboundUrl.js'

export type CompareFetch = typeof fetch

export interface CompareHttpOptions {
  fetchImpl?: CompareFetch
  timeoutMs?: number
  maxBytes?: number
}

export interface GitHubJsonResult {
  status: number
  /** Parsed body, or null for a non-2xx response or an unreadable body. */
  body: unknown | null
}

export interface GitCompareResult {
  /** Repository-relative paths touched, including both sides of a rename. */
  files: string[]
  /** The provider capped the diff, so the set cannot be used to skip. */
  incomplete: boolean
}

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024
/** Compare endpoints cap their file list; reaching the cap is not proof of completeness. */
const GITHUB_FILE_CAP = 300
const GITEA_FILE_CAP = 300
const GITLAB_FILE_CAP = 1000

const MAX_PATH_LENGTH = 4096

function base64url(value: string | Uint8Array): string {
  return Buffer.from(value)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
}

/**
 * Mint a short-lived RS256 GitHub App JWT. The plane uses it only to exchange
 * for an installation token scoped to one repository compare.
 */
export function createGitHubAppJwt(
  appId: string,
  privateKey: string,
  now: () => number = () => Date.now()
): string {
  if (!/^[0-9]{1,39}$/.test(appId)) throw new Error('GitHub App id must be numeric')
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

/**
 * One bounded provider JSON request. Callers that only need a successful body
 * use {@link requestJson}; install-token and contents flows inspect the status
 * to distinguish a missing branch from an authorization failure.
 */
export async function requestJsonWithStatus(
  url: string,
  request: {
    method?: 'GET' | 'POST'
    headers: Record<string, string>
    body?: Record<string, unknown>
  },
  options: CompareHttpOptions
): Promise<GitHubJsonResult | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  try {
    const method = request.method ?? 'GET'
    const response = await (options.fetchImpl ?? globalThis.fetch)(url, {
      method,
      headers: {
        accept: 'application/json',
        'user-agent': 'openflare-plane',
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        ...request.headers,
      },
      body: method === 'POST' ? JSON.stringify(request.body ?? {}) : undefined,
      // A forged provider URL must not bounce a token to another origin.
      redirect: 'error',
      signal: controller.signal,
    })
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined)
      return { status: response.status, body: null }
    }
    return {
      status: response.status,
      body: await readBoundedResponseJson(
        response,
        options.maxBytes ?? DEFAULT_MAX_BYTES,
        'compare response'
      ),
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function requestJson(
  url: string,
  request: {
    method?: 'GET' | 'POST'
    headers: Record<string, string>
    body?: Record<string, unknown>
  },
  options: CompareHttpOptions
): Promise<unknown | null> {
  return (await requestJsonWithStatus(url, request, options))?.body ?? null
}

/**
 * A fetch for self-hosted forge compare calls whose DNS answer is checked at
 * connect time. Forge base URLs are tenant-supplied and validated only by
 * hostname, so a name that resolves (or rebinds) to loopback, link-local or a
 * metadata address must not receive the stored access token. The
 * `private-network` policy matches the base URL validator: self-hosted forges
 * on RFC 1918 networks stay reachable. Redirects are refused.
 */
export function createPinnedForgeFetch(
  resolve: OutboundDnsLookup = dnsLookup as unknown as OutboundDnsLookup,
  maxBytes = DEFAULT_MAX_BYTES
): CompareFetch {
  const guard = addressGuardFor('private-network')
  const lookup = createPinnedLookup(resolve, 'git compare', guard, loopbackOrMetadataHostname)
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.protocol !== 'https:') throw new Error('git compare requires https')
    // Node skips the custom lookup for IP literals, so check them here.
    const literal = unbracketIpLiteral(url.hostname)
    if (isIP(literal) && !guard(literal)) throw new Error('git compare IP literal is not allowed')
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    return await new Promise<Response>((resolveResponse, reject) => {
      const request = httpsRequest(
        url,
        {
          method: init?.method ?? 'GET',
          agent: false,
          lookup,
          headers,
          ...(init?.signal ? { signal: init.signal } : {}),
        },
        (response) => {
          const status = response.statusCode ?? 0
          if (status < 200 || status >= 300) {
            response.resume()
            resolveResponse(
              new Response(null, { status: status >= 200 && status <= 599 ? status : 502 })
            )
            return
          }
          const chunks: Buffer[] = []
          let total = 0
          response.on('data', (chunk: Buffer) => {
            total += chunk.byteLength
            if (total > maxBytes) {
              response.destroy(new Error('git compare response too large'))
              return
            }
            chunks.push(chunk)
          })
          response.on('end', () =>
            resolveResponse(
              new Response(Buffer.concat(chunks), {
                status,
                headers: { 'content-type': String(response.headers['content-type'] ?? '') },
              })
            )
          )
          response.on('error', reject)
        }
      )
      request.on('error', reject)
      if (typeof init?.body === 'string') request.write(init.body)
      request.end()
    })
  }) as CompareFetch
}

/** A compare-API object member, or null. */
const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

function addPath(files: Set<string>, value: unknown): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LENGTH) return
  files.add(value)
}

function compareResult(files: Set<string>, cap: number, truncated = false): GitCompareResult {
  return { files: [...files], incomplete: truncated || files.size >= cap }
}

export interface GitHubAppInstallationInput {
  /** GitHub App id and private key used to mint a scoped installation token. */
  appId: string
  privateKey: string
  installationId: string
  apiBaseUrl?: string
  now?: () => number
}

export interface GitHubCompareInput extends GitHubAppInstallationInput {
  owner: string
  name: string
  base: string
  head: string
}

/** Mint a short-lived token scoped to one installation. */
export async function fetchGitHubInstallationToken(
  input: GitHubAppInstallationInput,
  options: CompareHttpOptions
): Promise<string | null> {
  let jwt: string
  try {
    jwt = createGitHubAppJwt(input.appId, input.privateKey, input.now)
  } catch {
    return null
  }
  const apiBaseUrl = (input.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const payload = await requestJson(
    `${apiBaseUrl}/app/installations/${encodeURIComponent(input.installationId)}/access_tokens`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${jwt}`,
        'x-github-api-version': '2022-11-28',
      },
    },
    options
  )
  const token = record(payload)?.token
  return typeof token === 'string' && token.length > 0 ? token : null
}

/** `GET /repos/{owner}/{repo}/compare/{base}...{head}` with an installation token. */
export async function fetchGitHubCompare(
  input: GitHubCompareInput,
  options: CompareHttpOptions = {}
): Promise<GitCompareResult | null> {
  const token = await fetchGitHubInstallationToken(input, options)
  if (!token) return null
  const apiBaseUrl = (input.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const owner = encodeURIComponent(input.owner)
  const name = encodeURIComponent(input.name)
  const base = encodeURIComponent(input.base)
  const head = encodeURIComponent(input.head)
  const payload = await requestJson(
    `${apiBaseUrl}/repos/${owner}/${name}/compare/${base}...${head}`,
    { headers: { authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' } },
    options
  )
  const body = record(payload)
  if (!body || !Array.isArray(body.files)) return null
  const files = new Set<string>()
  for (const entry of body.files) {
    const file = record(entry)
    if (!file) continue
    addPath(files, file.filename)
    addPath(files, file.previous_filename)
  }
  return compareResult(files, GITHUB_FILE_CAP)
}

export interface ForgeCompareInput {
  baseUrl: string
  token: string
  base: string
  head: string
  owner: string
  name: string
}

/** `GET /api/v4/projects/:id/repository/compare?from=&to=` (GitLab). */
export async function fetchGitLabCompare(
  input: ForgeCompareInput,
  options: CompareHttpOptions = {}
): Promise<GitCompareResult | null> {
  const project = encodeURIComponent(`${input.owner}/${input.name}`)
  const query = new URLSearchParams({ from: input.base, to: input.head })
  const payload = await requestJson(
    `${input.baseUrl.replace(/\/+$/, '')}/api/v4/projects/${project}/repository/compare?${query}`,
    { headers: { 'private-token': input.token } },
    options
  )
  const body = record(payload)
  if (!body || !Array.isArray(body.diffs)) return null
  const files = new Set<string>()
  for (const entry of body.diffs) {
    const diff = record(entry)
    if (!diff) continue
    addPath(files, diff.old_path)
    addPath(files, diff.new_path)
  }
  return compareResult(
    files,
    GITLAB_FILE_CAP,
    body.compare_timeout === true || body.overflow === true
  )
}

/** `GET /api/v1/repos/{owner}/{repo}/compare/{base}...{head}` (Gitea/Forgejo). */
export async function fetchGiteaCompare(
  input: ForgeCompareInput,
  options: CompareHttpOptions = {}
): Promise<GitCompareResult | null> {
  const owner = encodeURIComponent(input.owner)
  const name = encodeURIComponent(input.name)
  const base = encodeURIComponent(input.base)
  const head = encodeURIComponent(input.head)
  const payload = await requestJson(
    `${input.baseUrl.replace(/\/+$/, '')}/api/v1/repos/${owner}/${name}/compare/${base}...${head}`,
    { headers: { authorization: `token ${input.token}` } },
    options
  )
  const body = record(payload)
  if (!body || !Array.isArray(body.files)) return null
  const files = new Set<string>()
  for (const entry of body.files) {
    const file = record(entry)
    if (!file) continue
    addPath(files, file.filename)
    addPath(files, file.previous_filename)
  }
  return compareResult(files, GITEA_FILE_CAP)
}
