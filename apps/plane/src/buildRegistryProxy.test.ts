import {
  createServer,
  globalAgent,
  request,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildRegistryCredential } from './buildRegistryCredentials.js'
import { teamStorageUsage } from './buildRegistryQuota.js'
import {
  createBuildRegistryServer,
  listenBuildRegistryServers,
  loadBuildRegistryConfig,
  type BuildRegistryProxyConfig,
} from './buildRegistryProxy.js'

const SECRET = 'build-registry-credential-secret-for-tests-0123456789'
const pullA = buildRegistryCredential(SECRET, { purpose: 'pull', teamId: 'team-a', revision: 1 })
const pushA = buildRegistryCredential(SECRET, { purpose: 'push', teamId: 'team-a', revision: 1 })
const pullB = buildRegistryCredential(SECRET, { purpose: 'pull', teamId: 'team-b', revision: 1 })
const pushB = buildRegistryCredential(SECRET, { purpose: 'push', teamId: 'team-b', revision: 1 })
const pushC = buildRegistryCredential(SECRET, { purpose: 'push', teamId: 'team-c', revision: 1 })
const pushD = buildRegistryCredential(SECRET, { purpose: 'push', teamId: 'team-d', revision: 1 })
const pushE = buildRegistryCredential(SECRET, { purpose: 'push', teamId: 'team-e', revision: 1 })

const currentRevisions = new Map<string, number | Error>()
let pendingRevision: Promise<number> | null = null
let onRevisionLookup: (() => void) | null = null
const currentRevisionForTeam = async (teamId: string): Promise<number> => {
  onRevisionLookup?.()
  if (pendingRevision) return pendingRevision
  const revision = currentRevisions.get(teamId) ?? 1
  if (revision instanceof Error) throw revision
  return revision
}

const basic = (credential: { username: string; password: string }): string =>
  `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString('base64')}`

const sha256 = async (data: Buffer): Promise<string> => {
  const { createHash } = await import('node:crypto')
  return `sha256:${createHash('sha256').update(data).digest('hex')}`
}

function writeLinkedBlob(
  storageDir: string,
  repository: string,
  digest: string,
  bytes: number
): void {
  const hex = digest.slice('sha256:'.length)
  const blobDir = join(
    storageDir,
    'docker',
    'registry',
    'v2',
    'blobs',
    'sha256',
    hex.slice(0, 2),
    hex
  )
  mkdirSync(blobDir, { recursive: true })
  writeFileSync(join(blobDir, 'data'), Buffer.alloc(bytes))
  const linkDir = join(
    storageDir,
    'docker',
    'registry',
    'v2',
    'repositories',
    repository,
    '_layers',
    'sha256',
    hex
  )
  mkdirSync(linkDir, { recursive: true })
  writeFileSync(join(linkDir, 'link'), `${digest}\n`)
}

/**
 * Minimal Distribution-shaped stub upstream. It writes blobs and manifest
 * link files into the same storage layout the real registry uses, so the
 * shim's quota scan sees exactly what it would see in production. It also
 * records whether any proxied request leaked a client Authorization header.
 */
function createStubUpstream(storageDir: string) {
  const manifests = new Map<string, Buffer>()
  const blobs = new Map<string, Buffer>()
  const state = { sawAuthorization: false, requests: [] as string[] }

  const link = (repository: string, digest: string) => {
    const hex = digest.slice('sha256:'.length)
    const dir = join(
      storageDir,
      'docker',
      'registry',
      'v2',
      'repositories',
      repository,
      '_layers',
      'sha256',
      hex
    )
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'link'), `${digest}\n`)
  }
  const storeBlob = (digest: string, data: Buffer) => {
    blobs.set(digest, data)
    const hex = digest.slice('sha256:'.length)
    const dir = join(
      storageDir,
      'docker',
      'registry',
      'v2',
      'blobs',
      'sha256',
      hex.slice(0, 2),
      hex
    )
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'data'), data)
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization) state.sawAuthorization = true
    const url = new URL(req.url ?? '/', 'http://upstream.invalid')
    state.requests.push(`${req.method} ${url.pathname}`)
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      const payload = Buffer.from(JSON.stringify(body))
      res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': String(payload.length),
        ...headers,
      })
      res.end(payload)
    }
    const readBody = async (): Promise<Buffer | null> => {
      const chunks: Buffer[] = []
      try {
        for await (const chunk of req) chunks.push(chunk as Buffer)
      } catch {
        // ignore: the shim cut this request off (upload quota); nothing to store
        return null
      }
      return Buffer.concat(chunks)
    }

    if (url.pathname === '/v2/' || url.pathname === '/v2') {
      json(200, {})
      return
    }
    const route = /^\/v2\/(.+?)\/(blobs|manifests)(?:\/(.*))?$/.exec(url.pathname)
    if (!route) {
      json(404, { errors: [{ code: 'UNSUPPORTED', message: 'unknown' }] })
      return
    }
    const [, repository, resource, rest] = route as unknown as [
      string,
      string,
      string,
      string | undefined,
    ]

    if (resource === 'blobs' && req.method === 'POST' && rest === 'uploads/') {
      const location = `http://${req.headers.host}/v2/${repository}/blobs/uploads/upload-1`
      res.writeHead(202, { location, 'docker-upload-uuid': 'upload-1' })
      res.end()
      return
    }
    if (resource === 'blobs' && req.method === 'PUT' && rest?.startsWith('uploads/')) {
      const digest = url.searchParams.get('digest') ?? ''
      const body = await readBody()
      if (body === null) return
      storeBlob(digest, body)
      // Like Distribution, a committed upload is linked into the repository
      // immediately, before any manifest references it.
      link(repository, digest)
      json(201, {}, { 'docker-content-digest': digest })
      return
    }
    if (resource === 'blobs' && req.method === 'GET' && rest) {
      const data = blobs.get(rest)
      if (!data) {
        json(404, { errors: [{ code: 'BLOB_UNKNOWN', message: 'blob unknown' }] })
        return
      }
      res.writeHead(200, { 'content-length': String(data.length), 'docker-content-digest': rest })
      res.end(data)
      return
    }
    if (resource === 'manifests' && req.method === 'PUT' && rest) {
      const body = await readBody()
      if (body === null) return
      const parsed = JSON.parse(body.toString('utf8')) as {
        config?: { digest?: string }
        layers?: { digest?: string }[]
      }
      for (const entry of [parsed.config, ...(parsed.layers ?? [])]) {
        if (entry?.digest) link(repository, entry.digest)
      }
      const digest = await sha256(body)
      manifests.set(`${repository}:${rest}`, body)
      manifests.set(`${repository}@${digest}`, body)
      json(201, {}, { 'docker-content-digest': digest })
      return
    }
    if (resource === 'manifests' && req.method === 'GET' && rest) {
      const body = manifests.get(`${repository}:${rest}`) ?? manifests.get(`${repository}@${rest}`)
      if (!body) {
        json(404, { errors: [{ code: 'MANIFEST_UNKNOWN', message: 'manifest unknown' }] })
        return
      }
      res.writeHead(200, {
        'content-type': 'application/vnd.oci.image.manifest.v1+json',
        'content-length': String(body.length),
        'docker-content-digest': await sha256(body),
      })
      res.end(body)
      return
    }
    json(405, { errors: [{ code: 'UNSUPPORTED', message: 'method not allowed' }] })
  })

  return { server, state, manifests, blobs }
}

describe('build registry auth shim', () => {
  let storageDir: string
  let upstream: ReturnType<typeof createStubUpstream>
  let upstreamBase: string
  let shimBase: string
  const servers: ReturnType<typeof createServer>[] = []

  const listen = async (server: {
    listen: (port: number, host: string, cb: () => void) => void
  }): Promise<string> => {
    servers.push(server as never)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = (server as unknown as { address: () => AddressInfo }).address()
    return `http://127.0.0.1:${address.port}`
  }

  const freePort = async (): Promise<number> => {
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const port = (probe.address() as AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    return port
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'build-registry-shim-'))
    upstream = createStubUpstream(storageDir)
    upstreamBase = await listen(upstream.server)
    const config: BuildRegistryProxyConfig = {
      upstreamUrl: upstreamBase,
      credentialSecret: SECRET,
      serviceName: 'build-registry',
      hostname: '',
      storageDir,
      // First manifest declares 74 bytes; a second new layer must not fit.
      teamStorageQuotaBytes: 150,
      tokenTtlSeconds: 600,
      tls: null,
      currentRevisionForTeam,
    }
    shimBase = await listen(createBuildRegistryServer(config) as never)
  })

  afterAll(async () => {
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    rmSync(storageDir, { recursive: true, force: true })
  })

  const pushBlob = async (
    repository: string,
    data: Buffer,
    credential: { username: string; password: string }
  ): Promise<string> => {
    const digest = await sha256(data)
    const started = await fetch(`${shimBase}/v2/${repository}/blobs/uploads/`, {
      method: 'POST',
      headers: { authorization: basic(credential) },
    })
    expect(started.status, 'blob upload start').toBe(202)
    const location = started.headers.get('location') ?? ''
    expect(location.startsWith(shimBase), `location rewritten to shim: ${location}`).toBe(true)
    const put = await fetch(`${location}?digest=${encodeURIComponent(digest)}`, {
      method: 'PUT',
      body: new Uint8Array(data),
      headers: { authorization: basic(credential) },
    })
    expect(put.status, 'blob upload put').toBe(201)
    return digest
  }

  const pushManifest = async (
    repository: string,
    tag: string,
    manifest: unknown,
    credential: { username: string; password: string }
  ): Promise<Response> =>
    fetch(`${shimBase}/v2/${repository}/manifests/${tag}`, {
      method: 'PUT',
      body: JSON.stringify(manifest),
      headers: {
        authorization: basic(credential),
        'content-type': 'application/vnd.oci.image.manifest.v1+json',
      },
    })

  it('challenges unauthenticated clients with the Bearer token flow', async () => {
    const res = await fetch(`${shimBase}/v2/`)
    expect(res.status).toBe(401)
    const challengeHeader = res.headers.get('www-authenticate') ?? ''
    expect(challengeHeader).toContain('Bearer realm="')
    expect(challengeHeader).toContain('/token"')
    expect(challengeHeader).toContain('service="build-registry"')
  })

  it('serves every configured listener with one shared token signer', async () => {
    const firstPort = await freePort()
    let secondPort = await freePort()
    while (secondPort === firstPort) secondPort = await freePort()
    const config: BuildRegistryProxyConfig = {
      upstreamUrl: upstreamBase,
      credentialSecret: SECRET,
      serviceName: 'build-registry',
      hostname: '',
      storageDir,
      teamStorageQuotaBytes: 0,
      tokenTtlSeconds: 600,
      tls: null,
      currentRevisionForTeam,
    }
    const multiServers = await listenBuildRegistryServers(config, '127.0.0.1', [
      firstPort,
      secondPort,
    ])
    try {
      const firstBase = `http://127.0.0.1:${firstPort}`
      const secondBase = `http://127.0.0.1:${secondPort}`

      const tokenRes = await fetch(
        `${firstBase}/token?service=build-registry&scope=repository:team-a/api:pull`,
        { headers: { authorization: basic(pullA) } }
      )
      expect(tokenRes.status).toBe(200)
      const { token } = (await tokenRes.json()) as { token: string }
      const res = await fetch(`${secondBase}/v2/team-a/api/manifests/latest`, {
        method: 'PUT',
        body: '{}',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/vnd.oci.image.manifest.v1+json',
        },
      })
      expect(res.status).toBe(403)
    } finally {
      for (const server of multiServers) {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }
  })

  it('closes every listener when a later port cannot bind', async () => {
    const blocker = createServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const blockedPort = (blocker.address() as AddressInfo).port
    const firstPort = await freePort()
    const config: BuildRegistryProxyConfig = {
      upstreamUrl: upstreamBase,
      credentialSecret: SECRET,
      serviceName: 'build-registry',
      hostname: '',
      storageDir,
      teamStorageQuotaBytes: 0,
      tokenTtlSeconds: 600,
      tls: null,
      currentRevisionForTeam,
    }

    try {
      const failure = await listenBuildRegistryServers(config, '127.0.0.1', [
        firstPort,
        blockedPort,
      ]).then(
        () => null,
        (error: unknown) => error
      )
      expect((failure as { code?: string } | null)?.code).toBe('EADDRINUSE')
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }

    const probe = createServer()
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(firstPort, '127.0.0.1', resolve)
    })
    await new Promise<void>((resolve) => probe.close(() => resolve()))
  })

  it('rejects a wrong password', async () => {
    const res = await fetch(`${shimBase}/v2/`, {
      headers: { authorization: basic({ username: pullA.username, password: 'wrong-password' }) },
    })
    expect(res.status).toBe(401)
  })

  it('rejects retired pull and push revisions after a team rotation', async () => {
    const pullA2 = buildRegistryCredential(SECRET, {
      purpose: 'pull',
      teamId: 'team-a',
      revision: 2,
    })
    const pushA2 = buildRegistryCredential(SECRET, {
      purpose: 'push',
      teamId: 'team-a',
      revision: 2,
    })

    const preRotationTokenRes = await fetch(
      `${shimBase}/token?service=build-registry&scope=repository:team-a/api:pull`,
      { headers: { authorization: basic(pullA) } }
    )
    expect(preRotationTokenRes.status).toBe(200)
    const { token: preRotationToken } = (await preRotationTokenRes.json()) as { token: string }

    currentRevisions.set('team-a', 2)
    try {
      for (const retired of [pullA, pushA]) {
        const res = await fetch(
          `${shimBase}/token?service=build-registry&scope=${encodeURIComponent('repository:team-a/api:pull,push,delete')}`,
          { headers: { authorization: basic(retired) } }
        )
        expect(res.status, `retired ${retired.username}`).toBe(401)
      }

      const retiredBasic = await fetch(`${shimBase}/v2/`, {
        headers: { authorization: basic(pushA) },
      })
      expect(retiredBasic.status).toBe(401)

      const retiredBearer = await fetch(`${shimBase}/v2/`, {
        headers: { authorization: `Bearer ${preRotationToken}` },
      })
      expect(retiredBearer.status).toBe(401)

      const retiredGrant = await fetch(`${shimBase}/token`, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'password',
          service: 'build-registry',
          scope: 'repository:team-a/api:pull',
          username: pullA.username,
          password: pullA.password,
        }),
      })
      expect(retiredGrant.status).toBe(401)

      const futureRevision = buildRegistryCredential(SECRET, {
        purpose: 'pull',
        teamId: 'team-a',
        revision: 3,
      })
      const future = await fetch(
        `${shimBase}/token?service=build-registry&scope=repository:team-a/api:pull`,
        { headers: { authorization: basic(futureRevision) } }
      )
      expect(future.status).toBe(401)

      const currentPull = await fetch(
        `${shimBase}/token?service=build-registry&scope=repository:team-a/api:pull`,
        { headers: { authorization: basic(pullA2) } }
      )
      expect(currentPull.status).toBe(200)

      const currentGrant = await fetch(`${shimBase}/token`, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'password',
          service: 'build-registry',
          scope: 'repository:team-a/api:pull',
          username: pullA2.username,
          password: pullA2.password,
        }),
      })
      expect(currentGrant.status).toBe(200)

      const currentPush = await fetch(
        `${shimBase}/token?service=build-registry&scope=${encodeURIComponent('repository:team-a/api:pull,push,delete')}`,
        { headers: { authorization: basic(pushA2) } }
      )
      expect(currentPush.status).toBe(200)

      const otherTeam = await fetch(
        `${shimBase}/token?service=build-registry&scope=repository:team-b/api:pull`,
        { headers: { authorization: basic(pullB) } }
      )
      expect(otherTeam.status).toBe(200)
    } finally {
      currentRevisions.delete('team-a')
    }
  })

  it('fails closed with a retryable error when the current revision cannot be established', async () => {
    for (const failure of [0, new Error('plane unreachable')] as const) {
      currentRevisions.set('team-a', failure)
      try {
        const res = await fetch(
          `${shimBase}/token?service=build-registry&scope=repository:team-a/api:pull`,
          { headers: { authorization: basic(pullA) } }
        )
        expect(res.status, `revision state ${String(failure)}`).toBe(503)
        expect(res.headers.get('retry-after')).toBe('1')
      } finally {
        currentRevisions.delete('team-a')
      }
    }
  })

  it('pushes and pulls within the credential team', async () => {
    const configData = Buffer.alloc(10, 1)
    const layerData = Buffer.alloc(64, 2)
    const configDigest = await pushBlob('team-a/api', configData, pushA)
    const layerDigest = await pushBlob('team-a/api', layerData, pushA)
    const manifest = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: {
        mediaType: 'application/vnd.oci.image.config.v1+json',
        digest: configDigest,
        size: configData.length,
      },
      layers: [
        {
          mediaType: 'application/vnd.oci.image.layer.v1.tar',
          digest: layerDigest,
          size: layerData.length,
        },
      ],
    }
    const pushed = await pushManifest('team-a/api', 'latest', manifest, pushA)
    expect(pushed.status).toBe(201)

    const pulled = await fetch(`${shimBase}/v2/team-a/api/manifests/latest`, {
      headers: { authorization: basic(pullA) },
    })
    expect(pulled.status).toBe(200)
    expect(await pulled.json()).toEqual(manifest)

    const blob = await fetch(`${shimBase}/v2/team-a/api/blobs/${layerDigest}`, {
      headers: { authorization: basic(pullA) },
    })
    expect(blob.status).toBe(200)
    expect(Buffer.from(await blob.arrayBuffer()).equals(layerData)).toBe(true)
  })

  it('issues scoped bearer tokens that authorize same-team pulls', async () => {
    const tokenRes = await fetch(
      `${shimBase}/token?service=build-registry&scope=repository:team-a/api:pull`,
      { headers: { authorization: basic(pullA) } }
    )
    expect(tokenRes.status).toBe(200)
    const { token } = (await tokenRes.json()) as { token: string }
    expect(token.split('.')).toHaveLength(3)

    const pulled = await fetch(`${shimBase}/v2/team-a/api/manifests/latest`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(pulled.status).toBe(200)

    // The pull-scoped token does not authorize a push.
    const denied = await pushManifest(
      'team-a/api',
      'latest',
      { schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', layers: [] },
      pullA
    )
    expect(denied.status).toBe(403)
    const deniedWithToken = await fetch(`${shimBase}/v2/team-a/api/manifests/latest`, {
      method: 'PUT',
      body: '{}',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/vnd.oci.image.manifest.v1+json',
      },
    })
    expect(deniedWithToken.status).toBe(403)
  })

  it('refuses cross-team push and pull', async () => {
    const foreign = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { digest: `sha256:${'e'.repeat(64)}`, size: 1 },
      layers: [],
    }
    const crossPush = await pushManifest('team-b/api', 'latest', foreign, pushA)
    expect(crossPush.status).toBe(403)

    const crossPull = await fetch(`${shimBase}/v2/team-a/api/manifests/latest`, {
      headers: { authorization: basic(pullB) },
    })
    expect(crossPull.status).toBe(403)

    // The refused cross-team push never reached the upstream registry.
    const teamBView = await fetch(`${shimBase}/v2/team-b/api/manifests/latest`, {
      headers: { authorization: basic(pullB) },
    })
    expect(teamBView.status).toBe(404)
  })

  it('issues tokens for the form-encoded POST flow real clients use', async () => {
    const form = new URLSearchParams({
      service: 'build-registry',
      scope: 'repository:team-a/api:pull',
    })
    const tokenRes = await fetch(`${shimBase}/token`, {
      method: 'POST',
      body: form,
      headers: { authorization: basic(pullA) },
    })
    expect(tokenRes.status).toBe(200)
    const { token } = (await tokenRes.json()) as { token: string }
    const pulled = await fetch(`${shimBase}/v2/team-a/api/manifests/latest`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(pulled.status).toBe(200)

    // The password-grant form (credentials in fields, no Basic header) is
    // verified through the same credential check.
    const grant = new URLSearchParams({
      grant_type: 'password',
      service: 'build-registry',
      scope: 'repository:team-a/api:pull',
      username: pullA.username,
      password: pullA.password,
    })
    const grantRes = await fetch(`${shimBase}/token`, { method: 'POST', body: grant })
    expect(grantRes.status).toBe(200)

    const unauthenticated = await fetch(`${shimBase}/token`, {
      method: 'POST',
      body: new URLSearchParams({ service: 'build-registry' }),
    })
    expect(unauthenticated.status).toBe(401)

    const refreshGrant = await fetch(`${shimBase}/token`, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'x' }),
      headers: { authorization: basic(pullA) },
    })
    expect(refreshGrant.status).toBe(400)

    const plainBody = await fetch(`${shimBase}/token`, {
      method: 'POST',
      body: 'service=build-registry',
      headers: { authorization: basic(pullA), 'content-type': 'text/plain' },
    })
    expect(plainBody.status).toBe(400)

    const crossTeam = await fetch(`${shimBase}/token`, {
      method: 'POST',
      body: new URLSearchParams({
        service: 'build-registry',
        scope: 'repository:team-b/api:pull',
      }),
      headers: { authorization: basic(pullA) },
    })
    expect(crossTeam.status).toBe(403)
  })

  it('refuses cross-team token scopes', async () => {
    const res = await fetch(
      `${shimBase}/token?service=build-registry&scope=${encodeURIComponent('repository:team-b/api:pull,push')}`,
      { headers: { authorization: basic(pushA) } }
    )
    expect(res.status).toBe(403)
  })

  it('refuses catalog enumeration for every credential', async () => {
    const res = await fetch(`${shimBase}/v2/_catalog`, {
      headers: { authorization: basic(pushB) },
    })
    expect(res.status).toBe(403)
  })

  it('refuses cross-team blob mounts', async () => {
    const digest = `sha256:${'d'.repeat(64)}`
    const crossTeam = await fetch(
      `${shimBase}/v2/team-a/api/blobs/uploads/?mount=${digest}&from=${encodeURIComponent('team-b/api')}`,
      { method: 'POST', headers: { authorization: basic(pushA) } }
    )
    expect(crossTeam.status).toBe(403)
    // A same-team mount source is the normal cross-repository optimization.
    const sameTeam = await fetch(
      `${shimBase}/v2/team-a/api/blobs/uploads/?mount=${digest}&from=${encodeURIComponent('team-a/web')}`,
      { method: 'POST', headers: { authorization: basic(pushA) } }
    )
    expect(sameTeam.status).toBe(202)
  })

  it('enforces the per-team storage quota at manifest commit', async () => {
    // 74 bytes are already linked; this 70-byte layer still fits the upload
    // allowance, but the manifest also declares an unlinked 10-byte config.
    const layerData = Buffer.alloc(70, 3)
    const layerDigest = await pushBlob('team-a/api', layerData, pushA)
    const manifest = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { digest: `sha256:${'a'.repeat(64)}`, size: 10 },
      layers: [{ digest: layerDigest, size: layerData.length }],
    }
    const res = await pushManifest('team-a/api', 'v2', manifest, pushA)
    expect(res.status).toBe(507)
    const body = (await res.json()) as { errors: { message: string }[] }
    expect(body.errors[0]?.message).toContain('storage quota exceeded for team team-a')
  })

  it('refuses blob uploads larger than the remaining team quota before they reach storage', async () => {
    const before = upstream.state.requests.length
    const res = await fetch(
      `${shimBase}/v2/team-a/api/blobs/uploads/upload-1?digest=${encodeURIComponent(`sha256:${'e'.repeat(64)}`)}`,
      {
        method: 'PUT',
        body: new Uint8Array(Buffer.alloc(50, 4)),
        headers: { authorization: basic(pushA) },
      }
    )
    expect(res.status).toBe(507)
    expect(upstream.state.requests.length).toBe(before)
  })

  it('invalidates cached usage when a blob upload commits', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      const startUpload = async (): Promise<string> => {
        const started = await fetch(`${shimBase}/v2/team-c/api/blobs/uploads/`, {
          method: 'POST',
          headers: { authorization: basic(pushC) },
        })
        expect(started.status).toBe(202)
        return started.headers.get('location') ?? ''
      }
      const firstLocation = await startUpload()
      const secondLocation = await startUpload()

      const firstData = Buffer.alloc(100, 6)
      const firstDigest = await sha256(firstData)
      const firstPut = await fetch(`${firstLocation}?digest=${encodeURIComponent(firstDigest)}`, {
        method: 'PUT',
        body: new Uint8Array(firstData),
        headers: { authorization: basic(pushC) },
      })
      expect(firstPut.status).toBe(201)

      const oversized = Buffer.alloc(60, 7)
      const oversizedDigest = await sha256(oversized)
      const secondPut = await fetch(
        `${secondLocation}?digest=${encodeURIComponent(oversizedDigest)}`,
        {
          method: 'PUT',
          body: new Uint8Array(oversized),
          headers: { authorization: basic(pushC) },
        }
      )
      expect(secondPut.status).toBe(507)
    } finally {
      vi.useRealTimers()
    }
  })

  it('invalidates cached usage when a manifest commits', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      expect((await teamStorageUsage(storageDir, 'team-d')).bytes).toBe(0)
      writeLinkedBlob(storageDir, 'team-d/api', `sha256:${'9'.repeat(64)}`, 100)
      expect((await teamStorageUsage(storageDir, 'team-d')).bytes).toBe(0)

      const pushed = await pushManifest(
        'team-d/api',
        'cache-invalidation',
        {
          schemaVersion: 2,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          layers: [],
        },
        pushD
      )
      expect(pushed.status).toBe(201)
      expect((await teamStorageUsage(storageDir, 'team-d')).bytes).toBe(100)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not open an upstream request for a client that left during the checks', async () => {
    let release!: (revision: number) => void
    let lookupStarted!: () => void
    const started = new Promise<void>((resolve) => (lookupStarted = resolve))
    pendingRevision = new Promise<number>((resolve) => (release = resolve))
    onRevisionLookup = lookupStarted
    // Sockets the shim holds for upstream requests that have not finished.
    const upstreamPort = new URL(upstreamBase).port
    const held = (): number =>
      Object.entries(globalAgent.sockets)
        .filter(([name]) => name.split(':')[1] === upstreamPort)
        .reduce((count, [, sockets]) => count + (sockets?.length ?? 0), 0)
    expect(held()).toBe(0)
    try {
      const shim = new URL(shimBase)
      const disconnected = new Promise((resolve) => {
        servers
          .at(-1)
          ?.once('request', (_req: IncomingMessage, res: ServerResponse) =>
            res.once('close', resolve)
          )
      })
      const req = request({
        hostname: shim.hostname,
        port: shim.port,
        method: 'PATCH',
        path: '/v2/team-e/api/blobs/uploads/upload-1',
        headers: { authorization: basic(pushE), 'content-length': '20' },
      })
      req.on('error', () => {
        // ignore: this test destroys the request on purpose
      })
      req.write(Buffer.alloc(10))
      await started
      req.destroy()
      // The shim must observe the closed socket before the lookup finishes.
      await disconnected
    } finally {
      pendingRevision = null
      onRevisionLookup = null
      release(1)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(held()).toBe(0)
  })

  it('cuts off streamed blob uploads at the remaining team quota', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const shim = new URL(shimBase)
      const req = request(
        {
          hostname: shim.hostname,
          port: shim.port,
          method: 'PATCH',
          path: '/v2/team-a/api/blobs/uploads/upload-1',
          headers: { authorization: basic(pushA), 'transfer-encoding': 'chunked' },
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        }
      )
      req.on('error', (error) => {
        // ignore: the shim closes the connection after refusing the upload
        void error
      })
      req.on('close', () => reject(new Error('connection closed without a response')))
      // No content-length: only the streaming limiter can stop this body.
      req.write(Buffer.alloc(50, 5))
    })
    expect(status).toBe(507)
  })

  it('parses the repository exactly as the upstream router does', async () => {
    // `tags` is a legal repository component: this commits a manifest to
    // team-a/api/tags, so it must go through the manifest quota check.
    const confused = await fetch(`${shimBase}/v2/team-a/api/tags/manifests/v1`, {
      method: 'PUT',
      body: JSON.stringify({
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        config: { digest: `sha256:${'f'.repeat(64)}`, size: 1000 },
        layers: [],
      }),
      headers: {
        authorization: basic(pushA),
        'content-type': 'application/vnd.oci.image.manifest.v1+json',
      },
    })
    expect(confused.status).toBe(507)
    const bare = await fetch(`${shimBase}/v2/team-a/api/blobs`, {
      headers: { authorization: basic(pullA) },
    })
    expect(bare.status).toBe(404)
  })

  it('refuses form-encoded bodies that would smuggle mount parameters', async () => {
    const res = await fetch(`${shimBase}/v2/team-a/api/blobs/uploads/`, {
      method: 'POST',
      body: `mount=sha256:${'d'.repeat(64)}&from=team-b/api`,
      headers: {
        authorization: basic(pushA),
        'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
      },
    })
    expect(res.status).toBe(415)
  })

  it('refuses repeated mount query parameters', async () => {
    const digest = `sha256:${'d'.repeat(64)}`
    const res = await fetch(
      `${shimBase}/v2/team-a/api/blobs/uploads/?mount=${digest}&from=team-a/web&from=team-b/api`,
      { method: 'POST', headers: { authorization: basic(pushA) } }
    )
    expect(res.status).toBe(400)
  })

  it('never forwards client authorization upstream', () => {
    expect(upstream.state.sawAuthorization).toBe(false)
  })
})

describe('loadBuildRegistryConfig', () => {
  const baseEnv = {
    BUILD_REGISTRY_CREDENTIAL_SECRET: SECRET,
    BUILD_REGISTRY_ALLOW_INSECURE_HTTP: '1',
  }

  it('applies documented defaults', () => {
    const config = loadBuildRegistryConfig({ ...baseEnv })
    expect(config.serviceName).toBe('build-registry')
    expect(config.teamStorageQuotaBytes).toBe(10 * 1024 * 1024 * 1024)
    expect(config.listenPort).toBe(5000)
    expect(config.additionalListenPorts).toEqual([])
    expect(config.planeUrl).toBe('http://plane:8787')
    expect(config.tls).toBeNull()
  })

  it('parses additional listen ports as a strict comma-separated port list', () => {
    const config = loadBuildRegistryConfig({
      ...baseEnv,
      BUILD_REGISTRY_ADDITIONAL_LISTEN_PORTS: '443, 8443,443',
    })
    expect(config.additionalListenPorts).toEqual([443, 8443])

    for (const value of ['443,', 'https', '0', '65536', '44 3']) {
      expect(() =>
        loadBuildRegistryConfig({ ...baseEnv, BUILD_REGISTRY_ADDITIONAL_LISTEN_PORTS: value })
      ).toThrow(/ADDITIONAL_LISTEN_PORTS/)
    }
  })

  it('requires a long credential secret', () => {
    expect(() => loadBuildRegistryConfig({ BUILD_REGISTRY_ALLOW_INSECURE_HTTP: '1' })).toThrow(
      /CREDENTIAL_SECRET.*required/
    )
    expect(() =>
      loadBuildRegistryConfig({
        BUILD_REGISTRY_CREDENTIAL_SECRET: 'short',
        BUILD_REGISTRY_ALLOW_INSECURE_HTTP: '1',
      })
    ).toThrow(/at least 32 characters/)
  })

  it('validates the plane revision-endpoint origin', () => {
    const config = loadBuildRegistryConfig({
      ...baseEnv,
      BUILD_REGISTRY_PLANE_URL: 'https://plane.example.test/',
    })
    expect(config.planeUrl).toBe('https://plane.example.test')

    for (const [value, pattern] of [
      ['not a url', /valid URL/],
      ['ftp://plane.test', /http or https/],
      ['http://user:pass@plane.test', /bare plane origin/],
      ['http://plane.test/api', /bare plane origin/],
    ] as const) {
      expect(() =>
        loadBuildRegistryConfig({ ...baseEnv, BUILD_REGISTRY_PLANE_URL: value })
      ).toThrow(pattern)
    }
  })

  it('requires TLS material unless plain HTTP is opted into', () => {
    expect(() =>
      loadBuildRegistryConfig({
        BUILD_REGISTRY_CREDENTIAL_SECRET: SECRET,
      })
    ).toThrow(/TLS material is required/)
  })

  it('refuses half-configured TLS material', () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-registry-tls-'))
    try {
      const cert = join(dir, 'tls.crt')
      writeFileSync(cert, 'not-a-real-cert-but-nonempty\n')
      expect(() =>
        loadBuildRegistryConfig({
          BUILD_REGISTRY_CREDENTIAL_SECRET: SECRET,
          BUILD_REGISTRY_TLS_CERT_FILE: cert,
        })
      ).toThrow(/must both be set/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads the credential secret file-first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-registry-secret-'))
    try {
      const secretFile = join(dir, 'secret')
      writeFileSync(secretFile, `${SECRET}\n`)
      const config = loadBuildRegistryConfig({
        BUILD_REGISTRY_CREDENTIAL_SECRET: 'direct-env-value-that-is-long-enough',
        BUILD_REGISTRY_CREDENTIAL_SECRET_FILE: secretFile,
        BUILD_REGISTRY_ALLOW_INSECURE_HTTP: '1',
      })
      expect(config.credentialSecret).toBe(SECRET)
      expect(dirname(secretFile)).toBe(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
