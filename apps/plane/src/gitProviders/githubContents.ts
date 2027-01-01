/**
 * Read-only GitHub tree and file access for the detection preview.
 *
 * Detection never clones a repository in the plane. It resolves the branch
 * commit through the GitHub App installation token, walks only the requested
 * root directory through the Git Trees API, and fetches the small detector
 * allowlist through the contents API. A caller's read callback decides which
 * paths are actually fetched, so a large repository cannot turn a preview into
 * a full source download.
 */
import { OfControlError } from 'openflare-control'
import { normalizeAppFiles } from 'openflare-app-build'
import {
  fetchGitHubInstallationToken,
  requestJsonWithStatus,
  type CompareHttpOptions,
  type GitHubAppInstallationInput,
} from './compare.js'

export interface GitHubSourceInput extends GitHubAppInstallationInput {
  owner: string
  name: string
  branch: string
  /** Package root inside the repository; `.` means the repository root. */
  rootDirectory: string
}

export interface GitHubSource {
  commitSha: string
  /** Normalized files and directories relative to the app root. */
  files: string[]
  /** Read one file relative to the app root, bounded like the detector. */
  read(path: string): Promise<string | null>
}

const GITHUB_API_VERSION = '2022-11-28'
const MAX_READ_BYTES = 256 * 1024
const SHA = /^[0-9a-f]{40}$/

type JsonObject = Record<string, unknown>

interface TreeEntry {
  path: string
  type: 'blob' | 'tree' | 'commit'
  sha: string
}

function record(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : null
}

function apiBaseUrl(input: Pick<GitHubSourceInput, 'apiBaseUrl'>): string {
  return (input.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
}

function encodedPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}

function sourceNotFound(message: string): OfControlError {
  return new OfControlError(404, message, 'OF_GIT_SOURCE_NOT_FOUND')
}

async function getJson(
  url: string,
  token: string,
  options: CompareHttpOptions,
  notFoundMessage: string
): Promise<JsonObject> {
  const result = await requestJsonWithStatus(
    url,
    {
      headers: {
        authorization: `Bearer ${token}`,
        'x-github-api-version': GITHUB_API_VERSION,
      },
    },
    options
  )
  if (!result) {
    throw new OfControlError(502, 'GitHub API is unavailable', 'OF_GITHUB_API_UNAVAILABLE')
  }
  if (result.status === 404) throw sourceNotFound(notFoundMessage)
  if (result.status === 401 || result.status === 403) {
    throw new OfControlError(
      403,
      'The GitHub App cannot read this repository',
      'OF_GITHUB_REPOSITORY_FORBIDDEN'
    )
  }
  if (result.status === 429) {
    throw new OfControlError(429, 'GitHub API rate limit exceeded', 'OF_GITHUB_RATE_LIMITED')
  }
  if (result.status < 200 || result.status >= 300) {
    throw new OfControlError(502, 'GitHub API returned an error', 'OF_GITHUB_API_UNAVAILABLE')
  }
  const body = record(result.body)
  if (!body) {
    throw new OfControlError(
      502,
      'GitHub API returned an invalid response',
      'OF_GITHUB_API_INVALID'
    )
  }
  return body
}

function parseEntries(value: unknown): TreeEntry[] {
  if (!Array.isArray(value)) {
    throw new OfControlError(502, 'GitHub API returned an invalid tree', 'OF_GITHUB_API_INVALID')
  }
  const entries: TreeEntry[] = []
  for (const item of value) {
    const body = record(item)
    if (!body) continue
    const type = body.type
    const path = body.path
    const sha = body.sha
    if (
      (type !== 'blob' && type !== 'tree' && type !== 'commit') ||
      typeof path !== 'string' ||
      path.length === 0 ||
      typeof sha !== 'string' ||
      !SHA.test(sha)
    ) {
      continue
    }
    entries.push({ path, type, sha })
  }
  return entries
}

async function tree(
  input: GitHubSourceInput,
  token: string,
  sha: string,
  recursive: boolean,
  options: CompareHttpOptions
): Promise<TreeEntry[]> {
  const owner = encodeURIComponent(input.owner)
  const name = encodeURIComponent(input.name)
  const suffix = recursive ? '?recursive=1' : ''
  const body = await getJson(
    `${apiBaseUrl(input)}/repos/${owner}/${name}/git/trees/${sha}${suffix}`,
    token,
    options,
    'GitHub tree or root directory was not found'
  )
  if (body.truncated === true) {
    throw new OfControlError(
      422,
      'The repository tree is too large to inspect without a clone; narrow the root directory',
      'OF_GIT_TREE_TRUNCATED'
    )
  }
  return parseEntries(body.tree)
}

/**
 * Deepest root directory a detection preview will walk.
 *
 * Resolving the root spends one Git Trees API call per segment against the
 * App installation's shared rate limit, so the walk needs its own bound. It is
 * deliberately not tied to the app-build file depth: detected file paths are
 * relative to the resolved root, so a deep root still yields files. It is also
 * kept out of the shared `isValidRootDirectory` validator so stored bindings
 * and Worker git roots are not narrowed by a preview-only cost limit.
 */
export const GIT_PREVIEW_ROOT_MAX_DEPTH = 32

/**
 * Open a bounded view of one repository root. The installation token stays in
 * this closure; callers only receive normalized paths and a read callback.
 */
export async function openGitHubSource(
  input: GitHubSourceInput,
  options: CompareHttpOptions = {}
): Promise<GitHubSource> {
  const rootSegments = input.rootDirectory === '.' ? [] : input.rootDirectory.split('/')
  // Reject an over-deep root before minting a token or reading a tree: the walk
  // spends one Git Trees API call per segment.
  if (rootSegments.length > GIT_PREVIEW_ROOT_MAX_DEPTH) {
    throw new OfControlError(
      400,
      `rootDirectory must be at most ${GIT_PREVIEW_ROOT_MAX_DEPTH} directories deep`,
      'OF_GIT_ROOT_DIRECTORY_TOO_DEEP'
    )
  }
  const token = await fetchGitHubInstallationToken(input, options)
  if (!token) {
    throw new OfControlError(
      502,
      'GitHub App installation token could not be minted',
      'OF_GITHUB_INSTALLATION_TOKEN_FAILED'
    )
  }
  const owner = encodeURIComponent(input.owner)
  const name = encodeURIComponent(input.name)
  const branch = await getJson(
    `${apiBaseUrl(input)}/repos/${owner}/${name}/branches/${encodeURIComponent(input.branch)}`,
    token,
    options,
    'Repository or branch was not found'
  )
  const commit = record(branch.commit)
  const commitSha = typeof commit?.sha === 'string' && SHA.test(commit.sha) ? commit.sha : null
  const treeShaValue = record(record(commit?.commit)?.tree)?.sha
  let treeSha = typeof treeShaValue === 'string' && SHA.test(treeShaValue) ? treeShaValue : null
  if (!commitSha || !treeSha) {
    throw new OfControlError(502, 'GitHub API returned an invalid branch', 'OF_GITHUB_API_INVALID')
  }

  for (const segment of rootSegments) {
    const entries = await tree(input, token, treeSha, false, options)
    const next = entries.find((entry) => entry.type === 'tree' && entry.path === segment)
    if (!next) {
      throw sourceNotFound('Root directory was not found at the selected branch')
    }
    treeSha = next.sha
  }

  const entries = await tree(input, token, treeSha, true, options)
  const blobs = new Map<string, string>()
  for (const entry of entries) {
    if (entry.type === 'blob') blobs.set(entry.path, entry.sha)
  }
  const files = normalizeAppFiles(entries.map((entry) => entry.path))
  const known = new Set(files)

  return {
    commitSha,
    files,
    async read(path: string): Promise<string | null> {
      if (!known.has(path) || !blobs.has(path)) return null
      const full = input.rootDirectory === '.' ? path : `${input.rootDirectory}/${path}`
      const body = await getJson(
        `${apiBaseUrl(input)}/repos/${owner}/${name}/contents/${encodedPath(full)}?ref=${encodeURIComponent(commitSha)}`,
        token,
        options,
        'Source file was not found at the selected commit'
      )
      if (body.type !== 'file' || body.encoding !== 'base64' || typeof body.content !== 'string') {
        return null
      }
      const decoded = Buffer.from(body.content.replace(/\s+/g, ''), 'base64')
      return decoded.subarray(0, MAX_READ_BYTES).toString('utf8')
    },
  }
}
