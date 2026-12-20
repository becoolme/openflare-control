// @vitest-environment node
import { createServer, request } from 'node:http'
import { PassThrough, Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error — plain .mjs modules, no types
import { createProxy } from '../server/proxy.mjs'

/** Spin a fake upstream that records the request and echoes canned
 * status/body. Returns its address + the last-seen request summary. */
async function fakeUpstream(echoStatus = 200, echoBody = 'upstream-body') {
  const seen = {
    headers: {} as IncomingMessage['headers'],
    body: Buffer.alloc(0),
    method: '',
    url: '',
  }
  const srv = createServer((req, res) => {
    seen.method = req.method ?? ''
    seen.url = req.url ?? ''
    seen.headers = req.headers
    const chunks = [] as Buffer[]
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      seen.body = Buffer.concat(chunks)
      res.writeHead(echoStatus, {
        'content-type': 'application/octet-stream',
        connection: 'upstream-sentinel',
      })
      res.end(echoBody)
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address() as { port: number }
  return { srv, url: `http://127.0.0.1:${port}`, seen }
}

/** Drive `proxy` with a synthetic req/res pair against the real
 * http machinery: a client-facing server plus a raw request. */
async function callProxy(
  proxy: (req: IncomingMessage, res: ServerResponse, target: string) => Promise<void>,
  { method = 'GET', target = '/api/v1/x', headers = {}, body = null as Buffer | null }
) {
  const result = { status: 0, headers: {} as IncomingMessage['headers'], body: Buffer.alloc(0) }
  const front = createServer((req, res) => {
    void proxy(req, res, target).catch((e) => {
      if (!res.headersSent) res.writeHead(500).end(String(e))
      else res.end()
    })
  })
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r))
  const { port } = front.address() as { port: number }
  await new Promise<void>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: target, method, headers }, (res) => {
      result.status = res.statusCode ?? 0
      result.headers = res.headers
      const chunks = [] as Buffer[]
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        result.body = Buffer.concat(chunks)
        resolve()
      })
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
  front.close()
  return result
}

/** Drive `proxy` directly with a readable request whose declared length may
 * disagree with the bytes actually produced — something node:http clients
 * cannot reliably express. */
async function callProxySynthetic(
  proxy: (req: IncomingMessage, res: ServerResponse, target: string) => Promise<void>,
  {
    method,
    headers,
    body = null as Buffer | null,
  }: { method: string; headers: Record<string, string>; body?: Buffer | null }
) {
  let bodySent = false
  const req = new Readable({
    read() {
      if (body && !bodySent) {
        bodySent = true
        this.push(body)
      }
      this.push(null)
    },
  }) as Readable & Partial<IncomingMessage>
  req.method = method
  req.headers = headers
  const res = new PassThrough() as PassThrough & Partial<ServerResponse> & { statusCode?: number }
  res.headersSent = false
  res.writeHead = ((status: number) => {
    res.statusCode = status
    res.headersSent = true
    return res
  }) as ServerResponse['writeHead']
  await proxy(req as IncomingMessage, res as ServerResponse, '/api/v1/x')
  return res
}

describe('createProxy', () => {
  it('streams a request body to upstream and the response back', async () => {
    const up = await fakeUpstream(201, 'ok-body')
    const proxy = createProxy({ planeUrl: up.url, adminToken: 'adm' })
    // A large-ish body proves the stream path (not a one-shot buffer).
    const payload = Buffer.alloc(5 * 1024 * 1024, 'x')
    const res = await callProxy(proxy, { method: 'PUT', body: payload })
    expect(res.status).toBe(201)
    expect(res.body.toString()).toBe('ok-body')
    expect(up.seen.body.equals(payload)).toBe(true)
    expect(up.seen.headers.authorization).toBe('Bearer adm')
    up.srv.close()
  })

  it('strips hop-by-hop headers, cookie and host — injects admin auth', async () => {
    const up = await fakeUpstream()
    const proxy = createProxy({ planeUrl: up.url, adminToken: 'adm' })
    const res = await callProxy(proxy, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'transfer-encoding': 'chunked',
        te: 'client-te-sentinel',
        connection: 'client-sentinel',
        'keep-alive': 'timeout=5',
        cookie: 'session=steal-me',
        authorization: 'Bearer attacker-controlled',
        host: 'spoofed.example',
        'x-openflare-client-ip': '203.0.113.9',
      },
      body: Buffer.from('{}'),
    })
    expect(res.status).toBe(200)
    expect(up.seen.headers.authorization).toBe('Bearer adm')
    expect(up.seen.headers.cookie).toBeUndefined()
    // Only the console's own sign-in call may relay a browser address.
    expect(up.seen.headers['x-openflare-client-ip']).toBeUndefined()
    // undici sets its own hop-by-hop headers for the upstream hop; what
    // matters is the client's values never leak through.
    expect(up.seen.headers.connection).not.toBe('client-sentinel')
    expect(up.seen.headers['keep-alive']).not.toBe('timeout=5')
    expect(up.seen.headers.te).not.toBe('client-te-sentinel')
    up.srv.close()
  })

  it('never relays client-controlled forwarding headers; the vouched address wins', async () => {
    const up = await fakeUpstream()
    const proxy = createProxy({ planeUrl: up.url, adminToken: 'adm' })
    const res = await callProxy(proxy, {
      method: 'GET',
      headers: {
        'x-forwarded-for': '9.9.9.9',
        forwarded: 'for=9.9.9.9;host=spoofed.example',
        'x-real-ip': '9.9.9.9',
        'x-forwarded-host': 'spoofed.example',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': '9.9.9.9',
        'true-client-ip': '9.9.9.9',
      },
    })
    expect(res.status).toBe(200)
    // The forged address is gone from every forwarding channel upstream …
    expect(up.seen.headers.forwarded).toBeUndefined()
    expect(up.seen.headers['x-real-ip']).toBeUndefined()
    expect(up.seen.headers['cf-connecting-ip']).toBeUndefined()
    expect(up.seen.headers['true-client-ip']).toBeUndefined()
    expect(up.seen.headers['x-forwarded-host']).toBeUndefined()
    expect(up.seen.headers['x-forwarded-proto']).toBeUndefined()
    // … and x-forwarded-for carries only the address the console itself
    // resolved for this hop (the real peer), never the client copy.
    expect(up.seen.headers['x-forwarded-for']).toBe('127.0.0.1')
    up.srv.close()
  })

  it('trustProxy mode still writes only the console-resolved address', async () => {
    const up = await fakeUpstream()
    const proxy = createProxy({ planeUrl: up.url, adminToken: 'adm', trustProxy: true })
    const res = await callProxy(proxy, {
      method: 'GET',
      headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.7' },
    })
    expect(res.status).toBe(200)
    // clientIp() picks the last inbound hop (what the front proxy appended);
    // the point is the rewrite — never a verbatim relay of the client header.
    expect(up.seen.headers['x-forwarded-for']).toBe('203.0.113.7')
    up.srv.close()
  })

  it('GET sends no body; upstream failure maps to 502', async () => {
    const up = await fakeUpstream()
    const proxy = createProxy({ planeUrl: up.url, adminToken: 'adm' })
    const res = await callProxy(proxy, { method: 'GET' })
    expect(res.status).toBe(200)
    expect(up.seen.body.length).toBe(0)
    up.srv.close()

    const dead = createProxy({ planeUrl: 'http://127.0.0.1:1', adminToken: 'adm' })
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let res2
    try {
      res2 = await callProxy(dead, { method: 'GET' })
      expect(logSpy).toHaveBeenCalledWith(
        '[openflare-console] proxied upstream request failed:',
        expect.any(Error)
      )
    } finally {
      logSpy.mockRestore()
    }
    expect(res2.status).toBe(502)
    expect(JSON.parse(res2.body.toString())).toEqual({
      data: null,
      error: { code: 'PLANE_UNAVAILABLE', message: 'the control plane is unreachable' },
    })
  })

  it('keeps an explicit unavailable message while omitting exception details', async () => {
    const dead = createProxy({
      planeUrl: 'http://127.0.0.1:1',
      adminToken: 'adm',
      unavailableCode: 'UPDATER_UNAVAILABLE',
      unavailableMessage: 'updater service is unavailable',
    })
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let res
    try {
      res = await callProxy(dead, { method: 'GET' })
    } finally {
      logSpy.mockRestore()
    }
    expect(res.status).toBe(502)
    expect(JSON.parse(res.body.toString()).error).toEqual({
      code: 'UPDATER_UNAVAILABLE',
      message: 'updater service is unavailable',
    })
  })

  it('never relays upstream hop-by-hop headers', async () => {
    const up = await fakeUpstream()
    const proxy = createProxy({ planeUrl: up.url, adminToken: 'adm' })
    const res = await callProxy(proxy, { method: 'GET' })
    // The fake upstream sends connection: upstream-sentinel; the proxy must
    // strip it so only the client-facing hop's own connection semantics apply.
    expect(res.headers.connection).not.toBe('upstream-sentinel')
    up.srv.close()
  })

  it('does not forward a stale content-length for a mismatched streamed body', async () => {
    const up = await fakeUpstream()
    const proxy = createProxy({ planeUrl: up.url, adminToken: 'adm' })
    await callProxySynthetic(proxy, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'content-length': '999' },
      body: Buffer.from('{}'),
    })
    expect(up.seen.body.toString()).toBe('{}')
    expect(up.seen.headers['content-length']).toBeUndefined()
    up.srv.close()
  })

  it('does not forward a client content-length on a GET request', async () => {
    const up = await fakeUpstream()
    const proxy = createProxy({ planeUrl: up.url, adminToken: 'adm' })
    await callProxySynthetic(proxy, {
      method: 'GET',
      headers: { 'content-length': '7' },
    })
    expect(up.seen.method).toBe('GET')
    expect(up.seen.body.length).toBe(0)
    expect(up.seen.headers['content-length']).toBeUndefined()
    up.srv.close()
  })

  it('drops upstream Set-Cookie headers instead of collapsing multiple values', async () => {
    const srv = createServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/plain',
        'set-cookie': ['first=one; Path=/', 'second=two; Path=/'],
      })
      res.end('ok')
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const { port } = srv.address() as { port: number }
    const proxy = createProxy({ planeUrl: `http://127.0.0.1:${port}`, adminToken: 'adm' })
    const res = await callProxy(proxy, { method: 'GET' })
    expect(res.status).toBe(200)
    expect(res.headers['set-cookie']).toBeUndefined()
    expect(res.body.toString()).toBe('ok')
    srv.close()
  })

  it('asks upstream for identity and drops stale length/encoding headers', async () => {
    // Even if an upstream ignored `accept-encoding: identity` and sent gzip,
    // undici decodes it — so the forwarded framing fields must not describe
    // the compressed bytes.
    const gz = gzipSync('decoded-payload')
    const srv = createServer((req, res) => {
      res.writeHead(200, {
        'content-encoding': 'gzip',
        'content-length': String(gz.length),
        'content-type': 'application/json',
      })
      res.end(gz)
      ;(srv as unknown as { seen: typeof req.headers }).seen = req.headers
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const { port } = srv.address() as { port: number }
    const proxy = createProxy({ planeUrl: `http://127.0.0.1:${port}`, adminToken: 'adm' })
    const res = await callProxy(proxy, { method: 'GET' })
    expect(res.status).toBe(200)
    expect(res.headers['content-encoding']).toBeUndefined()
    expect(res.headers['content-length']).toBeUndefined()
    expect(res.body.toString()).toBe('decoded-payload')
    const seen = (srv as unknown as { seen: IncomingMessage['headers'] }).seen
    expect(seen['accept-encoding']).toBe('identity')
    srv.close()
  })
})
