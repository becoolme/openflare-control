/**
 * Real build-registry integration: the digest-pinned upstream Distribution
 * registry from the all-in-one composition behind the production auth shim.
 *
 * Gated because it needs a Docker daemon that can pull and run the pinned
 * registry image. The release matrix sets OF_BUILD_REGISTRY_INTEGRATION=1
 * and runs only this file; the per-PR suite skips it. The push/pull flow is
 * the raw OCI Distribution API (blob upload, manifest PUT/GET) — the same
 * calls BuildKit's push and a cell pull make — with the shim's per-team ACL
 * and storage quota enforced in front of the real registry.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseDocument } from 'yaml'
import { buildRegistryCredential } from './buildRegistryCredentials.js'
import { createBuildRegistryServer, type BuildRegistryProxyConfig } from './buildRegistryProxy.js'

const execFileAsync = promisify(execFile)
const enabled = process.env.OF_BUILD_REGISTRY_INTEGRATION === '1'
const maybe = enabled ? describe : describe.skip

const SECRET = 'build-registry-credential-secret-for-tests-0123456789'
const pullA = buildRegistryCredential(SECRET, { purpose: 'pull', teamId: 'team-a', revision: 1 })
const pushA = buildRegistryCredential(SECRET, { purpose: 'push', teamId: 'team-a', revision: 1 })
const pullB = buildRegistryCredential(SECRET, { purpose: 'pull', teamId: 'team-b', revision: 1 })
const pushB = buildRegistryCredential(SECRET, { purpose: 'push', teamId: 'team-b', revision: 1 })

const basic = (credential: { username: string; password: string }): string =>
  `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString('base64')}`
// Distribution v3 only serves an OCI manifest to a matching Accept header;
// real clients (BuildKit, containerd) always send one.
const MANIFEST_ACCEPT =
  'application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json'
const digestOf = (data: Buffer): string =>
  `sha256:${createHash('sha256').update(data).digest('hex')}`

/** The upstream pin is read from the shipped composition so test and deploy cannot drift. */
function upstreamImageFromCompose(): string {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const compose = readFileSync(join(root, 'docker-compose.all-in-one.yml'), 'utf8')
  const document = parseDocument(compose)
  if (document.errors.length) throw document.errors[0]
  const image = document.getIn(['services', 'build-registry-upstream', 'image'])
  if (typeof image !== 'string' || !image)
    throw new Error('build-registry-upstream image not found in compose')
  return image
}

it('reads the pinned Distribution image from the shipped registry service', () => {
  expect(upstreamImageFromCompose()).toMatch(
    /^distribution\/distribution:[^@\s]+@sha256:[a-f0-9]{64}$/
  )
})

const docker = async (args: string[], timeout = 60_000): Promise<string> => {
  const { stdout } = await execFileAsync('docker', args, { encoding: 'utf8', timeout })
  return stdout
}

maybe('build registry against a real Distribution registry', () => {
  let storageDir = ''
  let containerName = ''
  let shimBase = ''
  let upstreamBase = ''
  let server: ReturnType<typeof createBuildRegistryServer> | null = null

  const resolveLocation = (location: string, base: string = shimBase): string =>
    location.startsWith('http') ? location : `${base}${location}`

  /** Append the digest parameter without clobbering the upload `_state` token. */
  const withDigest = (location: string, digest: string, base: string = shimBase): string => {
    const url = new URL(resolveLocation(location, base))
    url.searchParams.set('digest', digest)
    return url.toString()
  }

  const pushBlob = async (
    repository: string,
    data: Buffer,
    credential: { username: string; password: string } = pushA,
    base: string = shimBase
  ): Promise<string> => {
    const digest = digestOf(data)
    const started = await fetch(`${base}/v2/${repository}/blobs/uploads/`, {
      method: 'POST',
      headers: { authorization: basic(credential) },
    })
    expect(started.status, 'blob upload start').toBe(202)
    const location = withDigest(started.headers.get('location') ?? '', digest, base)
    const put = await fetch(location, {
      method: 'PUT',
      body: new Uint8Array(data),
      headers: { authorization: basic(credential) },
    })
    expect(put.status, 'blob upload put').toBe(201)
    return digest
  }

  const manifestBody = (
    configDigest: string,
    configSize: number,
    layerDigest: string,
    layerSize: number
  ) =>
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: {
        mediaType: 'application/vnd.oci.image.config.v1+json',
        digest: configDigest,
        size: configSize,
      },
      layers: [
        {
          mediaType: 'application/vnd.oci.image.layer.v1.tar',
          digest: layerDigest,
          size: layerSize,
        },
      ],
    })

  const putManifest = async (
    repository: string,
    ref: string,
    body: string,
    credential: { username: string; password: string },
    base: string = shimBase
  ): Promise<Response> =>
    fetch(`${base}/v2/${repository}/manifests/${ref}`, {
      method: 'PUT',
      body,
      headers: {
        authorization: basic(credential),
        'content-type': 'application/vnd.oci.image.manifest.v1+json',
      },
    })

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'build-registry-real-'))
    containerName = `of-build-registry-it-${process.pid}-${Math.floor(Math.random() * 1e9)}`
    const image = upstreamImageFromCompose()
    await docker(['pull', image], 180_000)
    await docker([
      'run',
      '-d',
      '--name',
      containerName,
      '-p',
      '127.0.0.1::5000',
      // Run as the test user so the blobs written into the bind mount stay
      // removable by afterAll on CI runners, where root-owned files are not.
      ...(typeof process.getuid === 'function' && typeof process.getgid === 'function'
        ? ['--user', `${process.getuid()}:${process.getgid()}`]
        : []),
      '-v',
      `${storageDir}:/var/lib/registry`,
      image,
    ])
    const portOut = await docker(['port', containerName, '5000'])
    const mappedPort = Number(/:([0-9]+)\s*$/.exec(portOut.trim())?.[1])
    if (!Number.isInteger(mappedPort) || mappedPort <= 0) {
      throw new Error(`could not resolve upstream registry port: ${portOut}`)
    }
    upstreamBase = `http://127.0.0.1:${mappedPort}`
    const deadline = Date.now() + 30_000
    let ready = false
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${upstreamBase}/v2/`)
        if (res.status === 200) {
          ready = true
          break
        }
      } catch {
        // ignore: registry still starting; the readiness loop retries until its deadline
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    if (!ready) throw new Error('upstream Distribution registry did not become ready')

    const config: BuildRegistryProxyConfig = {
      upstreamUrl: upstreamBase,
      credentialSecret: SECRET,
      serviceName: 'build-registry',
      hostname: '',
      storageDir,
      // The first manifest references 74 bytes; a second new 100-byte layer must not fit.
      teamStorageQuotaBytes: 150,
      tokenTtlSeconds: 600,
      tls: null,
      currentRevisionForTeam: async () => 1,
    }
    server = createBuildRegistryServer(config)
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const address = server.address() as AddressInfo
    shimBase = `http://127.0.0.1:${address.port}`
  }, 240_000)

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server?.close(() => resolve()))
    server = null
    if (containerName) {
      await docker(['rm', '--force', containerName], 30_000).catch(() => undefined)
    }
    if (storageDir) rmSync(storageDir, { recursive: true, force: true })
  }, 60_000)

  it('pushes with one team credential and pulls with another purpose credential', async () => {
    const configData = Buffer.alloc(10, 1)
    const layerData = Buffer.alloc(64, 2)
    const configDigest = await pushBlob('team-a/api', configData)
    const layerDigest = await pushBlob('team-a/api', layerData)
    const body = manifestBody(configDigest, configData.length, layerDigest, layerData.length)
    const pushed = await putManifest('team-a/api', 'latest', body, pushA)
    expect(pushed.status).toBe(201)

    const pulled = await fetch(`${shimBase}/v2/team-a/api/manifests/latest`, {
      headers: { authorization: basic(pullA), accept: MANIFEST_ACCEPT },
    })
    expect(pulled.status).toBe(200)
    expect(await pulled.text()).toBe(body)

    // The canonical token flow reaches the same manifest.
    const tokenRes = await fetch(
      `${shimBase}/token?service=build-registry&scope=repository:team-a/api:pull`,
      { headers: { authorization: basic(pullA) } }
    )
    expect(tokenRes.status).toBe(200)
    const { token } = (await tokenRes.json()) as { token: string }
    const viaToken = await fetch(`${shimBase}/v2/team-a/api/manifests/latest`, {
      headers: { authorization: `Bearer ${token}`, accept: MANIFEST_ACCEPT },
    })
    expect(viaToken.status).toBe(200)
  }, 60_000)

  it('deletes older build tags and keeps recent ones (image GC, §12.2)', async () => {
    // A second shim over the same upstream and storage with the storage
    // quota disabled: the main shim's 150-byte quota is tuned for the
    // quota test below and would refuse the extra manifest commits this
    // GC scenario needs. ACL, token and delete semantics are identical.
    const gcServer = createBuildRegistryServer({
      upstreamUrl: upstreamBase,
      credentialSecret: SECRET,
      serviceName: 'build-registry',
      hostname: '',
      storageDir,
      teamStorageQuotaBytes: 0,
      tokenTtlSeconds: 600,
      tls: null,
      currentRevisionForTeam: async () => 1,
    })
    await new Promise<void>((resolve) => gcServer.listen(0, '127.0.0.1', resolve))
    const gcBase = `http://127.0.0.1:${(gcServer.address() as AddressInfo).port}`
    try {
      const oldTag = `build-bld_${'0'.repeat(24)}`
      const keepTag = `build-bld_${'1'.repeat(24)}`
      const oldConfig = Buffer.alloc(10, 7)
      const oldLayer = Buffer.alloc(20, 8)
      const oldBody = manifestBody(
        await pushBlob('team-a/api', oldConfig, pushA, gcBase),
        oldConfig.length,
        await pushBlob('team-a/api', oldLayer, pushA, gcBase),
        oldLayer.length
      )
      const keepConfig = Buffer.alloc(10, 9)
      const keepLayer = Buffer.alloc(20, 10)
      const keepBody = manifestBody(
        await pushBlob('team-a/api', keepConfig, pushA, gcBase),
        keepConfig.length,
        await pushBlob('team-a/api', keepLayer, pushA, gcBase),
        keepLayer.length
      )
      expect((await putManifest('team-a/api', oldTag, oldBody, pushA, gcBase)).status).toBe(201)
      expect((await putManifest('team-a/api', keepTag, keepBody, pushA, gcBase)).status).toBe(201)

      const listed = async (): Promise<string[]> => {
        const res = await fetch(`${gcBase}/v2/team-a/api/tags/list`, {
          headers: { authorization: basic(pullA) },
        })
        expect(res.status).toBe(200)
        return ((await res.json()) as { tags: string[] }).tags
      }
      expect(await listed()).toEqual(expect.arrayContaining([oldTag, keepTag]))

      // A pull credential may not delete, and a push credential may not
      // delete outside its own team prefix.
      const pullDelete = await fetch(`${gcBase}/v2/team-a/api/manifests/${keepTag}`, {
        method: 'DELETE',
        headers: { authorization: basic(pullA) },
      })
      expect(pullDelete.status).toBe(403)
      const crossDelete = await fetch(`${gcBase}/v2/team-b/api/manifests/${keepTag}`, {
        method: 'DELETE',
        headers: { authorization: basic(pushA) },
      })
      expect(crossDelete.status).toBe(403)

      // GC deletes the older tag by tag; the recent tag keeps serving.
      const deleted = await fetch(`${gcBase}/v2/team-a/api/manifests/${oldTag}`, {
        method: 'DELETE',
        headers: { authorization: basic(pushA) },
      })
      expect(deleted.status).toBe(202)
      const gone = await fetch(`${gcBase}/v2/team-a/api/manifests/${oldTag}`, {
        method: 'DELETE',
        headers: { authorization: basic(pushA) },
      })
      expect(gone.status).toBe(404)

      const tags = await listed()
      expect(tags).toContain(keepTag)
      expect(tags).not.toContain(oldTag)

      const oldHead = await fetch(`${gcBase}/v2/team-a/api/manifests/${oldTag}`, {
        headers: { authorization: basic(pullA), accept: MANIFEST_ACCEPT },
      })
      expect(oldHead.status).toBe(404)
      const keepHead = await fetch(`${gcBase}/v2/team-a/api/manifests/${keepTag}`, {
        headers: { authorization: basic(pullA), accept: MANIFEST_ACCEPT },
      })
      expect(keepHead.status).toBe(200)
      expect(await keepHead.text()).toBe(keepBody)
    } finally {
      await new Promise<void>((resolve) => gcServer.close(() => resolve()))
    }
  }, 60_000)

  it('refuses cross-team push and pull against the real registry', async () => {
    const foreignBody = manifestBody(`sha256:${'e'.repeat(64)}`, 1, `sha256:${'f'.repeat(64)}`, 1)
    const crossPush = await putManifest('team-b/api', 'latest', foreignBody, pushA)
    expect(crossPush.status).toBe(403)

    const crossPull = await fetch(`${shimBase}/v2/team-a/api/manifests/latest`, {
      headers: { authorization: basic(pullB), accept: MANIFEST_ACCEPT },
    })
    expect(crossPull.status).toBe(403)

    // Team B's own view of its (never pushed) repository is a plain 404,
    // proving the 403 above is the ACL and not a missing manifest.
    const ownView = await fetch(`${shimBase}/v2/team-b/api/manifests/latest`, {
      headers: { authorization: basic(pullB), accept: MANIFEST_ACCEPT },
    })
    expect(ownView.status).toBe(404)

    const crossBlobUpload = await fetch(`${shimBase}/v2/team-b/api/blobs/uploads/`, {
      method: 'POST',
      headers: { authorization: basic(pushA) },
    })
    expect(crossBlobUpload.status).toBe(403)
  }, 60_000)

  it('enforces the storage quota against real registry storage', async () => {
    // The first push already linked its config, layer and the manifest blob
    // itself, which puts team-a past its 150-byte cap. Further uploads are
    // refused before they reach registry storage ...
    const started = await fetch(`${shimBase}/v2/team-a/api/blobs/uploads/`, {
      method: 'POST',
      headers: { authorization: basic(pushA) },
    })
    expect(started.status).toBe(507)

    // ... and so is a manifest commit declaring new bytes.
    const body = manifestBody(`sha256:${'a'.repeat(64)}`, 10, `sha256:${'b'.repeat(64)}`, 100)
    const res = await putManifest('team-a/api', 'v2', body, pushA)
    expect(res.status).toBe(507)

    const stored = await fetch(`${shimBase}/v2/team-a/api/manifests/v2`, {
      headers: { authorization: basic(pullA), accept: MANIFEST_ACCEPT },
    })
    expect(stored.status).toBe(404)
  }, 60_000)

  it('deletes a manifest by digest with the push credential only', async () => {
    // The plane deletes a quota-refused push by digest (image-build pipeline
    // §13.3): the pull credential may not delete, the push credential does,
    // and afterwards neither the digest nor the tag resolves. This runs
    // before the other team-b push below so team-b still has quota headroom.
    const configData = Buffer.alloc(4, 7)
    const layerData = Buffer.alloc(4, 8)
    const configDigest = await pushBlob('team-b/api', configData, pushB)
    const layerDigest = await pushBlob('team-b/api', layerData, pushB)
    const body = manifestBody(configDigest, configData.length, layerDigest, layerData.length)
    const manifestDigest = digestOf(Buffer.from(body))
    const pushed = await putManifest('team-b/api', 'build-delete-check', body, pushB)
    expect(pushed.status).toBe(201)

    const pullDelete = await fetch(`${shimBase}/v2/team-b/api/manifests/${manifestDigest}`, {
      method: 'DELETE',
      headers: { authorization: basic(pullB) },
    })
    expect(pullDelete.status).toBe(403)

    const deleted = await fetch(`${shimBase}/v2/team-b/api/manifests/${manifestDigest}`, {
      method: 'DELETE',
      headers: { authorization: basic(pushB) },
    })
    expect(deleted.status).toBe(202)

    for (const ref of [manifestDigest, 'build-delete-check']) {
      const res = await fetch(`${shimBase}/v2/team-b/api/manifests/${ref}`, {
        headers: { authorization: basic(pullB), accept: MANIFEST_ACCEPT },
      })
      expect(res.status, ref).toBe(404)
    }
  }, 60_000)

  it('keeps a same-team push working for a second team when it fits', async () => {
    // Team B has its own quota bucket: a small push under team-b succeeds
    // even though team-a is at its cap.
    const configData = Buffer.alloc(4, 4)
    const digest = digestOf(configData)
    const started = await fetch(`${shimBase}/v2/team-b/api/blobs/uploads/`, {
      method: 'POST',
      headers: { authorization: basic(pushB) },
    })
    expect(started.status).toBe(202)
    const location = withDigest(started.headers.get('location') ?? '', digest)
    const put = await fetch(location, {
      method: 'PUT',
      body: new Uint8Array(configData),
      headers: { authorization: basic(pushB) },
    })
    expect(put.status).toBe(201)
    const body = manifestBody(digest, configData.length, digest, configData.length)
    const pushed = await putManifest('team-b/api', 'latest', body, pushB)
    expect(pushed.status).toBe(201)
  }, 60_000)
})
