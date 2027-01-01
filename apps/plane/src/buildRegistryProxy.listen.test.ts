/**
 * The registry shim's additional listen ports must serve the same TLS
 * context and handler as the primary port: in-network clients dial a bare
 * registry hostname on 443 while the edge route and the published port use
 * 5000. Certificates come from the openssl CLI in a temp directory.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:https'
import type { AddressInfo, Server as NetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createBuildRegistryServer, forwardBuildRegistryListenPort } from './buildRegistryProxy.js'

const SECRET = 'build-registry-credential-secret-for-tests-0123456789'
const HOSTNAME = 'registry.example.test'

function opensslAvailable(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'pipe' })
    return true
  } catch {
    // ignore: a missing openssl CLI only skips this integration suite
    return false
  }
}

const integration = opensslAvailable() ? describe : describe.skip

function listening(server: NetServer): Promise<number> {
  return new Promise((resolve, reject) => {
    if (server.listening) {
      resolve((server.address() as AddressInfo).port)
      return
    }
    server.once('error', reject)
    server.once('listening', () => resolve((server.address() as AddressInfo).port))
  })
}

integration('build registry additional listen ports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'build-registry-listen-'))
  let cert = ''
  let key = ''
  const closers: Array<() => void> = []

  beforeAll(() => {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '1',
        '-subj',
        `/CN=${HOSTNAME}`,
        '-addext',
        `subjectAltName=DNS:${HOSTNAME}`,
        '-keyout',
        'tls.key',
        '-out',
        'tls.crt',
      ],
      { cwd: dir, stdio: 'pipe' }
    )
    cert = readFileSync(join(dir, 'tls.crt'), 'utf8')
    key = readFileSync(join(dir, 'tls.key'), 'utf8')
  })

  afterAll(() => {
    for (const close of closers) close()
    rmSync(dir, { recursive: true, force: true })
  })

  function get(port: number): Promise<{ status: number; challenge: string }> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path: '/v2/',
          servername: HOSTNAME,
          headers: { host: HOSTNAME },
          ca: cert,
          agent: false,
        },
        (res) => {
          res.resume()
          resolve({
            status: res.statusCode ?? 0,
            challenge: String(res.headers['www-authenticate'] ?? ''),
          })
        }
      )
      req.on('error', reject)
      req.end()
    })
  }

  it('serves the same verified TLS identity and handler on the extra port', async () => {
    const server = createBuildRegistryServer({
      upstreamUrl: 'http://127.0.0.1:9',
      credentialSecret: SECRET,
      serviceName: 'build-registry',
      hostname: HOSTNAME,
      storageDir: dir,
      teamStorageQuotaBytes: 0,
      tokenTtlSeconds: 300,
      tls: { cert, key },
      currentRevisionForTeam: async () => 1,
    })
    server.listen(0, '127.0.0.1')
    closers.push(() => server.close())
    const primary = await listening(server)
    const forwarder = forwardBuildRegistryListenPort(server, 0, '127.0.0.1')
    closers.push(() => forwarder.close())
    const extra = await listening(forwarder)
    expect(extra).not.toBe(primary)

    const [viaPrimary, viaExtra] = await Promise.all([get(primary), get(extra)])
    expect(viaPrimary.status).toBe(401)
    expect(viaExtra.status).toBe(401)
    // The challenge is built by the shim itself, proving the extra port runs
    // the shim's handler over TLS rather than some other listener.
    expect(viaExtra.challenge).toBe(
      `Bearer realm="https://${HOSTNAME}/token",service="build-registry"`
    )
    expect(viaExtra.challenge).toBe(viaPrimary.challenge)
  })
})
