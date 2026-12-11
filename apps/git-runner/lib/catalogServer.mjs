import { createServer } from 'node:http'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { GitHubApiError } from 'openflare-runner-core'

/** @param {import('./githubApp.mjs').GitHubAppClient} github @param {string} runnerToken */
export function createCatalogServer(github, runnerToken) {
  const digest = createHmac('sha256', runnerToken).update('openflare/git-catalog/v1').digest('hex')
  const expected = Buffer.from('Bearer ' + digest)
  return createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-type', 'application/json')
    const supplied = Buffer.from(req.headers.authorization ?? '')
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.writeHead(401).end('{}')
      return
    }
    try {
      const url = new URL(req.url ?? '/', 'http://runner')
      if (req.method !== 'GET' || url.pathname !== '/catalog') {
        res.writeHead(404).end('{}')
        return
      }
      const installation = url.searchParams.get('installationId') ?? ''
      const page = Number(url.searchParams.get('page') ?? 1)
      const id = url.searchParams.get('repositoryId')
      const repo = id === null ? null : Number(id)
      if (!Number.isSafeInteger(page) || page < 1) {
        res.writeHead(400).end('{}')
        return
      }
      if (url.searchParams.get('scope') === 'installations') {
        res.end(JSON.stringify(await github.listInstallations(page)))
        return
      }
      if (url.searchParams.get('scope') === 'app') {
        res.end(JSON.stringify(await github.appInfo()))
        return
      }
      if (url.searchParams.get('scope') === 'installation') {
        const installationId = url.searchParams.get('installationId') ?? ''
        if (!/^[0-9]{1,39}$/.test(installationId)) {
          res.writeHead(400).end('{}')
          return
        }
        res.end(JSON.stringify(await github.installation(installationId)))
        return
      }
      if (url.searchParams.get('appId') !== github.appId) {
        res.writeHead(404).end('{}')
        return
      }
      if (
        !/^[0-9]{1,39}$/.test(installation) ||
        (repo !== null && (!Number.isSafeInteger(repo) || repo < 1))
      ) {
        res.writeHead(400).end('{}')
        return
      }
      const result = await github.catalog(installation, page, repo)
      res.end(JSON.stringify(result))
    } catch (e) {
      const status =
        e instanceof GitHubApiError && [403, 404, 422, 429].includes(e.status) ? e.status : 502
      res.writeHead(status).end('{}')
    }
  })
}
