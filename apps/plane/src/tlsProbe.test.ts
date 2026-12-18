/**
 * TLS probe tests. The classification core is pure and fully driven here;
 * the network paths run against real loopback TLS servers whose certificates
 * are generated with the openssl CLI in a temp directory — no fixtures that
 * can silently expire, no network beyond loopback.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import tls from 'node:tls'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  classifyPeerCert,
  classifyResolutionFailure,
  classifyTransportError,
  filterProbeAddresses,
  parseCertTime,
  probeHostnameTls,
  summarizeAttemptFailures,
  type AttemptOutcome,
  type TlsProbeConfig,
} from './tlsProbe.js'
import { privateNetworkOrPublicIp } from './outboundUrl.js'

describe('parseCertTime', () => {
  it('parses the OpenSSL certificate time format', () => {
    expect(parseCertTime('Nov 11 14:47:51 2126 GMT')?.toISOString()).toBe(
      '2126-11-11T14:47:51.000Z'
    )
    expect(parseCertTime('Jan  1 00:00:00 2027 GMT')?.toISOString()).toBe(
      '2027-01-01T00:00:00.000Z'
    )
  })
  it('rejects malformed input instead of guessing', () => {
    for (const bad of [
      undefined,
      '',
      'yesterday',
      '2027-01-01T00:00:00Z',
      'Foo 11 14:47:51 2126 GMT',
    ]) {
      expect(parseCertTime(bad)).toBeNull()
    }
  })
})

const futureCert = {
  subject: { CN: 'probe.test.example' },
  issuer: { CN: 'Test CA' },
  valid_from: 'Jan  1 00:00:00 2020 GMT',
  valid_to: 'Jan  1 00:00:00 2127 GMT',
  subjectaltname: 'DNS:probe.test.example',
}

describe('classifyPeerCert', () => {
  const now = new Date('2026-01-15T00:00:00Z')

  it('passes a trusted, in-window, hostname-covering certificate', () => {
    const outcome = classifyPeerCert(
      'probe.test.example',
      futureCert,
      { authorized: true, authorizationError: null },
      now
    )
    expect(outcome.ok).toBe(true)
    expect(outcome.certExpiresAt?.toISOString()).toBe('2127-01-01T00:00:00.000Z')
  })

  it('fails an expired leaf before any chain verdict, even when authorized', () => {
    const expired = { ...futureCert, valid_to: 'Jun 30 12:00:00 2020 GMT' }
    const outcome = classifyPeerCert(
      'probe.test.example',
      expired,
      { authorized: true, authorizationError: null },
      now
    )
    expect(outcome.ok).toBe(false)
    expect(outcome.kind).toBe('cert-expired')
    expect(outcome.error).toContain('2020-06-30')
    expect(outcome.certExpiresAt?.toISOString()).toBe('2020-06-30T12:00:00.000Z')
  })

  it('maps CERT_HAS_EXPIRED mid-chain to cert-expired when the leaf is in window', () => {
    const outcome = classifyPeerCert(
      'probe.test.example',
      futureCert,
      { authorized: false, authorizationError: 'CERT_HAS_EXPIRED' },
      now
    )
    expect(outcome.kind).toBe('cert-expired')
    expect(outcome.error).toContain('chain')
  })

  it('detects the Traefik fallback certificate before chain/hostname verdicts', () => {
    const fallback = {
      subject: { CN: 'TRAEFIK DEFAULT CERT' },
      issuer: { CN: 'TRAEFIK DEFAULT CERT' },
      valid_to: 'Jan  1 00:00:00 2127 GMT',
    }
    const outcome = classifyPeerCert(
      'customer.example.com',
      fallback,
      { authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' },
      now
    )
    expect(outcome.kind).toBe('no-cert')
    expect(outcome.error).toContain('no certificate issued')
  })

  it('classifies a chain-valid certificate for the wrong names as cert-mismatch', () => {
    const outcome = classifyPeerCert(
      'customer.example.com',
      futureCert,
      { authorized: false, authorizationError: 'ERR_TLS_CERT_ALTNAME_INVALID' },
      now
    )
    expect(outcome.kind).toBe('cert-mismatch')
    expect(outcome.error).toContain('probe.test.example')
  })

  it('classifies self-signed and broken chains as cert-untrusted', () => {
    const selfSigned = classifyPeerCert(
      'probe.test.example',
      futureCert,
      { authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' },
      now
    )
    expect(selfSigned.kind).toBe('cert-untrusted')
    expect(selfSigned.error).toContain('self-signed')
    const broken = classifyPeerCert(
      'probe.test.example',
      futureCert,
      { authorized: false, authorizationError: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' },
      now
    )
    expect(broken.kind).toBe('cert-untrusted')
    expect(broken.error).not.toContain('self-signed')
  })

  it('treats authorized-without-coverage as mismatch even if the stack missed it', () => {
    const outcome = classifyPeerCert(
      'other.example.com',
      futureCert,
      { authorized: true, authorizationError: null },
      now
    )
    expect(outcome.kind).toBe('cert-mismatch')
  })

  it('treats a missing certificate as a TLS-layer failure, not a cert problem', () => {
    const outcome = classifyPeerCert(
      'probe.test.example',
      null,
      { authorized: false, authorizationError: null },
      now
    )
    expect(outcome.kind).toBe('tls')
  })

  it('reports an unreadable validity time without claiming success', () => {
    const outcome = classifyPeerCert(
      'probe.test.example',
      { ...futureCert, valid_to: 'not a date' },
      { authorized: true, authorizationError: null },
      now
    )
    expect(outcome.kind).toBe('other')
    expect(outcome.ok).toBe(false)
  })
})

const coded = (code: string) => Object.assign(new Error(code), { code })

describe('classifyResolutionFailure', () => {
  it('treats NXDOMAIN and empty record sets as definitive verdicts', () => {
    expect(classifyResolutionFailure([coded('ENOTFOUND')])).toEqual({
      code: 'ENOTFOUND',
      inconclusive: false,
    })
    expect(classifyResolutionFailure([coded('ENODATA'), coded('ENODATA')])).toEqual({
      code: 'ENODATA',
      inconclusive: false,
    })
    expect(classifyResolutionFailure([coded('ENODATA'), coded('ENOTFOUND')])).toEqual({
      code: 'ENOTFOUND',
      inconclusive: false,
    })
  })

  it('treats resolver timeouts, SERVFAIL and refusals as inconclusive', () => {
    for (const code of ['EAI_AGAIN', 'ETIMEOUT', 'ESERVFAIL', 'EREFUSED', 'ECONNREFUSED']) {
      expect(classifyResolutionFailure([coded(code)])).toEqual({ code, inconclusive: true })
    }
  })

  it('is inconclusive when any lookup failed transiently, even beside an empty answer', () => {
    expect(classifyResolutionFailure([coded('ENODATA'), coded('ETIMEOUT')])).toEqual({
      code: 'ETIMEOUT',
      inconclusive: true,
    })
  })

  it('is inconclusive for errors it cannot classify', () => {
    expect(classifyResolutionFailure([new Error('boom')])).toEqual({
      code: null,
      inconclusive: true,
    })
    expect(classifyResolutionFailure([])).toMatchObject({ inconclusive: true })
  })
})

describe('classifyTransportError', () => {
  it('keeps answers from the remote address as verdicts', () => {
    for (const code of ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH']) {
      expect(classifyTransportError(coded(code))).toEqual({ kind: 'connect', inconclusive: false })
    }
    expect(classifyTransportError(coded('EPROTO'))).toEqual({ kind: 'tls', inconclusive: false })
    expect(classifyTransportError(coded('ERR_SSL_WRONG_VERSION_NUMBER'))).toEqual({
      kind: 'tls',
      inconclusive: false,
    })
  })

  it('treats local network faults as inconclusive', () => {
    for (const code of ['ENETUNREACH', 'EADDRNOTAVAIL', 'ENETDOWN', 'EMFILE']) {
      expect(classifyTransportError(coded(code))).toEqual({ kind: 'connect', inconclusive: true })
    }
  })

  it('treats resolver codes by their meaning and walks nested causes', () => {
    expect(classifyTransportError(coded('ENOTFOUND'))).toEqual({ kind: 'dns', inconclusive: false })
    expect(classifyTransportError(coded('EAI_AGAIN'))).toEqual({ kind: 'dns', inconclusive: true })
    expect(
      classifyTransportError(Object.assign(new Error('wrapped'), { cause: coded('ENETUNREACH') }))
    ).toEqual({ kind: 'connect', inconclusive: true })
    expect(classifyTransportError(new Error('mystery'))).toEqual({
      kind: 'other',
      inconclusive: false,
    })
  })
})

describe('filterProbeAddresses', () => {
  const mixed = [
    '1.1.1.1',
    '2606:4700:4700::1111',
    '127.0.0.1',
    '::1',
    '10.0.0.5',
    '172.31.42.250',
    '192.168.1.10',
    '100.100.100.200',
    '169.254.169.254',
    'fd00::1',
    'fe80::1',
  ]

  it('keeps only globally routable addresses by default', () => {
    expect(filterProbeAddresses(mixed)).toEqual(['1.1.1.1', '2606:4700:4700::1111'])
  })

  it('widens to private-network addresses under the operator opt-out guard, still blocking loopback, link-local and metadata', () => {
    expect(filterProbeAddresses(mixed, privateNetworkOrPublicIp)).toEqual([
      '1.1.1.1',
      '2606:4700:4700::1111',
      '10.0.0.5',
      '172.31.42.250',
      '192.168.1.10',
      'fd00::1',
    ])
  })

  it('keeps every address under a permissive test guard', () => {
    expect(filterProbeAddresses(mixed, () => true)).toEqual(mixed)
  })
})

describe('summarizeAttemptFailures', () => {
  const attempt = (kind: AttemptOutcome['kind'], inconclusive = false): AttemptOutcome => ({
    ok: false,
    kind,
    error: `${kind} failure`,
    certExpiresAt: null,
    inconclusive,
  })

  it('is inconclusive only when every address failed locally', () => {
    const result = summarizeAttemptFailures([attempt('connect', true), attempt('connect', true)])
    expect(result).toMatchObject({ ok: false, kind: 'connect', inconclusive: true })
  })

  it('lets any conclusive failure decide over local faults on other addresses', () => {
    const result = summarizeAttemptFailures([attempt('connect', true), attempt('timeout')])
    expect(result).toEqual({
      ok: false,
      kind: 'timeout',
      error: 'timeout failure',
      certExpiresAt: null,
    })
  })

  it('reports the most diagnostic conclusive failure', () => {
    expect(summarizeAttemptFailures([attempt('connect'), attempt('cert-mismatch')]).kind).toBe(
      'cert-mismatch'
    )
  })
})

// --- integration: real handshakes against loopback TLS servers -------------

function opensslAvailable(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

const integration = opensslAvailable() ? describe : describe.skip

integration('probeHostnameTls integration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlsprobe-'))
  let caPem: string
  let serverPem: string
  let serverKey: string
  let wrongNamePem: string
  let wrongNameKey: string
  let fallbackPem: string
  let fallbackKey: string

  const servers: tls.Server[] = []
  const nets: net.Server[] = []

  async function serveTls(certPem: string, keyPem: string): Promise<number> {
    const server = tls.createServer({ cert: certPem, key: keyPem }, (socket) => socket.end())
    servers.push(server)
    return listenPort(server)
  }
  function listenPort(server: net.Server): Promise<number> {
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
    })
  }
  function config(port: number, extra: Partial<TlsProbeConfig> = {}): TlsProbeConfig {
    // The integration servers listen on loopback, which the default
    // globally-routable guard correctly refuses — these hermetic tests inject
    // the permissive guard explicitly through the test-only seam.
    return { timeoutMs: 3000, port, addressGuard: () => true, ...extra }
  }

  beforeAll(() => {
    const run = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' })
    // CA and a localhost server certificate signed by it.
    run([
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      'ca-key.pem',
      '-out',
      'ca.pem',
      '-days',
      '3650',
      '-nodes',
      '-subj',
      '/CN=Probe Test CA',
    ])
    writeFileSync(join(dir, 'localhost.ext'), 'subjectAltName=DNS:localhost\n')
    run([
      'req',
      '-newkey',
      'rsa:2048',
      '-keyout',
      'srv-key.pem',
      '-out',
      'srv.csr',
      '-nodes',
      '-subj',
      '/CN=localhost',
    ])
    run([
      'x509',
      '-req',
      '-in',
      'srv.csr',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca-key.pem',
      '-CAcreateserial',
      '-out',
      'srv.pem',
      '-days',
      '3650',
      '-extfile',
      'localhost.ext',
    ])
    // A second certificate for a different name, same CA — the mismatch case.
    writeFileSync(join(dir, 'wrong.ext'), 'subjectAltName=DNS:wrong-name.example\n')
    run([
      'req',
      '-newkey',
      'rsa:2048',
      '-keyout',
      'wrong-key.pem',
      '-out',
      'wrong.csr',
      '-nodes',
      '-subj',
      '/CN=wrong-name.example',
    ])
    run([
      'x509',
      '-req',
      '-in',
      'wrong.csr',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca-key.pem',
      '-CAcreateserial',
      '-out',
      'wrong.pem',
      '-days',
      '3650',
      '-extfile',
      'wrong.ext',
    ])
    // The edge fallback shape: self-signed, CN "TRAEFIK DEFAULT CERT".
    run([
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      'fb-key.pem',
      '-out',
      'fb.pem',
      '-days',
      '3650',
      '-nodes',
      '-subj',
      '/CN=TRAEFIK DEFAULT CERT',
    ])
    caPem = readFileSync(join(dir, 'ca.pem'), 'utf8')
    serverPem = readFileSync(join(dir, 'srv.pem'), 'utf8')
    serverKey = readFileSync(join(dir, 'srv-key.pem'), 'utf8')
    wrongNamePem = readFileSync(join(dir, 'wrong.pem'), 'utf8')
    wrongNameKey = readFileSync(join(dir, 'wrong-key.pem'), 'utf8')
    fallbackPem = readFileSync(join(dir, 'fb.pem'), 'utf8')
    fallbackKey = readFileSync(join(dir, 'fb-key.pem'), 'utf8')
  })

  afterAll(() => {
    for (const server of servers) server.close()
    for (const server of nets) server.close()
  })

  it('reports ACTIVE for a valid handshake with chain, window and coverage', async () => {
    const port = await serveTls(serverPem, serverKey)
    const result = await probeHostnameTls('localhost', config(port, { ca: caPem }))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.certExpiresAt.getTime()).toBeGreaterThan(Date.now())
    }
  })

  it('refuses to dial a hostname that resolves only to non-public addresses, without connecting at all', async () => {
    // Regression pairing: the same loopback server must see no connection
    // under the default guard, and a handshake once the hermetic lane opts
    // out through the injected guard.
    let connections = 0
    const server = tls.createServer({ cert: serverPem, key: serverKey }, (socket) => socket.end())
    // Count at the TCP layer: a refused probe must not even dial, and the
    // raw connection event cannot race the client's secureConnect.
    server.on('connection', () => {
      connections += 1
    })
    servers.push(server)
    const port = await listenPort(server)

    const blocked = await probeHostnameTls('localhost', { timeoutMs: 3000, port, ca: caPem })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.kind).toBe('blocked')
      expect(blocked.error).toContain('non-public')
      expect(blocked.certExpiresAt).toBeNull()
      expect(blocked.inconclusive).toBeUndefined()
    }
    expect(connections).toBe(0)

    const allowed = await probeHostnameTls('localhost', config(port, { ca: caPem }))
    expect(allowed.ok).toBe(true)
    expect(connections).toBeGreaterThan(0)
  })

  it('reports cert-untrusted when the CA is not in the trust set', async () => {
    const port = await serveTls(serverPem, serverKey)
    const result = await probeHostnameTls('localhost', config(port))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.kind).toBe('cert-untrusted')
      expect(result.certExpiresAt).toBeInstanceOf(Date)
    }
  })

  it('reports cert-mismatch for a trusted certificate naming someone else', async () => {
    const port = await serveTls(wrongNamePem, wrongNameKey)
    const result = await probeHostnameTls('localhost', config(port, { ca: caPem }))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.kind).toBe('cert-mismatch')
      expect(result.error).toContain('wrong-name.example')
    }
  })

  it('reports no-cert for the edge fallback certificate shape', async () => {
    const port = await serveTls(fallbackPem, fallbackKey)
    const result = await probeHostnameTls('localhost', config(port, { ca: caPem }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('no-cert')
  })

  it('reports connect when nothing listens at the resolved address', async () => {
    // Grab a port and release it so nothing listens there.
    const probe = net.createServer()
    nets.push(probe)
    const port = await listenPort(probe)
    probe.close()
    await new Promise((resolve) => setTimeout(resolve, 50))
    const result = await probeHostnameTls('localhost', config(port))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('connect')
  })

  it('reports timeout when the peer accepts TCP but never speaks TLS', async () => {
    const server = net.createServer(() => {
      // Accept and stall forever — the probe's own deadline must decide.
    })
    nets.push(server)
    const port = await listenPort(server)
    const result = await probeHostnameTls('localhost', config(port, { timeoutMs: 700 }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('timeout')
  })

  it('reports tls when the peer answers garbage instead of a handshake', async () => {
    const server = net.createServer((socket) => {
      // Answer garbage but keep the socket open — an immediate close can race
      // the TLS-layer parse error into a bare reset.
      socket.on('data', () => socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'))
    })
    nets.push(server)
    const port = await listenPort(server)
    const result = await probeHostnameTls('localhost', config(port))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('tls')
  })

  it('reports dns for a hostname that cannot resolve', async () => {
    const result = await probeHostnameTls('nonexistent.invalid', config(443, { timeoutMs: 2000 }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('dns')
  })
})
