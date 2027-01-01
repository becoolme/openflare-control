import { generateKeyPairSync } from 'node:crypto'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { GitHubAppClient } from '../../git-runner/lib/githubApp.mjs'
import { createCatalogServer } from '../../git-runner/lib/catalogServer.mjs'

/** Exercise the real catalog transport and GitHub client with only GitHub's REST responses substituted. */
export async function gitCatalogFixture() {
  const gitRunnerToken = 'browser-fixture-runner-token-for-catalog-only'
  const sha = 'c'.repeat(40)
  const repo = { id: 97, owner: { login: 'octo' }, name: 'import-me', default_branch: 'trunk' }
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const github = new GitHubAppClient({
    privateKey,
    appId: '123456',
    fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const auth = new Headers(init?.headers).get('authorization')
      if (
        url.pathname === '/app/installations' &&
        init?.method === 'GET' &&
        auth?.startsWith('Bearer eyJ')
      ) {
        return Response.json([
          {
            id: 771133,
            app_id: 123456,
            account: { type: 'Organization', login: 'octo' },
            suspended_at: null,
          },
        ])
      }
      if (
        url.pathname === '/app/installations/771133/access_tokens' &&
        init?.method === 'POST' &&
        auth?.startsWith('Bearer eyJ')
      ) {
        const body = JSON.parse(String(init.body))
        if (body.permissions?.metadata === 'read')
          return Response.json({ token: 'fixture-list-only' })
        if (body.permissions?.contents === 'read' && JSON.stringify(body.repository_ids) === '[97]')
          return Response.json({ token: 'fixture-only-repo-97' })
      }
      if (url.pathname.endsWith('/access_tokens')) return new Response(null, { status: 403 })
      if (init?.method !== 'GET' || init.body != null) return new Response(null, { status: 405 })
      const second = url.searchParams.get('page') === '2'
      const next = { headers: { link: '<https://api.github.com/unused>; rel="next"' } }
      if (url.pathname === '/installation/repositories' && auth === 'Bearer fixture-list-only') {
        return second
          ? Response.json({ repositories: [repo] })
          : Response.json({ repositories: [{ ...repo, id: 54, name: 'other' }] }, next)
      }
      if (auth === 'Bearer fixture-only-repo-97') {
        if (url.pathname === '/installation/repositories')
          return Response.json({ repositories: [repo] })
        if (url.pathname === '/repos/octo/import-me/branches') {
          return second
            ? Response.json([{ name: 'release/v2', commit: { sha } }])
            : Response.json([{ name: 'trunk', commit: { sha: 'd'.repeat(40) } }], next)
        }
      }
      return new Response(null, { status: 403 })
    },
  })
  const server: Server = createCatalogServer(github, gitRunnerToken)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    config: {
      gitRunnerToken,
      gitCatalogUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/catalog',
    },
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
    sha,
  }
}
