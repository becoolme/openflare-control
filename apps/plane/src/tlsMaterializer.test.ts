import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  materializeOnce,
  writeRouteFileAtomically,
  type TlsMaterializerConfig,
} from './tlsMaterializer.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tls-materializer-'))
  dirs.push(dir)
  return dir
}

function config(dynamicDir: string): TlsMaterializerConfig {
  return {
    planeUrl: 'http://plane.test/',
    token: 'admin-token',
    cellId: 'edge-1',
    dynamicDir,
  }
}

function hostnamesResponse(hostnames: string[], nextCursor: string | null = null): Response {
  return new Response(JSON.stringify({ data: { hostnames, nextCursor } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function certificatesResponse(certificates: unknown[]): Response {
  return new Response(JSON.stringify({ data: { certificates } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/**
 * Queue hostname-page responses; the certificate inventory is answered with
 * an empty list unless the test installed its own URL-aware stub. Polling
 * fails fast on an unexpected URL instead of returning `undefined`.
 */
function stubFetch(...results: Array<Response | Error>) {
  const queue = [...results]
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const url = String(input)
    if (url.endsWith('/certificates')) return certificatesResponse([])
    const next = queue.shift()
    if (next instanceof Error) throw next
    if (!next) throw new Error(`unexpected fetch: ${url}`)
    return next
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function routePath(dir: string, hostname: string): string {
  return join(dir, `custom-tls-${hostname}.yml`)
}

function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), 'utf8')])
  )
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('tlsMaterializer', () => {
  it('writes the exact-host route file for a verified external hostname', async () => {
    const dir = tempDir()
    const fetchMock = stubFetch(hostnamesResponse(['www.example.com']))

    await expect(materializeOnce(config(dir))).resolves.toEqual({ written: 1, removed: 0 })

    expect(fetchMock).toHaveBeenCalledWith(
      'http://plane.test/api/v1/cells/edge-1/hostnames/external?limit=500',
      expect.objectContaining({ headers: { authorization: 'Bearer admin-token' } })
    )
    expect(readFileSync(routePath(dir, 'www.example.com'), 'utf8')).toBe(
      `# openflare-managed: custom-tls
http:
  routers:
    custom-tls-80fc0fb9266db7b8:
      rule: 'Host(\`www.example.com\`)'
      entryPoints:
        - websecure
      service: tenant-ingress
      tls:
        certResolver: le-http
`
    )
  })

  it('never collides router keys for hostnames whose sanitized spellings coincide', async () => {
    // 'foo-bar.example.com' and 'foo.bar.example.com' sanitize to the same
    // dashed spelling; their router keys must differ or Traefik merges the
    // two definitions and one tenant shadows the other's exact-host route.
    const dir = tempDir()
    stubFetch(hostnamesResponse(['foo-bar.example.com', 'foo.bar.example.com']))

    await expect(materializeOnce(config(dir))).resolves.toEqual({ written: 2, removed: 0 })

    const first = readFileSync(routePath(dir, 'foo-bar.example.com'), 'utf8')
    const second = readFileSync(routePath(dir, 'foo.bar.example.com'), 'utf8')
    const keyOf = (doc: string) => doc.match(/routers:\n {4}(custom-tls-[0-9a-f]+):/)?.[1]
    expect(keyOf(first)).toBeDefined()
    expect(keyOf(second)).toBeDefined()
    expect(keyOf(first)).not.toBe(keyOf(second))
    expect(first).toContain('Host(`foo-bar.example.com`)')
    expect(second).toContain('Host(`foo.bar.example.com`)')
  })

  it('fetches every hostname page before converging routes', async () => {
    const dir = tempDir()
    const fetchMock = stubFetch(
      hostnamesResponse(['a.example.com'], 'a.example.com'),
      hostnamesResponse(['b.example.com'])
    )

    await expect(materializeOnce(config(dir))).resolves.toEqual({ written: 2, removed: 0 })

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('cursor=a.example.com')
    expect(existsSync(routePath(dir, 'a.example.com'))).toBe(true)
    expect(existsSync(routePath(dir, 'b.example.com'))).toBe(true)
  })

  it('keeps previous routes when a later hostname page fails', async () => {
    const dir = tempDir()
    stubFetch(hostnamesResponse(['a.example.com'], 'a.example.com'), new Error('page lost'))

    await expect(materializeOnce(config(dir))).resolves.toBeNull()
    expect(existsSync(routePath(dir, 'a.example.com'))).toBe(false)
  })

  it('removes a managed route when its hostname disappears from the inventory', async () => {
    const dir = tempDir()
    stubFetch(
      hostnamesResponse(['keep.example.com', 'gone.example.com']),
      hostnamesResponse(['keep.example.com'])
    )

    await expect(materializeOnce(config(dir))).resolves.toEqual({ written: 2, removed: 0 })
    expect(existsSync(routePath(dir, 'gone.example.com'))).toBe(true)

    await expect(materializeOnce(config(dir))).resolves.toEqual({ written: 0, removed: 1 })
    expect(existsSync(routePath(dir, 'keep.example.com'))).toBe(true)
    expect(existsSync(routePath(dir, 'gone.example.com'))).toBe(false)
  })

  it('preserves unmanaged files, including desired-name collisions', async () => {
    const dir = tempDir()
    const collision = routePath(dir, 'www.example.com')
    const staleUnmanaged = routePath(dir, 'stale.example.com')
    const installerRoutes = join(dir, 'edge-routes.yml')
    writeFileSync(collision, 'operator: collision\n')
    writeFileSync(staleUnmanaged, 'operator: stale\n')
    writeFileSync(installerRoutes, 'installer: true\n')
    stubFetch(hostnamesResponse(['www.example.com']))

    await expect(materializeOnce(config(dir))).resolves.toEqual({ written: 0, removed: 0 })

    expect(readFileSync(collision, 'utf8')).toBe('operator: collision\n')
    expect(readFileSync(staleUnmanaged, 'utf8')).toBe('operator: stale\n')
    expect(readFileSync(installerRoutes, 'utf8')).toBe('installer: true\n')
  })

  it('leaves every file byte-identical when the inventory poll fails', async () => {
    const dir = tempDir()
    stubFetch(hostnamesResponse(['www.example.com']), new Response('unavailable', { status: 503 }))
    await materializeOnce(config(dir))
    writeFileSync(routePath(dir, 'operator.example.com'), 'operator: true\n')
    const before = snapshot(dir)

    await expect(materializeOnce(config(dir))).resolves.toBeNull()

    expect(snapshot(dir)).toEqual(before)
  })

  it('surfaces a failed route write through the health marker until a pass succeeds', async () => {
    const dir = tempDir()
    const marker = join(tempDir(), 'tls-materializer.failed')
    const blocked = routePath(dir, 'blocked.example.com')
    // A directory at the route path makes the atomic rename fail.
    mkdirSync(blocked)
    stubFetch(
      hostnamesResponse(['blocked.example.com']),
      new Response('unavailable', { status: 503 }),
      hostnamesResponse(['blocked.example.com'])
    )
    const withMarker = { ...config(dir), failureMarker: marker }

    await expect(materializeOnce(withMarker)).resolves.toBeNull()
    expect(readFileSync(marker, 'utf8')).toMatch(/convergence failed/)

    // A plane poll failure keeps the last routes on purpose; it neither
    // clears nor rewrites the render-failure state.
    const failedAt = readFileSync(marker, 'utf8')
    await expect(materializeOnce(withMarker)).resolves.toBeNull()
    expect(readFileSync(marker, 'utf8')).toBe(failedAt)

    rmSync(blocked, { recursive: true })
    await expect(materializeOnce(withMarker)).resolves.toEqual({ written: 1, removed: 0 })
    expect(existsSync(marker)).toBe(false)
  })

  it('writes through a hidden same-directory temp file before rename', () => {
    const dir = tempDir()
    const target = routePath(dir, 'blocked.example.com')
    mkdirSync(target)

    // A directory at the target makes the rename fail after the temp write.
    // The untouched target proves no direct write happened there; the complete
    // hidden temp file proves the same-directory staging step came first.
    expect(() => writeRouteFileAtomically(target, 'next-route')).toThrow()
    expect(statSync(target).isDirectory()).toBe(true)
    const tempFiles = readdirSync(dir).filter(
      (name) => name.startsWith('.custom-tls-blocked.example.com.yml.') && name.endsWith('.tmp')
    )
    expect(tempFiles).toHaveLength(1)
    expect(readFileSync(join(dir, tempFiles[0] ?? ''), 'utf8')).toBe('next-route')
  })

  it('replaces managed routes by rename rather than rewriting them in place', async () => {
    const dir = tempDir()
    stubFetch(hostnamesResponse(['www.example.com']), hostnamesResponse(['www.example.com']))
    await materializeOnce(config(dir))
    const route = routePath(dir, 'www.example.com')
    const correct = readFileSync(route, 'utf8')
    const corrupted = correct.replace('service: tenant-ingress', 'service: corrupted')
    expect(corrupted).not.toBe(correct)
    writeFileSync(route, corrupted)

    // A hard link shares the corrupted file's inode. An in-place rewrite would
    // be visible through it; temp-write+rename replaces the directory entry
    // with a new inode, leaving the link's bytes untouched.
    const inodeWitness = join(dir, 'inode-witness')
    linkSync(route, inodeWitness)

    await expect(materializeOnce(config(dir))).resolves.toEqual({ written: 1, removed: 0 })

    expect(readFileSync(route, 'utf8')).toBe(correct)
    expect(readFileSync(inodeWitness, 'utf8')).toBe(corrupted)
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('renders imported certificates with Traefik-container paths and private file modes', async () => {
    const dir = tempDir()
    const certificate = {
      fingerprint: 'a'.repeat(64),
      hostnames: ['example.com', 'www.example.com'],
      certificatePem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
      privateKeyPem: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n',
      notBefore: new Date(Date.now() - 86_400_000).toISOString(),
      notAfter: new Date(Date.now() + 86_400_000).toISOString(),
    }
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input)
        if (url.includes('/hostnames/external')) return hostnamesResponse([])
        if (url.endsWith('/certificates')) return certificatesResponse([certificate])
        throw new Error(`unexpected fetch: ${url}`)
      })
    )

    await expect(materializeOnce(config(dir))).resolves.toEqual({ written: 3, removed: 0 })

    const stem = `openflare-imported-cert-${'a'.repeat(64)}`
    expect(readFileSync(join(dir, `${stem}.crt`), 'utf8')).toBe(certificate.certificatePem)
    expect(readFileSync(join(dir, `${stem}.key`), 'utf8')).toBe(certificate.privateKeyPem)
    expect(statSync(join(dir, `${stem}.key`)).mode & 0o777).toBe(0o600)
    const document = readFileSync(join(dir, 'openflare-imported-certificates.yml'), 'utf8')
    expect(document).toContain(`certFile: '/dynamic/${stem}.crt'`)
    expect(document).toContain(`keyFile: '/dynamic/${stem}.key'`)
    expect(document).toMatch(/^# digest: [0-9a-f]{64}$/m)
  })

  it('removes imported certificate files when the plane stops serving them', async () => {
    const dir = tempDir()
    const certificate = {
      fingerprint: 'b'.repeat(64),
      hostnames: ['example.com'],
      certificatePem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
      privateKeyPem: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n',
      notBefore: new Date(Date.now() - 86_400_000).toISOString(),
      notAfter: new Date(Date.now() + 86_400_000).toISOString(),
    }
    let serve = true
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input)
        if (url.includes('/hostnames/external')) return hostnamesResponse([])
        if (url.endsWith('/certificates')) return certificatesResponse(serve ? [certificate] : [])
        throw new Error(`unexpected fetch: ${url}`)
      })
    )

    await expect(materializeOnce(config(dir))).resolves.toEqual({ written: 3, removed: 0 })
    expect(existsSync(join(dir, 'openflare-imported-certificates.yml'))).toBe(true)

    serve = false
    await expect(materializeOnce(config(dir))).resolves.toEqual({ written: 0, removed: 3 })
    expect(existsSync(join(dir, `openflare-imported-cert-${'b'.repeat(64)}.crt`))).toBe(false)
    expect(existsSync(join(dir, 'openflare-imported-certificates.yml'))).toBe(false)
  })

  it('never loads an imported certificate that is already outside its validity window', async () => {
    const dir = tempDir()
    const certificate = {
      fingerprint: 'c'.repeat(64),
      hostnames: ['example.com'],
      certificatePem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
      privateKeyPem: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n',
      notBefore: new Date(Date.now() - 172_800_000).toISOString(),
      notAfter: new Date(Date.now() - 86_400_000).toISOString(),
    }
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input)
        if (url.includes('/hostnames/external')) return hostnamesResponse([])
        if (url.endsWith('/certificates')) return certificatesResponse([certificate])
        throw new Error(`unexpected fetch: ${url}`)
      })
    )

    await expect(materializeOnce(config(dir))).resolves.toEqual({ written: 0, removed: 0 })
    expect(existsSync(join(dir, `openflare-imported-cert-${'c'.repeat(64)}.crt`))).toBe(false)
  })

  it('preserves an operator-authored certificate document', async () => {
    const dir = tempDir()
    const operatorDocument = join(dir, 'openflare-imported-certificates.yml')
    writeFileSync(operatorDocument, 'tls:\n  certificates: []\n')
    const certificate = {
      fingerprint: 'd'.repeat(64),
      hostnames: ['example.com'],
      certificatePem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
      privateKeyPem: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n',
      notBefore: new Date(Date.now() - 86_400_000).toISOString(),
      notAfter: new Date(Date.now() + 86_400_000).toISOString(),
    }
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input)
        if (url.includes('/hostnames/external')) return hostnamesResponse([])
        if (url.endsWith('/certificates')) return certificatesResponse([certificate])
        throw new Error(`unexpected fetch: ${url}`)
      })
    )

    await expect(materializeOnce(config(dir))).resolves.toEqual({ written: 0, removed: 0 })
    expect(readFileSync(operatorDocument, 'utf8')).toBe('tls:\n  certificates: []\n')
    expect(existsSync(join(dir, `openflare-imported-cert-${'d'.repeat(64)}.crt`))).toBe(false)
  })

  it('keeps previous imported certificates when their poll fails', async () => {
    const dir = tempDir()
    const certificate = {
      fingerprint: 'e'.repeat(64),
      hostnames: ['example.com'],
      certificatePem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
      privateKeyPem: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n',
      notBefore: new Date(Date.now() - 86_400_000).toISOString(),
      notAfter: new Date(Date.now() + 86_400_000).toISOString(),
    }
    let certificateStatus = 200
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input) => {
        const url = String(input)
        if (url.includes('/hostnames/external')) return hostnamesResponse([])
        if (url.endsWith('/certificates')) {
          if (certificateStatus !== 200)
            return new Response('unavailable', { status: certificateStatus })
          return certificatesResponse([certificate])
        }
        throw new Error(`unexpected fetch: ${url}`)
      })
    )

    await expect(materializeOnce(config(dir))).resolves.toEqual({ written: 3, removed: 0 })
    const before = snapshot(dir)
    certificateStatus = 503

    await expect(materializeOnce(config(dir))).resolves.toBeNull()
    expect(snapshot(dir)).toEqual(before)
  })

  describe('build registry TLS export', () => {
    function registryTls(dir: string) {
      const acmeJsonPath = join(dir, 'acme.json')
      writeFileSync(
        acmeJsonPath,
        readFileSync(new URL('./fixtures/acme/acme-v3.json', import.meta.url), 'utf8')
      )
      const certificatePath = join(dir, 'build-registry-tls-cert')
      const privateKeyPath = join(dir, 'build-registry-tls-key')
      writeFileSync(certificatePath, '')
      writeFileSync(privateKeyPath, '')
      return {
        hostname: 'www.example.com',
        acmeJsonPath,
        certificatePath,
        privateKeyPath,
      }
    }

    it('converges the registry export even while the plane is unreachable', async () => {
      const dir = tempDir()
      const exportConfig = registryTls(dir)
      stubFetch(new Error('plane down'))

      // The plane poll still fails the pass as a whole, but the export is a
      // pure filesystem convergence that must not be gated on plane
      // availability: plane bootstrap and outages are exactly when the
      // certificate hand-off has to keep working.
      await expect(
        materializeOnce({ ...config(dir), buildRegistryTls: exportConfig })
      ).resolves.toBeNull()

      expect(readFileSync(exportConfig.certificatePath, 'utf8')).toContain(
        '-----BEGIN CERTIFICATE-----'
      )
      expect(readFileSync(exportConfig.privateKeyPath, 'utf8')).toContain('PRIVATE KEY')
    })

    it('counts the registry export write in the convergence result', async () => {
      const dir = tempDir()
      const exportConfig = registryTls(dir)
      stubFetch(hostnamesResponse([]), hostnamesResponse([]))

      await expect(
        materializeOnce({ ...config(dir), buildRegistryTls: exportConfig })
      ).resolves.toEqual({ written: 1, removed: 0 })

      // A second pass leaves the pair untouched and writes nothing.
      await expect(
        materializeOnce({ ...config(dir), buildRegistryTls: exportConfig })
      ).resolves.toEqual({ written: 0, removed: 0 })
    })

    it('fails the pass closed before any plane fetch when the export itself fails', async () => {
      const dir = tempDir()
      const marker = join(tempDir(), 'tls-materializer.failed')
      const exportConfig = registryTls(dir)
      // A certificate target inside a missing directory makes the in-place
      // write itself fail, which is a filesystem convergence failure rather
      // than a bootstrap-pending state.
      exportConfig.certificatePath = join(dir, 'missing-dir', 'cert.pem')
      const fetchMock = stubFetch(hostnamesResponse([]))

      await expect(
        materializeOnce({ ...config(dir), buildRegistryTls: exportConfig, failureMarker: marker })
      ).resolves.toBeNull()

      expect(fetchMock).not.toHaveBeenCalled()
      expect(readFileSync(marker, 'utf8')).toMatch(/convergence failed/)
    })

    it('keeps the pass healthy while no covering certificate has been issued yet', async () => {
      const dir = tempDir()
      const exportConfig = registryTls(dir)
      rmSync(exportConfig.acmeJsonPath)
      stubFetch(hostnamesResponse([]))

      // `pending` is the normal bootstrap state: Traefik has not issued the
      // exact-host certificate yet. It is not a convergence failure.
      await expect(
        materializeOnce({ ...config(dir), buildRegistryTls: exportConfig })
      ).resolves.toEqual({ written: 0, removed: 0 })
      expect(readFileSync(exportConfig.certificatePath, 'utf8')).toBe('')
    })
  })
})
