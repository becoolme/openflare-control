import { createServer } from 'node:http'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { conciseText, GitHubApiError } from 'openflare-runner-core'

const DEFAULT_CATALOG_DEADLINE_MS = 30_000

/**
 * GitHub catalog endpoint shared with the plane. Each request has one overall
 * deadline slightly below the plane caller's 32 second timeout, and a client
 * disconnect aborts the whole sequential token/repository/branch chain.
 *
 * @param {import('./githubApp.mjs').GitHubAppClient} github
 * @param {string} runnerToken
 * @param {{ logger?: { warn(message: string): void }, deadlineMs?: number }} [options]
 */
export function createCatalogServer(github, runnerToken, options = {}) {
  const deadlineMs = options.deadlineMs ?? DEFAULT_CATALOG_DEADLINE_MS
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1) {
    throw new Error('catalog deadline must be a positive integer number of milliseconds')
  }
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

    const controller = new AbortController()
    let clientDisconnected = false
    let deadlineExceeded = false
    const onClose = () => {
      if (!res.writableEnded) {
        clientDisconnected = true
        controller.abort()
      }
    }
    const deadline = setTimeout(() => {
      deadlineExceeded = true
      controller.abort()
    }, deadlineMs)
    req.once('close', onClose)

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
        res.end(JSON.stringify(await github.listInstallations(page, controller.signal)))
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
      const result = await github.catalog(installation, page, repo, controller.signal)
      res.end(JSON.stringify(result))
    } catch (e) {
      const status =
        e instanceof GitHubApiError && [403, 404, 422, 429].includes(e.status) ? e.status : 502
      if ((status >= 500 || status === 429) && !clientDisconnected) {
        const code = e instanceof GitHubApiError ? e.code : 'CATALOG_INTERNAL_ERROR'
        const httpStatus = e instanceof GitHubApiError ? e.status : 0
        const detail = e instanceof Error ? conciseText(e.message, 200) : 'unknown catalog error'
        const reason = deadlineExceeded ? ' overall-deadline-exceeded' : ''
        options.logger?.warn(
          `github catalog request failed:${reason} status=${httpStatus} response=${status} code=${code} detail=${detail}`
        )
      }
      res.writeHead(status).end('{}')
    } finally {
      clearTimeout(deadline)
      req.off('close', onClose)
    }
  })
}
