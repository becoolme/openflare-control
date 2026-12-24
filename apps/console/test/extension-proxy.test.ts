// @vitest-environment node
import { createServer, request } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
// @ts-expect-error — plain .mjs modules, no types
import {
  EXTENSION_CSP,
  extensionTargetUrl,
  proxyExtensionRequest,
} from '../server/extensionProxy.mjs'
import {
  blockedInternalNetworkHost,
  internalNetworkOnlyIp,
  resolveInternalExtensionHost,
  // @ts-expect-error — plain .mjs modules, no types
} from '../server/extensionNetwork.mjs'

async function fakeUpstream(handler?: (req: IncomingMessage, res: ServerResponse) => void) {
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
      if (handler) return handler(req, res)
      res.writeHead(200, { 'content-type': 'text/plain' }).end('extension-ok')
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address() as { port: number }
  return { srv, url: `http://127.0.0.1:${port}`, seen }
}

async function callProxy(options: {
  baseUrl: string
  suffix: string
  method?: string
  headers?: Record<string, string>
  body?: Buffer
  resolveHost?: (host: string) => Promise<Array<{ address: string; family: number }>>
  timeoutMs?: number
}) {
  const result = { status: 0, headers: {} as IncomingMessage['headers'], body: Buffer.alloc(0) }
  const front = createServer((req, res) => {
    void proxyExtensionRequest(req, res, {
      baseUrl: options.baseUrl,
      suffix: options.suffix,
      identity: 'signed-identity',
      extensionId: 'example',
      ...(options.resolveHost ? { resolveHost: options.resolveHost } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    }).catch((error) => {
      if (!res.headersSent) res.writeHead(500).end(String(error))
      else res.end()
    })
  })
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r))
  const { port } = front.address() as { port: number }
  await new Promise<void>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: options.suffix || '/',
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (res) => {
        result.status = res.statusCode ?? 0
        result.headers = res.headers
        const chunks = [] as Buffer[]
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          result.body = Buffer.concat(chunks)
          resolve()
        })
      }
    )
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
  front.close()
  return result
}

describe('extensionTargetUrl', () => {
  it('joins the remainder under a registered base path', () => {
    expect(
      extensionTargetUrl('http://example.internal/ui/', '/assets/app.js?x=1')?.toString()
    ).toBe('http://example.internal/ui/assets/app.js?x=1')
    expect(extensionTargetUrl('http://example.internal/ui/', '')?.toString()).toBe(
      'http://example.internal/ui/'
    )
  })

  it('rejects literal and encoded traversal or encoded slashes', () => {
    for (const suffix of [
      '/../admin',
      '/%2e%2e/admin',
      '/%252e%252e/admin',
      '/a/%2e/%2e/admin',
      '/a%2fb',
      '/a%5cb',
      '/%25252e%25252e/admin',
    ]) {
      expect(extensionTargetUrl('http://example.internal/ui/', suffix), suffix).toBeNull()
    }
  })
})

describe('internalNetworkOnlyIp', () => {
  it('admits loopback and private network addresses only', () => {
    for (const [address, allowed] of [
      ['127.0.0.1', true],
      ['10.0.0.8', true],
      ['172.16.0.8', true],
      ['192.168.1.8', true],
      ['100.64.0.8', true],
      ['::1', true],
      ['fd00::8', true],
      ['8.8.8.8', false],
      ['169.254.169.254', false],
      ['100.100.100.200', false],
      ['::ffff:8.8.8.8', false],
      ['::ffff:127.0.0.1', true],
      ['fe80::1', false],
    ] as const) {
      expect(internalNetworkOnlyIp(address), address).toBe(allowed)
    }
  })
})

describe('resolveInternalExtensionHost', () => {
  const answers =
    (...addresses: string[]) =>
    async () =>
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))

  it('returns the vetted answers when every one is internal', async () => {
    await expect(
      resolveInternalExtensionHost('extension.test', answers('10.0.0.5', '10.0.0.5', 'fd00::5'))
    ).resolves.toEqual([
      { address: '10.0.0.5', family: 4 },
      { address: 'fd00::5', family: 6 },
    ])
    await expect(resolveInternalExtensionHost('127.0.0.1')).resolves.toEqual([
      { address: '127.0.0.1', family: 4 },
    ])
  })

  it('refuses a name whose answers include any public or metadata address', async () => {
    for (const resolver of [
      answers('10.0.0.5', '8.8.8.8'),
      answers('169.254.169.254'),
      answers('::ffff:169.254.169.254'),
      answers('fe80::1'),
      answers(),
      async () => {
        throw Object.assign(new Error('nxdomain'), { code: 'ENOTFOUND' })
      },
    ]) {
      await expect(resolveInternalExtensionHost('extension.test', resolver)).rejects.toMatchObject({
        code: 'ERR_EXTENSION_TARGET_BLOCKED',
      })
    }
  })

  it('refuses metadata names and public IP literals without resolving', async () => {
    let resolved = 0
    const counting = async () => {
      resolved++
      return [{ address: '10.0.0.5', family: 4 }]
    }
    for (const host of [
      'metadata.google.internal',
      'METADATA.GOOGLE.INTERNAL.',
      '8.8.8.8',
      '[2001:db8::1]',
      '169.254.169.254',
      '',
    ]) {
      expect(blockedInternalNetworkHost(host), host).toBe(true)
      await expect(resolveInternalExtensionHost(host, counting), host).rejects.toMatchObject({
        code: 'ERR_EXTENSION_TARGET_BLOCKED',
      })
    }
    expect(resolved).toBe(0)
  })
})

describe('proxyExtensionRequest', () => {
  it('dials exactly the vetted address and keeps the registered Host', async () => {
    const up = await fakeUpstream()
    const port = new URL(up.url).port
    let asked = ''
    const result = await callProxy({
      baseUrl: `http://extension.test:${port}/ui/`,
      suffix: '/page',
      resolveHost: async (host) => {
        asked = host
        return [{ address: '127.0.0.1', family: 4 }]
      },
    })
    expect(result.status).toBe(200)
    expect(asked).toBe('extension.test')
    expect(up.seen.url).toBe('/ui/page')
    expect(up.seen.headers.host).toBe(`extension.test:${port}`)
    up.srv.close()
  })

  it('strips forwarding and host headers the browser supplies', async () => {
    const up = await fakeUpstream()
    await callProxy({
      baseUrl: up.url,
      suffix: '/',
      headers: {
        host: 'evil.example',
        forwarded: 'for=203.0.113.9',
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'https',
        'x-real-ip': '203.0.113.9',
        'cf-connecting-ip': '203.0.113.9',
        'x-openflare-user': 'admin',
      },
    })
    expect(up.seen.headers.host).toBe(new URL(up.url).host)
    for (const name of [
      'forwarded',
      'x-forwarded-host',
      'x-forwarded-proto',
      'x-real-ip',
      'cf-connecting-ip',
      'x-openflare-user',
    ]) {
      expect(up.seen.headers[name], name).toBeUndefined()
    }
    up.srv.close()
  })

  it('pins the console security headers over the extension response', async () => {
    const up = await fakeUpstream((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/html',
        'x-frame-options': 'ALLOWALL',
        'access-control-allow-origin': 'https://elsewhere.example',
        'access-control-allow-credentials': 'true',
        'referrer-policy': 'unsafe-url',
        'x-openflare-identity': 'echoed',
      })
      res.end('ok')
    })
    const result = await callProxy({ baseUrl: up.url, suffix: '/' })
    expect(result.headers['x-frame-options']).toBe('DENY')
    expect(result.headers['referrer-policy']).toBe('same-origin')
    expect(result.headers['x-content-type-options']).toBe('nosniff')
    expect(result.headers['access-control-allow-origin']).toBeUndefined()
    expect(result.headers['access-control-allow-credentials']).toBeUndefined()
    expect(result.headers['x-openflare-identity']).toBeUndefined()
    up.srv.close()
  })

  it('never lets a redirect leave the registered base on the extension origin', async () => {
    const cases: Array<[string, string | undefined]> = [
      ['/admin', undefined],
      ['../other/', undefined],
      ['/ui/deeper?y=2#top', '/ext/example/deeper?y=2#top'],
      ['https://elsewhere.example/landing', 'https://elsewhere.example/landing'],
    ]
    for (const [location, expected] of cases) {
      const up = await fakeUpstream((_req, res) => {
        res.writeHead(302, { location }).end()
      })
      const result = await callProxy({ baseUrl: `${up.url}/ui/`, suffix: '/start' })
      expect(result.status, location).toBe(302)
      expect(result.headers.location, location).toBe(expected)
      up.srv.close()
    }
  })

  it('answers 502 when the extension stops responding', async () => {
    const up = await fakeUpstream(() => {
      // never respond
    })
    const result = await callProxy({ baseUrl: up.url, suffix: '/', timeoutMs: 100 })
    expect(result.status).toBe(502)
    expect(JSON.parse(result.body.toString()).error.code).toBe('OF_EXTENSION_UNAVAILABLE')
    up.srv.closeAllConnections()
    up.srv.close()
  })

  it('sends only the minted identity and strips ambient browser credentials', async () => {
    const up = await fakeUpstream()
    const result = await callProxy({
      baseUrl: `${up.url}/ui/`,
      suffix: '/assets/app.js?x=1',
      headers: {
        cookie: 'of_session=steal-me',
        authorization: 'Bearer steal-me',
        'x-openflare-identity': 'forged',
        'x-openflare-console-request': '1',
        'x-forwarded-for': '203.0.113.9',
        'user-agent': 'browser-test',
      },
    })
    expect(result.status).toBe(200)
    expect(up.seen.url).toBe('/ui/assets/app.js?x=1')
    expect(up.seen.headers['x-openflare-identity']).toBe('signed-identity')
    expect(up.seen.headers.cookie).toBeUndefined()
    expect(up.seen.headers.authorization).toBeUndefined()
    expect(up.seen.headers['x-forwarded-for']).toBeUndefined()
    expect(up.seen.headers['x-openflare-console-request']).toBeUndefined()
    expect(up.seen.headers['user-agent']).toBe('browser-test')
    up.srv.close()
  })

  it('streams a POST body upstream', async () => {
    const up = await fakeUpstream()
    const payload = Buffer.alloc(1024 * 1024, 'x')
    const result = await callProxy({
      baseUrl: up.url,
      suffix: '/write',
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: payload,
    })
    expect(result.status).toBe(200)
    expect(up.seen.body.equals(payload)).toBe(true)
    up.srv.close()
  })

  it('removes extension cookie control and replaces upstream CSP', async () => {
    const up = await fakeUpstream((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/html',
        'set-cookie': ['extension=1; Path=/', 'other=2; Path=/'],
        'clear-site-data': '"cookies"',
        'content-security-policy': 'default-src *',
      })
      res.end('<html>extension</html>')
    })
    const result = await callProxy({ baseUrl: up.url, suffix: '/' })
    expect(result.status).toBe(200)
    expect(result.headers['set-cookie']).toBeUndefined()
    expect(result.headers['clear-site-data']).toBeUndefined()
    expect(result.headers['content-security-policy']).toBe(EXTENSION_CSP)
    expect(result.headers['content-security-policy']).not.toContain('default-src *')
    expect(result.headers['strict-transport-security']).toBeUndefined()
    expect(result.headers['service-worker-allowed']).toBeUndefined()
    up.srv.close()
  })

  it('rewrites redirects inside the registered base back into the console slot', async () => {
    const up = await fakeUpstream((_req, res) => {
      res.writeHead(302, { location: 'next?x=1' }).end()
    })
    const result = await callProxy({ baseUrl: `${up.url}/ui/`, suffix: '/start' })
    expect(result.status).toBe(302)
    expect(result.headers.location).toBe('/ext/example/next?x=1')
    up.srv.close()
  })

  it('rejects a target whose DNS answer leaves the internal network', async () => {
    const up = await fakeUpstream()
    const front = createServer((req, res) => {
      void proxyExtensionRequest(req, res, {
        baseUrl: 'http://extension.test/',
        suffix: '/',
        identity: 'signed-identity',
        extensionId: 'example',
        resolveHost: async () => {
          throw Object.assign(new Error('blocked'), { code: 'ERR_EXTENSION_TARGET_BLOCKED' })
        },
      })
    })
    await new Promise<void>((r) => front.listen(0, '127.0.0.1', r))
    const { port } = front.address() as { port: number }
    const response = await fetch(`http://127.0.0.1:${port}/`)
    expect(response.status).toBe(403)
    expect((await response.json()).error.code).toBe('OF_EXTENSION_TARGET_BLOCKED')
    front.close()
    up.srv.close()
  })

  it('does not forward requests with invalid paths upstream', async () => {
    const up = await fakeUpstream()
    const result = await callProxy({ baseUrl: up.url, suffix: '/%2e%2e/admin' })
    expect(result.status).toBe(400)
    expect(up.seen.url).toBe('')
    up.srv.close()
  })
})
