/* eslint-disable @typescript-eslint/no-explicit-any -- fake SQL rows in a unit test */
import { generateKeyPairSync } from 'node:crypto'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { OfControlError } from 'openflare-control'
import type { Pool } from 'pg'
import { registerGitDetectionPreview } from './admin/gitDetectionPreview.js'
import type { AdminDeps } from './admin/context.js'
import { GIT_PREVIEW_ROOT_MAX_DEPTH } from './gitProviders/githubContents.js'
import {
  previewGitAppBuild,
  type GitDetectionPreviewDeps,
  type GitDetectionPreviewInput,
} from './gitDetectionPreview.js'

const COMMIT = 'a'.repeat(40)
const ROOT_TREE = 'b'.repeat(40)

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

interface Call {
  method: string
  url: string
}

interface FakePoolOptions {
  installation?: { app_id: string; status: string; private_key_secret_ref: string } | null
  owned?: boolean
  /** Another team binds the installation (the first-team claim). */
  claimedByOther?: boolean
  team?: boolean
}

function fakePool(options: FakePoolOptions = {}): {
  pool: Pick<Pool, 'query'> & { query: (text: string, values?: unknown[]) => Promise<any> }
  queries: string[]
} {
  const queries: string[] = []
  const pool = {
    async query(text: string) {
      queries.push(text)
      if (text.includes('from plane_teams')) {
        return {
          rows: options.team === false ? [] : [{}],
          rowCount: options.team === false ? 0 : 1,
        }
      }
      if (text.includes('from plane_github_installations')) {
        const row = options.installation ?? null
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
      }
      if (text.includes('from plane_git_repositories')) {
        return {
          rows: [
            { own_team: options.owned !== false, other_team: options.claimedByOther === true },
          ],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 0 }
    },
  }
  return { pool: pool as any, queries }
}

function fakeDeps(
  trees: Record<string, unknown[]>,
  files: Record<string, string>,
  calls: Call[]
): GitDetectionPreviewDeps {
  return {
    githubApiBaseUrl: 'https://github.test',
    readSecretReference: () => privateKey,
    now: () => 1_800_000_000_000,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = init?.method ?? 'GET'
      calls.push({ method, url })
      if (url.endsWith('/app/installations/7/access_tokens')) {
        return response({ token: 'installation-token' })
      }
      if (url.includes('/branches/main')) {
        return response({ commit: { sha: COMMIT, commit: { tree: { sha: ROOT_TREE } } } })
      }
      const tree = /\/git\/trees\/([0-9a-f]{40})(\?recursive=1)?$/.exec(url)
      if (tree) {
        const entries = trees[tree[1]!]
        if (!entries) return response({ message: 'Not Found' }, 404)
        return response({ sha: tree[1], tree: entries, truncated: false })
      }
      const contents = /\/contents\/(.+)\?ref=/.exec(url)
      if (contents) {
        const path = decodeURIComponent(contents[1]!)
        const content = files[path]
        if (content === undefined) return response({ message: 'Not Found' }, 404)
        return response({
          type: 'file',
          encoding: 'base64',
          content: Buffer.from(content).toString('base64'),
        })
      }
      return response({ message: 'Not Found' }, 404)
    }) as typeof fetch,
  }
}

function blob(path: string, sha: string) {
  return { path, type: 'blob', sha }
}

const input: GitDetectionPreviewInput = {
  installationId: '7',
  repositoryOwner: 'acme',
  repositoryName: 'site',
  branch: 'main',
  rootDirectory: '.',
}

/** A root directory one segment deeper than the accepted bound. */
const overDeepRoot = Array.from(
  { length: GIT_PREVIEW_ROOT_MAX_DEPTH + 1 },
  (_, index) => `d${index}`
).join('/')

describe('previewGitAppBuild', () => {
  it('reads only allowlisted files and never clones the repository', async () => {
    const calls: Call[] = []
    const { pool } = fakePool({
      installation: {
        app_id: '123',
        status: 'ACTIVE',
        private_key_secret_ref: 'file:/run/secrets/github-app.pem',
      },
    })
    const result = await previewGitAppBuild(
      pool,
      'team-a',
      input,
      fakeDeps(
        {
          [ROOT_TREE]: [
            blob('package.json', '1'.repeat(40)),
            blob('next.config.ts', '2'.repeat(40)),
            blob('src/index.ts', '3'.repeat(40)),
            blob('README.md', '4'.repeat(40)),
            blob('node_modules/evil/package.json', '9'.repeat(40)),
            blob(
              `${Array.from({ length: 13 }, (_, index) => `d${index}`).join('/')}/package.json`,
              '0'.repeat(40)
            ),
          ],
        },
        {
          'package.json': JSON.stringify({ dependencies: { next: '^15.0.0' } }),
          'next.config.ts': 'export default {}',
          'src/index.ts': 'console.log("private source")',
          'README.md': 'private readme',
        },
        calls
      )
    )

    expect(result.plan.ok).toBe(true)
    if (!result.plan.ok) throw new Error('detection failed')
    expect(result.plan.plan.detection?.framework).toBe('next')
    expect(result.plan.plan.strategy).toBe('generated')
    expect(result.dockerfilePresent).toBe(false)
    expect(result.portHint).toBe(3000)
    expect(result.portHintSource).toBe('detection')
    expect(result.commitSha).toBe(COMMIT)

    const contents = calls
      .map((call) => call.url)
      .filter((url) => url.includes('/contents/'))
      .map((url) => decodeURIComponent(url.split('/contents/')[1]!.split('?')[0]!))
      .sort()
    expect(contents).toEqual(['next.config.ts', 'package.json'])
    expect(calls.every((call) => !/git-upload-pack|\.git(?:\/|$)/.test(call.url))).toBe(true)
    expect(calls.some((call) => call.url.includes('src/index.ts'))).toBe(false)
    expect(calls.some((call) => call.url.includes('README.md'))).toBe(false)
    expect(calls.some((call) => call.url.includes('node_modules'))).toBe(false)
    expect(calls.some((call) => call.url.includes('/d12/'))).toBe(false)
  })

  it('derives the port hint from a Dockerfile EXPOSE without detecting a framework', async () => {
    const calls: Call[] = []
    const { pool } = fakePool({
      installation: {
        app_id: '123',
        status: 'ACTIVE',
        private_key_secret_ref: 'file:/run/secrets/github-app.pem',
      },
    })
    const result = await previewGitAppBuild(
      pool,
      'team-a',
      input,
      fakeDeps(
        {
          [ROOT_TREE]: [blob('Dockerfile', '5'.repeat(40)), blob('README.md', '6'.repeat(40))],
        },
        {
          Dockerfile: 'FROM node:22\nEXPOSE 4321\nCMD ["node", "server.js"]',
          'README.md': 'private readme',
        },
        calls
      )
    )

    expect(result.plan.ok).toBe(true)
    if (!result.plan.ok) throw new Error('detection failed')
    expect(result.plan.plan.strategy).toBe('dockerfile')
    expect(result.dockerfilePresent).toBe(true)
    expect(result.portHint).toBe(4321)
    expect(result.portHintSource).toBe('dockerfile')

    const contents = calls
      .map((call) => call.url)
      .filter((url) => url.includes('/contents/'))
      .map((url) => decodeURIComponent(url.split('/contents/')[1]!.split('?')[0]!))
    expect(contents).toEqual(['Dockerfile'])
  })

  it('walks a nested root directory and returns paths relative to it', async () => {
    const calls: Call[] = []
    const { pool } = fakePool({
      installation: {
        app_id: '123',
        status: 'ACTIVE',
        private_key_secret_ref: 'file:/run/secrets/github-app.pem',
      },
    })
    const result = await previewGitAppBuild(
      pool,
      'team-a',
      { ...input, rootDirectory: 'apps/web' },
      fakeDeps(
        {
          [ROOT_TREE]: [{ path: 'apps', type: 'tree', sha: 'c'.repeat(40) }],
          ['c'.repeat(40)]: [{ path: 'web', type: 'tree', sha: 'd'.repeat(40) }],
          ['d'.repeat(40)]: [blob('package.json', '7'.repeat(40))],
        },
        {
          'apps/web/package.json': JSON.stringify({ dependencies: { nuxt: '^3.0.0' } }),
        },
        calls
      )
    )

    expect(result.plan.ok).toBe(true)
    if (!result.plan.ok) throw new Error('detection failed')
    expect(result.plan.plan.detection?.framework).toBe('nuxt')
    expect(calls.some((call) => call.url.includes('/contents/apps/web/package.json'))).toBe(true)
  })

  it('refuses an over-deep root directory before calling GitHub', async () => {
    const calls: Call[] = []
    const { pool } = fakePool({
      installation: {
        app_id: '123',
        status: 'ACTIVE',
        private_key_secret_ref: 'file:/run/secrets/github-app.pem',
      },
    })
    await expect(
      previewGitAppBuild(
        pool,
        'team-a',
        { ...input, rootDirectory: overDeepRoot },
        fakeDeps({}, {}, calls)
      )
    ).rejects.toMatchObject({ status: 400, errorCode: 'OF_GIT_ROOT_DIRECTORY_TOO_DEEP' })
    expect(calls).toEqual([])
  })

  it('refuses an installation the team does not use', async () => {
    const calls: Call[] = []
    const { pool } = fakePool({
      installation: {
        app_id: '123',
        status: 'ACTIVE',
        private_key_secret_ref: 'file:/run/secrets/github-app.pem',
      },
      owned: false,
    })
    await expect(
      previewGitAppBuild(pool, 'team-b', input, fakeDeps({}, {}, calls))
    ).rejects.toMatchObject({ status: 403, errorCode: 'OF_GIT_INSTALLATION_NOT_OWNED' })
    expect(calls).toEqual([])
  })

  it('previews an unclaimed installation only under the usable claim rule', async () => {
    const installation = {
      app_id: '123',
      status: 'ACTIVE',
      private_key_secret_ref: 'file:/run/secrets/github-app.pem',
    }
    const bound: Call[] = []
    await expect(
      previewGitAppBuild(
        fakePool({ installation, owned: false }).pool,
        'team-a',
        input,
        fakeDeps({}, {}, bound),
        'bound'
      )
    ).rejects.toMatchObject({ status: 403, errorCode: 'OF_GIT_INSTALLATION_NOT_OWNED' })
    expect(bound).toEqual([])

    const usable: Call[] = []
    const result = await previewGitAppBuild(
      fakePool({ installation, owned: false }).pool,
      'team-a',
      input,
      fakeDeps(
        { [ROOT_TREE]: [blob('Dockerfile', '5'.repeat(40))] },
        { Dockerfile: 'FROM node:22\nEXPOSE 8080' },
        usable
      ),
      'usable'
    )
    expect(result.plan.ok).toBe(true)
    expect(result.portHint).toBe(8080)
    expect(result.commitSha).toBe(COMMIT)
  })

  it('refuses an installation another team claimed under the usable claim rule', async () => {
    const calls: Call[] = []
    const { pool } = fakePool({
      installation: {
        app_id: '123',
        status: 'ACTIVE',
        private_key_secret_ref: 'file:/run/secrets/github-app.pem',
      },
      owned: false,
      claimedByOther: true,
    })
    await expect(
      previewGitAppBuild(pool, 'team-a', input, fakeDeps({}, {}, calls), 'usable')
    ).rejects.toMatchObject({ status: 403, errorCode: 'OF_GIT_INSTALLATION_NOT_OWNED' })
    expect(calls).toEqual([])
  })

  it('accepts a shared installation the team itself binds under both claim rules', async () => {
    const installation = {
      app_id: '123',
      status: 'ACTIVE',
      private_key_secret_ref: 'file:/run/secrets/github-app.pem',
    }
    for (const claim of ['bound', 'usable'] as const) {
      const result = await previewGitAppBuild(
        fakePool({ installation, owned: true, claimedByOther: true }).pool,
        'team-a',
        input,
        fakeDeps(
          { [ROOT_TREE]: [blob('Dockerfile', '5'.repeat(40))] },
          { Dockerfile: 'FROM node:22\nEXPOSE 8080' },
          []
        ),
        claim
      )
      expect(result.plan.ok, claim).toBe(true)
    }
  })

  it('refuses an inactive installation before reading a tree', async () => {
    const calls: Call[] = []
    const { pool } = fakePool({
      installation: {
        app_id: '123',
        status: 'SUSPENDED',
        private_key_secret_ref: 'file:/run/secrets/github-app.pem',
      },
    })
    await expect(
      previewGitAppBuild(pool, 'team-a', input, fakeDeps({}, {}, calls))
    ).rejects.toMatchObject({ status: 409, errorCode: 'OF_GITHUB_INSTALLATION_INACTIVE' })
    expect(calls).toEqual([])
  })
})

describe('detection preview route', () => {
  function appFor(options: FakePoolOptions, deps: GitDetectionPreviewDeps) {
    const { pool } = fakePool(options)
    const app = new Hono()
    app.onError((error, c) =>
      error instanceof OfControlError
        ? c.json({ error: { code: error.errorCode, message: error.message } }, error.status as 400)
        : c.json({ error: { code: 'INTERNAL_ERROR' } }, 500)
    )
    registerGitDetectionPreview(app, { pool, gitDetection: deps } as unknown as AdminDeps)
    return app
  }

  const path =
    '/api/v1/cells/cell-a/teams/team-a/git-deploy/detection-preview?' +
    new URLSearchParams({
      installationId: '7',
      repositoryOwner: 'acme',
      repositoryName: 'site',
      branch: 'main',
      rootDirectory: '.',
    }).toString()

  it('returns the plan result for an owned installation', async () => {
    const calls: Call[] = []
    const app = appFor(
      {
        installation: {
          app_id: '123',
          status: 'ACTIVE',
          private_key_secret_ref: 'file:/run/secrets/github-app.pem',
        },
      },
      fakeDeps(
        { [ROOT_TREE]: [blob('package.json', '8'.repeat(40))] },
        { 'package.json': JSON.stringify({ dependencies: { astro: '^5.0.0' } }) },
        calls
      )
    )
    const res = await app.request(path)
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.data.plan.ok).toBe(true)
    expect(body.data.plan.plan.detection.framework).toBe('astro')
    expect(body.data.portHint).toBe(4321)
  })

  it('returns 403 for an installation the team does not use', async () => {
    const app = appFor(
      {
        installation: {
          app_id: '123',
          status: 'ACTIVE',
          private_key_secret_ref: 'file:/run/secrets/github-app.pem',
        },
        owned: false,
      },
      fakeDeps({}, {}, [])
    )
    const res = await app.request(path)
    expect(res.status).toBe(403)
    expect(((await res.json()) as any).error.code).toBe('OF_GIT_INSTALLATION_NOT_OWNED')
  })

  it('rejects traversal in the root directory', async () => {
    const app = appFor({}, fakeDeps({}, {}, []))
    const res = await app.request(path.replace('rootDirectory=.', 'rootDirectory=..%2Fsrc'))
    expect(res.status).toBe(400)
  })

  it('rejects an over-deep root directory before any lookup', async () => {
    const calls: Call[] = []
    const app = appFor(
      {
        installation: {
          app_id: '123',
          status: 'ACTIVE',
          private_key_secret_ref: 'file:/run/secrets/github-app.pem',
        },
      },
      fakeDeps({}, {}, calls)
    )
    const res = await app.request(
      path.replace('rootDirectory=.', `rootDirectory=${encodeURIComponent(overDeepRoot)}`)
    )
    expect(res.status).toBe(400)
    expect(calls).toEqual([])
  })
})

describe('app source detection preview route', () => {
  function appFor(options: FakePoolOptions, deps: GitDetectionPreviewDeps) {
    const { pool } = fakePool(options)
    const app = new Hono()
    app.onError((error, c) =>
      error instanceof OfControlError
        ? c.json({ error: { code: error.errorCode, message: error.message } }, error.status as 400)
        : c.json({ error: { code: 'INTERNAL_ERROR' } }, 500)
    )
    registerGitDetectionPreview(app, { pool, gitDetection: deps } as unknown as AdminDeps)
    return app
  }

  const installation = {
    app_id: '123',
    status: 'ACTIVE',
    private_key_secret_ref: 'file:/run/secrets/github-app.pem',
  }
  const path = (installationId = '7', extra: Record<string, string> = {}) =>
    `/api/v1/cells/cell-a/teams/team-a/containers/git-deploy/installations/${installationId}` +
    '/detection-preview?' +
    new URLSearchParams({
      repositoryOwner: 'acme',
      repositoryName: 'site',
      branch: 'main',
      rootDirectory: '.',
      ...extra,
    }).toString()

  it('previews an installation no team has claimed yet', async () => {
    const calls: Call[] = []
    const app = appFor(
      { installation, owned: false },
      fakeDeps(
        { [ROOT_TREE]: [blob('package.json', '8'.repeat(40))] },
        { 'package.json': JSON.stringify({ dependencies: { astro: '^5.0.0' } }) },
        calls
      )
    )
    const res = await app.request(path())
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = (await res.json()) as any
    expect(body.data.plan.ok).toBe(true)
    expect(body.data.plan.plan.detection.framework).toBe('astro')
    expect(body.data.commitSha).toBe(COMMIT)
  })

  it('refuses an installation another team claimed before calling GitHub', async () => {
    const calls: Call[] = []
    const app = appFor(
      { installation, owned: false, claimedByOther: true },
      fakeDeps({}, {}, calls)
    )
    const res = await app.request(path())
    expect(res.status).toBe(403)
    expect(((await res.json()) as any).error.code).toBe('OF_GIT_INSTALLATION_NOT_OWNED')
    expect(calls).toEqual([])
  })

  it('reports unknown and inactive installations', async () => {
    const unknown = await appFor({ installation: null }, fakeDeps({}, {}, [])).request(path())
    expect(unknown.status).toBe(404)
    expect(((await unknown.json()) as any).error.code).toBe('OF_GITHUB_INSTALLATION_NOT_FOUND')
    const inactive = await appFor(
      { installation: { ...installation, status: 'SUSPENDED' } },
      fakeDeps({}, {}, [])
    ).request(path())
    expect(inactive.status).toBe(409)
    expect(((await inactive.json()) as any).error.code).toBe('OF_GITHUB_INSTALLATION_INACTIVE')
  })

  it('validates the path installation id and the strict query', async () => {
    const app = appFor({ installation }, fakeDeps({}, {}, []))
    expect((await app.request(path('abc'))).status).toBe(400)
    expect((await app.request(path('7', { rootDirectory: '../src' }))).status).toBe(400)
    // The installation is a path parameter; a query copy is an unknown key.
    expect((await app.request(path('7', { installationId: '7' }))).status).toBe(400)
    expect((await app.request(path('7', { repositoryOwner: '-bad' }))).status).toBe(400)
  })

  it('returns 404 for an unknown team before reading the installation', async () => {
    const res = await appFor({ installation, team: false }, fakeDeps({}, {}, [])).request(path())
    expect(res.status).toBe(404)
    expect(((await res.json()) as any).error.code).toBe('OF_TEAM_NOT_FOUND')
  })
})
