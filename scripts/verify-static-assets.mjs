import assert from 'node:assert/strict'
import { activateVersion } from './lib/activate-version.mjs'

/** Exercise directory upload, staged manifest replacement and rollback through real ingress. */
export async function verifyStaticAssets({ api, waitFor, ingress, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  const path = root + '/teams/' + team + '/workers/' + name
  async function data(method, url, body, raw = false) {
    const r = await api(method, url, body, raw)
    assert.ok(
      [200, 201].includes(r.status),
      `${method} ${url} -> ${r.status}: ${JSON.stringify(r.body?.error ?? r.body)}`
    )
    return r.body.data
  }
  await data('POST', root + '/workers', { name, teamId: team })
  const { hostnames } = await data('GET', path)
  const host = hostnames.find((h) => h.kind === 'MANAGED').hostname
  async function directory(release, notFoundHandling) {
    const files = []
    for (const [file, text, mime] of [
      ['/index.html', 'home ' + release, 'text/html'],
      ['/404.html', 'missing ' + release, 'text/html'],
      ['/style.css', 'style ' + release, 'text/css'],
      ['/api/override.txt', 'asset copy', 'text/plain'],
    ]) {
      const bytes = Buffer.from(text)
      const { digest } = await data('POST', path + '/assets/objects', bytes, true)
      files.push({ path: file, sha256: digest, size: bytes.length, mime })
    }
    const { digest } = await data('POST', path + '/assets/manifests', {
      schemaVersion: 1,
      files,
      htmlHandling: 'auto-trailing-slash',
      notFoundHandling,
    })
    return {
      type: 'ASSETS',
      name: 'ASSETS',
      resourceId: digest,
      permissionRead: true,
      permissionWrite: false,
    }
  }
  const modules = [
    {
      name: 'main.js',
      type: 'esModule',
      text: `export default {async fetch(req,env){
    const url=new URL(req.url)
    if (url.pathname.startsWith('/api/read/')) {
      url.pathname=url.pathname.slice('/api/read'.length)
      return env.ASSETS.fetch(new Request(url,req))
    }
    return new Response('worker '+url.pathname)
  }}`,
    },
  ]
  async function applied(revision) {
    await waitFor(
      async () =>
        (await data('GET', root + '/publications/' + revision)).publication.ackStatus === 'APPLIED',
      'asset publication ' + revision,
      180000
    )
  }
  async function serves(url, status, body, options) {
    await waitFor(
      async () => {
        const r = await ingress(host, url, options)
        assert.equal(r.status, status)
        assert.equal(r.body, body)
        return true
      },
      'asset response ' + url + ' ' + status + ' ' + body,
      45000
    )
  }
  const first = await data('POST', path + '/deploy-source', {
    modules,
    compatibilityDate: '2025-04-01',
    bindings: [await directory('one', 'single-page-application')],
    assetsRouting: 'ASSETS_FIRST',
    assetsRunWorkerFirst: ['/api/*'],
  })
  await applied(first.revision)
  await serves('/', 200, 'home one')
  await serves('/style.css', 200, 'style one')
  await serves('/style.css', 200, '', { method: 'HEAD' })
  await serves('/api/override.txt', 200, 'worker /api/override.txt')
  await serves('/api/read/style.css', 200, 'style one')
  await serves('/dashboard/account', 200, 'home one', { headers: { 'sec-fetch-mode': 'navigate' } })
  const candidate = await data('POST', path + '/deploy-source', {
    baseVersionId: first.version.versionId,
    modules,
    bindings: [await directory('two', '404-page')],
    assetsRouting: 'WORKER_FIRST',
    assetsRunWorkerFirst: [],
    activate: false,
    publish: false,
  })
  assert.equal(candidate.revision, null)
  await serves('/style.css', 200, 'style one')
  async function activate(id) {
    await applied((await activateVersion(api, path, id)).revision)
  }
  await activate(candidate.version.versionId)
  await serves('/style.css', 200, 'worker /style.css')
  await serves('/api/read/style.css', 200, 'style two')
  await serves('/api/read/missing.txt', 404, 'missing two')
  await activate(first.version.versionId)
  await serves('/style.css', 200, 'style one')
  await serves('/api/read/style.css', 200, 'style one')
  const mounted = await data('POST', path + '/deploy-source', {
    baseVersionId: first.version.versionId,
    modules,
    assetsBasePath: '/docs/',
    assetsRunWorkerFirst: [],
  })
  await applied(mounted.revision)
  await serves('/docs/style.css', 200, 'style one')
  await serves('/style.css', 200, 'worker /style.css')
}
