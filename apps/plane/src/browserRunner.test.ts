import { describe, expect, it, vi } from 'vitest'
import { browserRunRunnerSource } from './admin/browserRunner.js'

const runnerEntry = `data:text/javascript;base64,${Buffer.from(browserRunRunnerSource).toString(
  'base64'
)}`

const loadRunner = async () =>
  (await import(/* @vite-ignore */ runnerEntry)) as {
    default: {
      fetch(request: Request, env: Record<string, unknown>): Promise<Response>
    }
  }

async function authorize(token: string | null, expected: string | null) {
  const headers: Record<string, string> = {}
  if (token !== null) headers.authorization = `Bearer ${token}`
  const runner = await loadRunner()
  return runner.default.fetch(
    new Request('https://runner.example/__openflare/browser-run', {
      method: 'POST',
      headers,
      body: 'not json',
    }),
    { BROWSER_RUN_TOKEN: expected }
  )
}

describe('browser-run runner source escaping', () => {
  it('keeps the CDP newline escape intact through the outer template literal', () => {
    const backslash = String.fromCharCode(92)
    const match = browserRunRunnerSource.match(
      /location\.href \+ '([^']+)' \+ document\.readyState/
    )

    // browserRunRunnerSource is the worker source text. It must contain TWO
    // backslashes before n so evaluating that worker source produces a CDP
    // expression whose single-quoted string literal still carries an escaped
    // newline (\n), not a raw line break. A raw line break makes the page
    // expression itself syntactically invalid.
    expect(match?.[1]).toBe(`${backslash}${backslash}n`)
  })

  it('splits the evaluated href/state value on the runtime newline character', () => {
    const backslash = String.fromCharCode(92)
    const match = browserRunRunnerSource.match(/state\.split\("([^"]+)"\)/)

    // The page evaluates the escape above into one real newline in the
    // returned value, so the split delimiter in worker source is one escaped
    // newline. These two levels are easy to confuse; keep them pinned apart.
    expect(match?.[1]).toBe(`${backslash}n`)
  })
})

describe('browser-run runner token check', () => {
  const token = 'browser-run-token-0123456789abcdef'

  it('does not compare the token with !== or ==', () => {
    expect(browserRunRunnerSource).not.toMatch(/presented\s*[!=]==\s*env\.BROWSER_RUN_TOKEN/)
    expect(browserRunRunnerSource).not.toMatch(/env\.BROWSER_RUN_TOKEN\s*[!=]==/)
    expect(browserRunRunnerSource).toContain('crypto.subtle.digest')
  })

  it('accepts the correct token and then rejects the malformed body', async () => {
    const response = await authorize(token, token)
    // Reaching body parsing proves authentication passed; the body itself is
    // invalid so the request stops there without touching the browser.
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'invalid json' })
  })

  it('accepts the x-openflare-browser-run-token header', async () => {
    const runner = await loadRunner()
    const response = await runner.default.fetch(
      new Request('https://runner.example/__openflare/browser-run', {
        method: 'POST',
        headers: { 'x-openflare-browser-run-token': token },
        body: 'not json',
      }),
      { BROWSER_RUN_TOKEN: token }
    )
    expect(response.status).toBe(400)
  })

  it('rejects a wrong token, a short token and an empty token', async () => {
    for (const presented of [`${token}x`, token.slice(0, 20), '']) {
      const response = await authorize(presented, token)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'unauthorized' })
    }
    expect((await authorize(null, token)).status).toBe(401)
  })

  it('rejects every token when the runner has no configured secret', async () => {
    expect((await authorize(token, null)).status).toBe(401)
    expect((await authorize(token, '')).status).toBe(401)
  })
})

type FakeCdpMessage = {
  id?: number
  method?: string
  params?: Record<string, unknown>
  sessionId?: string
}

class FakeCdpSocket {
  readonly sent: FakeCdpMessage[] = []
  private readonly listeners = new Map<string, Set<(event: { data: string }) => void>>()

  constructor(
    private readonly paused?: {
      url: string
      resourceType?: string
    },
    private readonly output: {
      html?: string
      screenshot?: string
      pdf?: string
      cdpError?: { method: string; message: string }
      navigationError?: string
    } = {}
  ) {}

  addEventListener(type: string, listener: (event: { data: string }) => void) {
    let listeners = this.listeners.get(type)
    if (!listeners) {
      listeners = new Set()
      this.listeners.set(type, listeners)
    }
    listeners.add(listener)
  }

  accept() {}

  close() {}

  send(raw: string) {
    const message = JSON.parse(raw) as FakeCdpMessage
    this.sent.push(message)
    queueMicrotask(() => {
      const cdpError = this.output.cdpError
      if (cdpError && cdpError.method === message.method) {
        this.emit({ id: message.id, error: { message: cdpError.message } })
      } else {
        this.emit({ id: message.id, result: this.resultFor(message) })
      }
      if (message.method === 'Fetch.enable' && this.paused) {
        this.emit({
          method: 'Fetch.requestPaused',
          sessionId: message.sessionId,
          params: {
            requestId: 'intercepted-1',
            request: { url: this.paused.url, method: 'GET', headers: {} },
            resourceType: this.paused.resourceType ?? 'Image',
            frameId: 'frame-1',
          },
        })
      }
    })
  }

  private resultFor(message: FakeCdpMessage): Record<string, unknown> {
    if (message.method === 'Target.createTarget') return { targetId: 'target-1' }
    if (message.method === 'Target.attachToTarget') return { sessionId: 'session-1' }
    if (message.method === 'Page.navigate' && this.output.navigationError) {
      return { errorText: this.output.navigationError }
    }
    if (message.method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'frame-1' } } }
    }
    if (message.method === 'Runtime.evaluate') {
      const expression = String(message.params?.expression ?? '')
      if (expression.includes('location.href')) {
        return { result: { value: 'https://public.example/\ncomplete' } }
      }
      if (expression.includes('document.documentElement.outerHTML')) {
        return {
          result: { value: this.output.html ?? '<html><body>rendered</body></html>' },
        }
      }
    }
    if (message.method === 'Page.captureScreenshot') return { data: this.output.screenshot ?? '' }
    if (message.method === 'Page.printToPDF') return { data: this.output.pdf ?? '' }
    return {}
  }

  private emit(message: Record<string, unknown>) {
    const data = JSON.stringify(message)
    for (const listener of [...(this.listeners.get('message') ?? [])]) listener({ data })
  }
}

async function runEmbeddedQuickAction(
  input: Record<string, unknown>,
  paused?: { url: string; resourceType?: string },
  action: 'content' | 'screenshot' | 'pdf' = 'content',
  output: {
    html?: string
    screenshot?: string
    pdf?: string
    cdpError?: { method: string; message: string }
    navigationError?: string
  } = {}
) {
  const token = 'browser-run-token-0123456789abcdef'
  const socket = new FakeCdpSocket(paused, output)
  let browserConnects = 0
  const runner = await loadRunner()
  const response = await runner.default.fetch(
    new Request('https://runner.example/__openflare/browser-run', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ action, input }),
    }),
    {
      BROWSER_RUN_TOKEN: token,
      BROWSER: {
        fetch: async () => {
          browserConnects += 1
          return { status: 101, webSocket: socket }
        },
      },
    }
  )
  // Give interception verdicts (which are intentionally fire-and-forget) one
  // macrotask to be written before assertions inspect the fake socket.
  await new Promise((resolve) => setTimeout(resolve, 0))
  return {
    browserConnects,
    payload: (await response.json()) as Record<string, unknown>,
    response,
    sent: socket.sent,
  }
}

describe('browser-run runner egress guard', () => {
  it('rejects blocked initial URLs before opening the browser websocket', async () => {
    for (const url of [
      'http://127.0.0.1:8787/internal',
      'http://2130706433/internal',
      'http://192.168.1.10/internal',
      'http://[fd00:ec2::254]/metadata',
      'http://service.internal/',
      'http://of-sql.openflare.svc:8082/',
      'http://node-service/',
    ]) {
      const result = await runEmbeddedQuickAction({ url })
      expect(result.response.status, url).toBe(502)
      expect(String(result.payload.error), url).toContain(
        'blocked by the Browser Run egress policy'
      )
      expect(result.browserConnects, url).toBe(0)
    }
  })

  it('enables request-stage interception before navigation', async () => {
    const result = await runEmbeddedQuickAction({ url: 'https://public.example/' })
    expect(result.response.status).toBe(200)
    const methods = result.sent.map((message) => message.method)
    const enable = result.sent.find((message) => message.method === 'Fetch.enable')
    expect(enable?.params?.patterns).toEqual([{ urlPattern: '*', requestStage: 'Request' }])
    expect(methods.indexOf('Fetch.enable')).toBeGreaterThanOrEqual(0)
    expect(methods.indexOf('Fetch.enable')).toBeLessThan(methods.indexOf('Page.navigate'))
  })

  it('fails an intercepted redirect or subrequest to a blocked destination', async () => {
    const result = await runEmbeddedQuickAction(
      { url: 'https://public.example/' },
      { url: 'http://169.254.169.254/latest/meta-data', resourceType: 'Document' }
    )
    expect(result.response.status).toBe(200)
    const failed = result.sent.find((message) => message.method === 'Fetch.failRequest')
    expect(failed?.params).toEqual({ requestId: 'intercepted-1', errorReason: 'AccessDenied' })
    expect(result.sent.some((message) => message.method === 'Fetch.continueRequest')).toBe(false)
  })

  it('fails intercepted websocket traffic to cluster-internal names', async () => {
    const result = await runEmbeddedQuickAction(
      { url: 'https://public.example/' },
      { url: 'wss://of-sql.openflare.svc:8082/socket', resourceType: 'WebSocket' }
    )
    expect(result.response.status).toBe(200)
    expect(result.sent.some((message) => message.method === 'Fetch.failRequest')).toBe(true)
    expect(result.sent.some((message) => message.method === 'Fetch.continueRequest')).toBe(false)
  })

  it('continues an intercepted public subresource for a URL render', async () => {
    const result = await runEmbeddedQuickAction(
      { url: 'https://public.example/' },
      { url: 'https://cdn.example.com/app.js', resourceType: 'Script' }
    )
    expect(result.response.status).toBe(200)
    const continued = result.sent.find((message) => message.method === 'Fetch.continueRequest')
    expect(continued?.params).toEqual({ requestId: 'intercepted-1' })
    expect(result.sent.some((message) => message.method === 'Fetch.failRequest')).toBe(false)
  })

  it('denies even public network subrequests for inline HTML renders', async () => {
    const result = await runEmbeddedQuickAction(
      { html: '<html><body>inline</body></html>' },
      { url: 'https://cdn.example.com/app.js', resourceType: 'Script' }
    )
    expect(result.response.status).toBe(200)
    expect(result.sent.some((message) => message.method === 'Fetch.failRequest')).toBe(true)
    expect(result.sent.some((message) => message.method === 'Fetch.continueRequest')).toBe(false)
  })
})

describe('browser-run runner error boundary', () => {
  it('returns generic text for unexpected browser errors and logs the cause', async () => {
    const sensitive = 'browser backend dial 10.23.4.5:9222 refused'
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let result
    try {
      result = await runEmbeddedQuickAction(
        { url: 'https://public.example/' },
        undefined,
        'content',
        {
          cdpError: { method: 'Target.createTarget', message: sensitive },
        }
      )
      const logLine = String(logSpy.mock.calls[0]?.[0])
      expect(logLine).toContain('browser-run action failed')
      expect(logLine).toContain(sensitive)
    } finally {
      logSpy.mockRestore()
    }

    expect(result.response.status).toBe(502)
    expect(result.payload).toEqual({ error: 'browser run failed' })
    expect(JSON.stringify(result.payload)).not.toContain('10.23.4.5')
  })

  it('logs the browser error code of a failed navigation without returning it', async () => {
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let result
    let logged
    try {
      result = await runEmbeddedQuickAction(
        { url: 'https://public.example/' },
        undefined,
        'content',
        { navigationError: 'net::ERR_NAME_NOT_RESOLVED' }
      )
      logged = logSpy.mock.calls.map((call) => String(call[0]))
    } finally {
      logSpy.mockRestore()
    }

    expect(result.response.status).toBe(502)
    expect(result.payload).toEqual({ error: 'navigation failed' })
    expect(logged).toEqual([
      'browser-run action failed: navigation failed: net::ERR_NAME_NOT_RESOLVED',
    ])
  })
})

describe('browser-run runner memory bounds', () => {
  it('rejects an oversized request body before parsing it', async () => {
    const token = 'browser-run-token-0123456789abcdef'
    let browserConnects = 0
    const runner = await loadRunner()
    const response = await runner.default.fetch(
      new Request('https://runner.example/__openflare/browser-run', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          action: 'content',
          input: { html: 'x'.repeat(1024 * 1024) },
        }),
      }),
      {
        BROWSER_RUN_TOKEN: token,
        BROWSER: {
          fetch: async () => {
            browserConnects += 1
            return { status: 101, webSocket: new FakeCdpSocket() }
          },
        },
      }
    )

    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ error: 'request body too large' })
    expect(browserConnects).toBe(0)
  })

  it('accepts valid unicode HTML whose wire form is larger than 256 KiB', async () => {
    const html = `<html><body>${'界'.repeat(90_000)}</body></html>`
    const wire = JSON.stringify({ action: 'content', input: { html } })
    expect(Buffer.byteLength(wire, 'utf8')).toBeGreaterThan(256 * 1024)
    expect(Buffer.byteLength(wire, 'utf8')).toBeLessThan(1024 * 1024)

    const result = await runEmbeddedQuickAction({ html })
    expect(result.response.status).toBe(200)
  })

  it('rejects oversized HTML captures before serializing the result', async () => {
    const result = await runEmbeddedQuickAction(
      { html: '<html><body>capture</body></html>' },
      undefined,
      'content',
      { html: `<html>${'x'.repeat(16 * 1024 * 1024)}</html>` }
    )
    expect(result.response.status).toBe(502)
    expect(String(result.payload.error)).toContain(
      'content result exceeds the 16 MiB capture limit'
    )
  })

  it('rejects oversized screenshot and PDF captures before serializing them', async () => {
    // This base64 string decodes well beyond the 16 MiB artifact ceiling. The
    // runner must reject on the encoded length before embedding it in JSON.
    const oversizedBase64 = 'A'.repeat(23 * 1024 * 1024)
    for (const action of ['screenshot', 'pdf'] as const) {
      const result = await runEmbeddedQuickAction(
        { html: '<html><body>capture</body></html>' },
        undefined,
        action,
        action === 'screenshot' ? { screenshot: oversizedBase64 } : { pdf: oversizedBase64 }
      )
      expect(result.response.status, action).toBe(502)
      expect(String(result.payload.error), action).toContain(
        `${action} result exceeds the 16 MiB capture limit`
      )
    }
  })
})
