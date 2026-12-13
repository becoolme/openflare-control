/**
 * Test doubles for the bind-time GitHub repository check.
 *
 * Route suites create the real admin app, so they inject only the external
 * GitHub boundary here: a valid App key for the JWT exchange and a fetch that
 * answers the token, repository and branch requests.
 */
import { generateKeyPairSync } from 'node:crypto'
import type { CompareFetch } from './compare.js'
import type { GitHubBindingDeps } from './githubBinding.js'

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

export const TEST_GITHUB_PRIVATE_KEY = privateKey as unknown as string

export interface GitHubBindingCall {
  url: string
  method: string
  headers: Record<string, string>
  body: string | null
}

export type GitHubBindingHandler = (call: GitHubBindingCall) => Response | Promise<Response>

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

export const allowGitHubBinding: GitHubBindingHandler = (call) => {
  if (call.url.endsWith('/access_tokens')) return jsonResponse({ token: 'installation-token' })
  // Label-based fork preview approval asks for the sender's permission.
  if (call.url.endsWith('/permission')) {
    return jsonResponse({ permission: 'admin', role_name: 'admin' })
  }
  // A branch payload carries its head commit, like the real GitHub API, so
  // create-from-GitHub can resolve the exact first commit through it.
  if (call.url.includes('/branches/'))
    return jsonResponse({ commit: { sha: '0123456789abcdef0123456789abcdef01234567' } })
  return jsonResponse({})
}

export interface GitHubBindingTestDeps {
  deps: GitHubBindingDeps
  calls: GitHubBindingCall[]
  setHandler(handler?: GitHubBindingHandler): void
}

export function createGitHubBindingTestDeps(
  initial: GitHubBindingHandler = allowGitHubBinding
): GitHubBindingTestDeps {
  let handler = initial
  const calls: GitHubBindingCall[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: GitHubBindingCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? init.body : null,
    }
    calls.push(call)
    return handler(call)
  }) as CompareFetch
  return {
    deps: {
      readSecretReference: () => TEST_GITHUB_PRIVATE_KEY,
      githubApiBaseUrl: 'https://github.test',
      fetchImpl,
    },
    calls,
    setHandler(next: GitHubBindingHandler = allowGitHubBinding) {
      handler = next
    },
  }
}
