#!/usr/bin/env node
/**
 * Test-only GitHub double for the release-matrix framework fixture lane.
 *
 * It answers the two surfaces the build pipeline needs from GitHub:
 *
 *   - the GitHub App REST calls the plane and git-runner make (App identity,
 *     installation lookup, installation tokens, repository and branch reads,
 *     commit statuses, installation repository catalog);
 *   - git smart HTTP (`info/refs` and `git-upload-pack`) for the fixture
 *     repositories baked into the image.
 *
 * The contract suite uses fetch doubles for the same calls. This double exists
 * because the release lane runs the real plane, git-runner and build-runner,
 * so the only honest way to prove a GitHub-sourced app builds without a real
 * GitHub App is to answer the wire protocol they already speak.
 *
 * The service is aliased to api.github.com and github.com on the lane's
 * gitdeploy network, and the lane CA signs a certificate for both names.
 */
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:https'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const PORT = Number(process.env.FIXTURE_GITHUB_PORT ?? 443)
const REPOS_ROOT = process.env.FIXTURE_GITHUB_REPOS_ROOT ?? '/srv/repos'
const OWNER = process.env.FIXTURE_GITHUB_OWNER ?? 'OpenFlare-Test'
const APP_ID = Number(process.env.FIXTURE_GITHUB_APP_ID ?? 424242)
const APP_SLUG = process.env.FIXTURE_GITHUB_APP_SLUG ?? 'openflare-fixture-github'
const INSTALLATION_ID = Number(process.env.FIXTURE_GITHUB_INSTALLATION_ID ?? 98765)
const ACCOUNT_LOGIN = process.env.FIXTURE_GITHUB_ACCOUNT_LOGIN ?? OWNER
const TOKEN = process.env.FIXTURE_GITHUB_TOKEN ?? 'ghs_fixture_installation_token_0123456789'
const TLS_CERT = process.env.FIXTURE_GITHUB_TLS_CERT ?? '/run/fixture-github/tls.crt'
const TLS_KEY = process.env.FIXTURE_GITHUB_TLS_KEY ?? '/run/fixture-github/tls.key'
const MAX_REQUEST_BYTES = 64 * 1024 * 1024

function fail(message) {
  console.error(`fixture-github: ${message}`)
  process.exit(1)
}

if (!/^[0-9]{1,39}$/.test(String(APP_ID))) fail('APP_ID must be numeric')
if (!/^[0-9]{1,39}$/.test(String(INSTALLATION_ID))) fail('INSTALLATION_ID must be numeric')

function loadRepositories() {
  let names
  try {
    names = readdirSync(REPOS_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch (error) {
    fail(`cannot read ${REPOS_ROOT}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const repositories = new Map()
  for (const name of names) {
    const directory = join(REPOS_ROOT, name)
    let sha
    try {
      sha = execFileSync('git', ['-C', directory, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
    } catch (error) {
      fail(`cannot resolve ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!/^[0-9a-f]{40}$/.test(sha)) fail(`${name} did not report a commit sha`)
    repositories.set(name.toLowerCase(), {
      name,
      directory,
      sha,
      owner: OWNER,
      defaultBranch: 'main',
      id: 100000 + repositories.size,
    })
  }
  if (repositories.size === 0) fail(`no fixture repositories under ${REPOS_ROOT}`)
  return repositories
}

const repositories = loadRepositories()

function repositoryFor(owner, name) {
  if (owner.toLowerCase() !== OWNER.toLowerCase()) return null
  return repositories.get(name.toLowerCase()) ?? null
}

function json(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body))
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': bytes.byteLength,
    'cache-control': 'no-store',
  })
  res.end(bytes)
}

function repositoryPayload(repository) {
  return {
    id: repository.id,
    name: repository.name,
    full_name: `${OWNER}/${repository.name}`,
    private: true,
    owner: { login: OWNER, type: 'Organization' },
    default_branch: repository.defaultBranch,
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    req.on('data', (chunk) => {
      bytes += chunk.byteLength
      if (bytes > MAX_REQUEST_BYTES) {
        reject(new Error('request body exceeds the fixture cap'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function handleApi(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/healthz') {
    json(res, 200, { ok: true })
    return true
  }
  if (req.method === 'GET' && pathname === '/app') {
    json(res, 200, {
      id: APP_ID,
      slug: APP_SLUG,
      owner: { login: OWNER, type: 'Organization' },
    })
    return true
  }

  const installation = pathname.match(/^\/app\/installations\/([0-9]{1,39})$/)
  if (req.method === 'GET' && installation) {
    if (Number(installation[1]) !== INSTALLATION_ID) {
      json(res, 404, { message: 'Not Found' })
      return true
    }
    json(res, 200, {
      id: INSTALLATION_ID,
      app_id: APP_ID,
      account: { login: ACCOUNT_LOGIN, type: 'Organization' },
      suspended_at: null,
    })
    return true
  }

  const tokens = pathname.match(/^\/app\/installations\/([0-9]{1,39})\/access_tokens$/)
  if (req.method === 'POST' && tokens) {
    if (Number(tokens[1]) !== INSTALLATION_ID) {
      json(res, 404, { message: 'Not Found' })
      return true
    }
    await readBody(req).catch(() => Buffer.alloc(0))
    json(res, 201, {
      token: TOKEN,
      expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    })
    return true
  }

  if (req.method === 'GET' && pathname === '/installation/repositories') {
    json(res, 200, {
      total_count: repositories.size,
      repositories: [...repositories.values()].map(repositoryPayload),
    })
    return true
  }

  const repository = pathname.match(/^\/repos\/([^/]+)\/([^/]+)$/)
  if (req.method === 'GET' && repository) {
    const found = repositoryFor(
      decodeURIComponent(repository[1]),
      decodeURIComponent(repository[2])
    )
    if (!found) {
      json(res, 404, { message: 'Not Found' })
      return true
    }
    json(res, 200, repositoryPayload(found))
    return true
  }

  const branch = pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/branches\/(.+)$/)
  if (req.method === 'GET' && branch) {
    const found = repositoryFor(decodeURIComponent(branch[1]), decodeURIComponent(branch[2]))
    const wanted = decodeURIComponent(branch[3])
    if (!found || wanted !== found.defaultBranch) {
      json(res, 404, { message: 'Branch not found' })
      return true
    }
    json(res, 200, {
      name: found.defaultBranch,
      commit: { sha: found.sha },
      protected: false,
    })
    return true
  }

  const status = pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/statuses\/([0-9a-f]{40})$/)
  if (req.method === 'POST' && status) {
    const found = repositoryFor(decodeURIComponent(status[1]), decodeURIComponent(status[2]))
    if (!found) {
      json(res, 404, { message: 'Not Found' })
      return true
    }
    await readBody(req).catch(() => Buffer.alloc(0))
    json(res, 201, { id: 1, state: 'pending', sha: status[3] })
    return true
  }

  const contents = pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/contents\/?(.*)$/)
  if (req.method === 'GET' && contents) {
    const found = repositoryFor(decodeURIComponent(contents[1]), decodeURIComponent(contents[2]))
    if (!found) {
      json(res, 404, { message: 'Not Found' })
      return true
    }
    // Detection previews are not exercised by this lane; answer an empty tree
    // instead of letting a stray call look like a network failure.
    json(res, 200, { type: 'tree', tree: [] })
    return true
  }

  return false
}

function pktLine(text) {
  const payload = Buffer.from(text)
  return Buffer.concat([
    Buffer.from((payload.byteLength + 4).toString(16).padStart(4, '0')),
    payload,
  ])
}

function protocolEnvironment(req) {
  const requested = req.headers['git-protocol']
  const version = typeof requested === 'string' ? requested.trim() : ''
  return version === 'version=2' ? { GIT_PROTOCOL: 'version=2' } : {}
}

function runUploadPack(res, repository, args, stdin, env) {
  const child = spawn('git', ['upload-pack', ...args, repository.directory], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  res.writeHead(200, {
    'content-type': args.includes('--advertise-refs')
      ? 'application/x-git-upload-pack-advertisement'
      : 'application/x-git-upload-pack-result',
    'cache-control': 'no-cache, max-age=0, must-revalidate',
  })
  child.stdout.pipe(res)
  child.stderr.on('data', (chunk) => process.stderr.write(`fixture-github: ${chunk}`))
  child.on('error', (error) => {
    console.error(`fixture-github: git upload-pack failed: ${error.message}`)
    res.destroy(error)
  })
  child.on('close', (code) => {
    if (code !== 0) console.error(`fixture-github: git upload-pack exited ${code}`)
  })
  if (stdin) child.stdin.end(stdin)
  else child.stdin.end()
}

async function handleGit(req, res, pathname, search) {
  const match = pathname.match(/^\/([^/]+)\/([^/]+)\.git\/(info\/refs|git-upload-pack)$/)
  if (!match) return false
  const found = repositoryFor(decodeURIComponent(match[1]), decodeURIComponent(match[2]))
  if (!found) {
    json(res, 404, { message: 'Not Found' })
    return true
  }
  if (match[3] === 'info/refs') {
    if (req.method !== 'GET') {
      json(res, 405, { message: 'Method Not Allowed' })
      return true
    }
    const service = search.get('service')
    if (service !== 'git-upload-pack') {
      json(res, 400, { message: 'Only git-upload-pack is served' })
      return true
    }
    const env = protocolEnvironment(req)
    const child = spawn(
      'git',
      ['upload-pack', '--stateless-rpc', '--advertise-refs', found.directory],
      { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    const chunks = []
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.stderr.on('data', (chunk) => process.stderr.write(`fixture-github: ${chunk}`))
    child.on('error', (error) => {
      console.error(`fixture-github: git upload-pack advertise failed: ${error.message}`)
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end('fixture github: advertisement failed')
    })
    child.on('close', (code) => {
      if (code !== 0) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('fixture github: advertisement failed')
        return
      }
      const output = Buffer.concat(chunks)
      // Smart HTTP v0 prefixes the advertisement with the service line; v2
      // starts directly with its capability advertisement.
      const body =
        env.GIT_PROTOCOL === 'version=2'
          ? output
          : Buffer.concat([pktLine('# service=git-upload-pack\n'), Buffer.from('0000'), output])
      res.writeHead(200, {
        'content-type': 'application/x-git-upload-pack-advertisement',
        'content-length': body.byteLength,
        'cache-control': 'no-cache, max-age=0, must-revalidate',
      })
      res.end(body)
    })
    return true
  }
  if (req.method !== 'POST') {
    json(res, 405, { message: 'Method Not Allowed' })
    return true
  }
  const body = await readBody(req)
  runUploadPack(res, found, ['--stateless-rpc'], body, protocolEnvironment(req))
  return true
}

async function handle(req, res) {
  let url
  try {
    url = new URL(req.url ?? '/', 'https://fixture-github')
  } catch {
    json(res, 400, { message: 'Bad Request' })
    return
  }
  let pathname
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    json(res, 400, { message: 'Bad Request' })
    return
  }
  try {
    if (await handleApi(req, res, pathname)) return
    if (await handleGit(req, res, pathname, url.searchParams)) return
    json(res, 404, { message: 'Not Found' })
  } catch (error) {
    console.error(
      `fixture-github: ${req.method} ${pathname} failed: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
    if (!res.headersSent) json(res, 500, { message: 'Internal Server Error' })
    else res.destroy()
  }
}

const server = createServer(
  { cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) },
  (req, res) => {
    void handle(req, res)
  }
)
server.listen(PORT, '0.0.0.0', () => {
  console.log(
    `fixture-github: ${repositories.size} repositories for ${OWNER} listening on :${PORT}`
  )
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0))
  })
}
