import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { request as httpsRequest } from 'node:https'
import {
  createBuildRegistryTagDeleter,
  createImageDigestResolver,
  createImageManifestDeleter,
  createImageManifestResolver,
  parseImageReference,
  registryAddressGuard,
  normalizeRegistryHost,
} from './imageResolver.js'

vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>()
  return { ...actual, request: vi.fn() }
})

type ResponseHeaders = Record<string, string | string[] | undefined>
type FakeResponseStream = EventEmitter & {
  statusCode?: number
  headers: ResponseHeaders
  destroy: (error?: Error) => void
}
type FakeClientRequest = EventEmitter & {
  setTimeout: (timeoutMs: number, onTimeout: () => void) => void
  end: () => void
  destroy: (error?: Error) => void
}
type RequestImplementation = (
  target: URL,
  options: { method?: string; headers?: Record<string, string> },
  callback: (response: FakeResponseStream) => void
) => FakeClientRequest

interface FakeAnswer {
  status: number
  headers?: ResponseHeaders
  body?: string | Buffer
  requestError?: Error
  responseError?: Error
}

type Responder = (target: URL, method: string, headers: Record<string, string>) => FakeAnswer

const requestMock = httpsRequest as unknown as {
  mockReset: () => void
  mockImplementation: (implementation: RequestImplementation) => void
}

const DIGEST = `sha256:${'d'.repeat(64)}`
const IMAGE = 'registry.example.test/acme/api:1'
const credential = {
  registry: 'registry.example.test',
  username: 'bot',
  password: 'registry-password',
  repositoryPrefix: 'acme/',
}
const publicDns = async () => [{ address: '20.0.0.1', family: 4 }]
const digestHeaders = (): ResponseHeaders => ({ 'docker-content-digest': DIGEST })

const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = []
let responder: Responder = () => ({ status: 200, headers: digestHeaders() })

const fakeRegistryRequest: RequestImplementation = (target, options, callback) => {
  const req = new EventEmitter() as FakeClientRequest
  req.setTimeout = () => undefined
  req.destroy = (error) => {
    queueMicrotask(() => req.emit('error', error ?? new Error('request destroyed')))
  }
  req.end = () => {
    queueMicrotask(() => {
      const method = options.method ?? 'GET'
      const headers = options.headers ?? {}
      calls.push({ url: target.toString(), method, headers: { ...headers } })
      let answer: FakeAnswer
      try {
        answer = responder(target, method, headers)
      } catch (error) {
        // ignore: a throwing responder is forwarded as the fake request's error event
        req.emit('error', error instanceof Error ? error : new Error(String(error)))
        return
      }
      if (answer.requestError) {
        req.emit('error', answer.requestError)
        return
      }
      const res = new EventEmitter() as FakeResponseStream
      res.statusCode = answer.status
      res.headers = answer.headers ?? {}
      let destroyed = false
      res.destroy = (error?: Error) => {
        destroyed = true
        if (error) queueMicrotask(() => res.emit('error', error))
      }
      callback(res)
      queueMicrotask(() => {
        if (answer.responseError) {
          res.emit('error', answer.responseError)
          return
        }
        const body = answer.body ?? ''
        if (body.length > 0) res.emit('data', Buffer.isBuffer(body) ? body : Buffer.from(body))
        if (!destroyed) res.emit('end')
      })
    })
  }
  return req
}

beforeEach(() => {
  calls.length = 0
  responder = () => ({ status: 200, headers: digestHeaders() })
  requestMock.mockReset()
  requestMock.mockImplementation(fakeRegistryRequest)
})

const resolver = () => createImageDigestResolver({ resolve: publicDns, timeoutMs: 100 })

describe('image reference parsing edge cases', () => {
  it('parses Docker Hub defaults, explicit registries, tags and digest references', () => {
    expect(parseImageReference('postgres:16')).toEqual({
      registry: 'registry-1.docker.io',
      repository: 'library/postgres',
      reference: '16',
    })
    expect(parseImageReference('docker.io/acme/api')).toEqual({
      registry: 'registry-1.docker.io',
      repository: 'acme/api',
      reference: 'latest',
    })
    expect(parseImageReference('registry.example.test:5000/acme/api:2')).toEqual({
      registry: 'registry.example.test:5000',
      repository: 'acme/api',
      reference: '2',
    })
    expect(parseImageReference(`acme/api:1@${DIGEST}`)).toEqual({
      registry: 'registry-1.docker.io',
      repository: 'acme/api',
      reference: DIGEST,
    })
  })

  it('rejects malformed image, repository, tag, digest and registry forms', () => {
    for (const image of [
      '',
      'registry.example.test/acme api:1',
      'https://registry.example.test/acme/api:1',
      'registry.example.test/Acme/api:1',
      `registry.example.test/acme/api:${'-tag'}`,
      `registry.example.test/acme/api@${'sha256:abc'}`,
      'bad_host:5000/acme/api:1',
      `registry.example.test/acme/api:${'x'.repeat(129)}`,
      `registry.example.test/${'a'.repeat(520)}:1`,
    ]) {
      expect(() => parseImageReference(image), image).toThrow('Invalid image reference')
    }
  })

  it('keeps invalid registry hosts on the strict address guard', () => {
    expect(normalizeRegistryHost('-registry.example.test')).toBeNull()
    expect(normalizeRegistryHost('.registry.example.test')).toBeNull()
    expect(normalizeRegistryHost('---')).toBeNull()
    const guard = registryAddressGuard('not a registry host')
    expect(guard('8.8.8.8')).toBe(true)
    expect(guard('10.0.0.5')).toBe(false)
  })
})

describe('image digest resolution over the registry protocol', () => {
  it('resolves a tag with an anonymous HEAD and returns the canonical digest reference', async () => {
    await expect(resolver()(IMAGE)).resolves.toBe(`registry.example.test/acme/api@${DIGEST}`)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ method: 'HEAD' })
    expect(calls[0]!.headers.authorization).toBeUndefined()
    expect(new URL(calls[0]!.url).pathname).toBe('/v2/acme/api/manifests/1')
  })

  it('follows a bearer challenge, asks for the fallback pull scope and uses the access token', async () => {
    let manifestCalls = 0
    responder = (target) => {
      if (target.hostname === 'auth.example.test') {
        return { status: 200, body: JSON.stringify({ access_token: 'access-token' }) }
      }
      manifestCalls += 1
      if (manifestCalls === 1) {
        return {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer realm="https://auth.example.test/token",service="registry.example.test"',
          },
        }
      }
      return { status: 200, headers: digestHeaders() }
    }

    await expect(resolver()(IMAGE)).resolves.toBe(`registry.example.test/acme/api@${DIGEST}`)
    expect(calls.map((call) => call.method)).toEqual(['HEAD', 'GET', 'HEAD'])
    const tokenUrl = new URL(calls[1]!.url)
    expect(tokenUrl.origin).toBe('https://auth.example.test')
    expect(tokenUrl.searchParams.get('service')).toBe('registry.example.test')
    expect(tokenUrl.searchParams.get('scope')).toBe('repository:acme/api:pull')
    expect(calls[1]!.headers.authorization).toBeUndefined()
    expect(calls[2]!.headers.authorization).toBe('Bearer access-token')
  })

  it('uses the challenge scope when the registry supplies one', async () => {
    let manifestCalls = 0
    responder = (target) => {
      if (target.hostname === 'auth.example.test')
        return { status: 200, body: '{"token":"token-1"}' }
      manifestCalls += 1
      if (manifestCalls === 1) {
        return {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer realm="https://auth.example.test/token",scope="repository:acme/api:pull,push"',
          },
        }
      }
      return { status: 200, headers: digestHeaders() }
    }

    await resolver()(IMAGE)
    expect(new URL(calls[1]!.url).searchParams.get('scope')).toBe('repository:acme/api:pull,push')
    expect(new URL(calls[1]!.url).searchParams.get('service')).toBeNull()
    expect(calls[2]!.headers.authorization).toBe('Bearer token-1')
  })

  it('sends a basic credential after a basic challenge', async () => {
    let manifestCalls = 0
    responder = () => {
      manifestCalls += 1
      if (manifestCalls === 1) {
        return { status: 401, headers: { 'www-authenticate': 'Basic realm="registry"' } }
      }
      return { status: 200, headers: digestHeaders() }
    }

    await expect(resolver()(IMAGE, { credential })).resolves.toBe(
      `registry.example.test/acme/api@${DIGEST}`
    )
    const basic = `Basic ${Buffer.from('bot:registry-password', 'utf8').toString('base64')}`
    expect(calls[0]!.headers.authorization).toBeUndefined()
    expect(calls[1]!.headers.authorization).toBe(basic)
  })

  it('fails closed when the registry rejects a basic credential', async () => {
    for (const status of [401, 403]) {
      calls.length = 0
      let manifestCalls = 0
      responder = () => {
        manifestCalls += 1
        if (manifestCalls === 1) {
          return { status: 401, headers: { 'www-authenticate': 'Basic realm="registry"' } }
        }
        return { status, headers: {} }
      }
      const error = await resolver()(IMAGE, { credential }).then(
        () => null,
        (reason) => reason
      )
      expect(error).toMatchObject({
        errorCode: 'OF_IMAGE_UNRESOLVED',
        message: expect.stringContaining('registry rejected the credential'),
      })
      const basic = `Basic ${Buffer.from(`${credential.username}:${credential.password}`, 'utf8').toString('base64')}`
      expect((error as Error).message).not.toContain(credential.password)
      expect((error as Error).message).not.toContain(basic)
    }
  })

  it('reports missing credentials, missing digests and registry statuses precisely', async () => {
    responder = () => ({ status: 401, headers: {} })
    await expect(resolver()(IMAGE)).rejects.toMatchObject({
      message: expect.stringContaining('registry requires credentials'),
    })

    responder = () => ({ status: 401, headers: { 'www-authenticate': 'Bearer service="x"' } })
    await expect(resolver()(IMAGE)).rejects.toMatchObject({
      message: expect.stringContaining('registry requires credentials'),
    })

    responder = () => ({ status: 404, headers: {} })
    await expect(resolver()(IMAGE)).rejects.toMatchObject({
      message: expect.stringContaining('not found'),
    })

    responder = () => ({ status: 503, headers: {} })
    await expect(resolver()(IMAGE)).rejects.toMatchObject({
      message: expect.stringContaining('registry status 503'),
    })

    responder = () => ({ status: 200, headers: {} })
    await expect(resolver()(IMAGE)).rejects.toMatchObject({
      message: expect.stringContaining('registry returned no digest'),
    })
  })

  it('distinguishes bearer token credential, transport and shape failures', async () => {
    const bearerChallenge = {
      'www-authenticate': 'Bearer realm="https://auth.example.test/token"',
    }
    const runWithTokenAnswer = async (answer: FakeAnswer) => {
      calls.length = 0
      let manifestCalls = 0
      responder = (target) => {
        if (target.hostname === 'auth.example.test') return answer
        manifestCalls += 1
        return manifestCalls === 1
          ? { status: 401, headers: bearerChallenge }
          : { status: 200, headers: digestHeaders() }
      }
      return resolver()(IMAGE, { credential })
    }

    for (const status of [401, 403]) {
      await expect(runWithTokenAnswer({ status, body: '{}' })).rejects.toMatchObject({
        message: expect.stringContaining('registry rejected the credential'),
      })
    }
    await expect(runWithTokenAnswer({ status: 500, body: '{}' })).rejects.toMatchObject({
      message: expect.stringContaining('registry token request failed'),
    })
    await expect(runWithTokenAnswer({ status: 200, body: '{}' })).rejects.toMatchObject({
      message: expect.stringContaining('registry token missing'),
    })
  })

  it('wraps request and response transport failures in the typed resolution error', async () => {
    responder = () => ({ status: 200, requestError: new Error('dial failed') })
    await expect(resolver()(IMAGE)).rejects.toMatchObject({
      errorCode: 'OF_IMAGE_UNRESOLVED',
      message: expect.stringContaining('dial failed'),
    })

    responder = () => ({ status: 200, responseError: new Error('socket reset') })
    await expect(resolver()(IMAGE)).rejects.toMatchObject({
      errorCode: 'OF_IMAGE_UNRESOLVED',
      message: expect.stringContaining('socket reset'),
    })
  })

  it('enforces the small HEAD response cap even when a registry incorrectly sends a body', async () => {
    responder = () => ({ status: 200, headers: digestHeaders(), body: 'x'.repeat(65_537) })
    await expect(resolver()(IMAGE)).rejects.toMatchObject({
      errorCode: 'OF_IMAGE_UNRESOLVED',
      message: expect.stringContaining('response too large'),
    })
  })
})

describe('image manifest fetching and deletion', () => {
  it('fetches a manifest body with its digest reference', async () => {
    const body = JSON.stringify({ schemaVersion: 2, layers: [] })
    responder = () => ({ status: 200, headers: digestHeaders(), body })
    const fetcher = createImageManifestResolver({ resolve: publicDns, timeoutMs: 100 })
    await expect(fetcher(IMAGE)).resolves.toEqual({
      digestRef: `registry.example.test/acme/api@${DIGEST}`,
      digest: DIGEST,
      body,
    })
    expect(calls[0]).toMatchObject({ method: 'GET' })
  })

  it('shapes manifest fetch status, digest and transport failures', async () => {
    const fetcher = createImageManifestResolver({ resolve: publicDns, timeoutMs: 100 })
    responder = () => ({ status: 404, headers: {} })
    await expect(fetcher(IMAGE)).rejects.toMatchObject({
      errorCode: 'OF_IMAGE_UNRESOLVED',
      message: expect.stringContaining('not found'),
    })

    responder = () => ({ status: 200, headers: {} })
    await expect(fetcher(IMAGE)).rejects.toMatchObject({
      message: expect.stringContaining('registry returned no digest'),
    })

    responder = () => ({ status: 200, requestError: new Error('connection failed') })
    await expect(fetcher(IMAGE)).rejects.toMatchObject({
      message: expect.stringContaining('connection failed'),
    })
  })

  it('treats successful and missing manifest deletes as complete', async () => {
    const deleter = createImageManifestDeleter({ resolve: publicDns, timeoutMs: 100 })
    for (const status of [200, 202, 204, 404]) {
      responder = () => ({ status, headers: {} })
      await expect(deleter(`registry.example.test/acme/api@${DIGEST}`)).resolves.toBeUndefined()
      expect(calls.at(-1)).toMatchObject({ method: 'DELETE' })
    }
  })

  it('reports manifest delete failures with credential-aware wording', async () => {
    const deleter = createImageManifestDeleter({ resolve: publicDns, timeoutMs: 100 })
    responder = () => ({ status: 500, headers: {} })
    await expect(deleter(`registry.example.test/acme/api@${DIGEST}`)).rejects.toThrow(
      /registry status 500/
    )

    responder = () => ({ status: 403, headers: {} })
    await expect(
      deleter(`registry.example.test/acme/api@${DIGEST}`, { credential })
    ).rejects.toThrow(/registry rejected the credential/)
  })
})

describe('build registry tag deletion', () => {
  const input = {
    registry: 'registry.example.test',
    repository: 'team-a/app-one',
    tag: 'build-123',
    username: 'push-bot',
    password: 'push-password',
  }
  const deleter = () => createBuildRegistryTagDeleter({ resolve: publicDns, timeoutMs: 100 })

  it('rejects an invalid configured registry before any network call', async () => {
    await expect(
      deleter()({ ...input, registry: 'https://registry.example.test' })
    ).rejects.toThrow('build registry hostname is invalid')
    expect(calls).toHaveLength(0)
  })

  it('maps successful and missing tag deletes without a token exchange', async () => {
    for (const [status, expected] of [
      [200, 'deleted'],
      [202, 'deleted'],
      [204, 'deleted'],
      [404, 'gone'],
    ] as const) {
      responder = () => ({ status, headers: {} })
      await expect(deleter()(input)).resolves.toBe(expected)
      expect(calls.at(-1)).toMatchObject({ method: 'DELETE' })
      expect(new URL(calls.at(-1)!.url).pathname).toBe('/v2/team-a/app-one/manifests/build-123')
    }
  })

  it('exchanges a basic credential for a delete-scoped bearer token', async () => {
    for (const challengeScope of [undefined, 'repository:team-a/app-one:custom']) {
      calls.length = 0
      let deleteCalls = 0
      responder = (target) => {
        if (target.hostname === 'auth.example.test')
          return { status: 200, body: '{"token":"delete-token"}' }
        deleteCalls += 1
        if (deleteCalls === 1) {
          const scope = challengeScope ? `,scope="${challengeScope}"` : ''
          return {
            status: 401,
            headers: {
              'www-authenticate': `Bearer realm="https://auth.example.test/token",service="build-registry"${scope}`,
            },
          }
        }
        return { status: 202, headers: {} }
      }

      await expect(deleter()(input)).resolves.toBe('deleted')
      const tokenUrl = new URL(calls[1]!.url)
      expect(tokenUrl.searchParams.get('service')).toBe('build-registry')
      expect(tokenUrl.searchParams.get('scope')).toBe(
        challengeScope ?? 'repository:team-a/app-one:delete'
      )
      const basic = `Basic ${Buffer.from('push-bot:push-password', 'utf8').toString('base64')}`
      expect(calls[0]!.headers.authorization).toBe(basic)
      expect(calls[1]!.headers.authorization).toBe(basic)
      expect(calls[2]!.headers.authorization).toBe('Bearer delete-token')
    }
  })

  const expectCredentialFreeDeleteFailure = async (
    operation: Promise<unknown>,
    pattern: RegExp
  ) => {
    const error = await operation.then(
      () => null,
      (reason) => reason
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(pattern)
    const basicPayload = Buffer.from(`${input.username}:${input.password}`, 'utf8').toString(
      'base64'
    )
    expect((error as Error).message).not.toContain(input.password)
    expect((error as Error).message).not.toContain(basicPayload)
  }

  it('reports bearer token and final status failures without leaking credentials', async () => {
    const challenge = {
      'www-authenticate': 'Bearer realm="https://auth.example.test/token"',
    }
    const runWithTokenAnswer = async (answer: FakeAnswer) => {
      calls.length = 0
      let deleteCalls = 0
      responder = (target) => {
        if (target.hostname === 'auth.example.test') return answer
        deleteCalls += 1
        return deleteCalls === 1
          ? { status: 401, headers: challenge }
          : { status: 202, headers: {} }
      }
      return deleter()(input)
    }

    for (const status of [401, 403]) {
      await expectCredentialFreeDeleteFailure(
        runWithTokenAnswer({ status, body: '{}' }),
        /registry rejected the credential/
      )
    }
    await expectCredentialFreeDeleteFailure(
      runWithTokenAnswer({ status: 500, body: '{}' }),
      /registry token request failed/
    )
    await expectCredentialFreeDeleteFailure(
      runWithTokenAnswer({ status: 200, body: '{}' }),
      /registry token missing/
    )

    responder = () => ({ status: 401, headers: {} })
    await expectCredentialFreeDeleteFailure(deleter()(input), /registry rejected the credential/)

    responder = () => ({ status: 500, headers: {} })
    await expectCredentialFreeDeleteFailure(deleter()(input), /registry status 500/)
  })
})
