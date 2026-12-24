/**
 * Source of the platform-managed Browser Run runner worker. The worker is
 * deployed into the target team and is the only component that touches the
 * tenant's `env.BROWSER` binding. The cell-controller invokes the fixed
 * `/__openflare/browser-run` route through tenant ingress; bearer-style token
 * validation keeps the route from becoming a public browser-as-a-service if
 * the internal hostname is manually replayed at the edge.
 */
export const BROWSER_RUN_RUNNER_NAME = 'sys-browser-run-runner'
export const BROWSER_RUN_TOKEN_VAR = 'BROWSER_RUN_TOKEN'

/**
 * Self-contained public-egress classifier embedded in the runner bundle. This
 * intentionally mirrors apps/plane/src/outboundUrl.ts plus Browser Run's
 * unqualified/cluster-name denial; workerd cannot import the plane module, so
 * browserRunner.test.ts pins the behavioral parity instead.
 */
export const browserRunRunnerEgressSource = `class PublicBrowserRunError extends Error {
  constructor(message, logDetail) {
    super(message)
    this.logDetail = logDetail
  }
}

// message is returned to the caller; logDetail only ever reaches the runner log.
function publicBrowserRunError(message, logDetail) {
  return new PublicBrowserRunError(message, logDetail)
}

function unbracketIpLiteral(hostname) {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname
}

function ipv4Hextets(address) {
  const parts = address.split(".").map((part) => Number(part))
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null
  const a = parts[0], b = parts[1], c = parts[2], d = parts[3]
  return [(a << 8) | b, (c << 8) | d]
}

function ipv6Hextets(input) {
  if (input.includes("%")) return null
  let address = input.toLowerCase()
  const lastColon = address.lastIndexOf(":")
  const lastPart = address.slice(lastColon + 1)
  if (lastPart.includes(".")) {
    const ipv4 = ipv4Hextets(lastPart)
    if (!ipv4) return null
    address = address.slice(0, lastColon + 1) + ipv4[0].toString(16) + ":" + ipv4[1].toString(16)
  }
  const sides = address.split("::")
  if (sides.length > 2) return null
  const parseSide = (side) =>
    side.length === 0
      ? []
      : side.split(":").map((part) => {
          if (!/^[0-9a-f]{1,4}$/.test(part)) return -1
          return Number.parseInt(part, 16)
        })
  const left = parseSide(sides[0] || "")
  const right = parseSide(sides[1] || "")
  if (left.includes(-1) || right.includes(-1)) return null
  if (sides.length === 1) return left.length === 8 ? left : null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return left.concat(Array.from({ length: missing }, () => 0), right)
}

function globallyRoutableIp(address) {
  const normalizedAddress = unbracketIpLiteral(address)
  const parts = normalizedAddress.split(".").map((part) => Number(part))
  if (ipv4Hextets(normalizedAddress)) {
    const a = parts[0] || 0, b = parts[1] || 0
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && [0, 2].includes(parts[2])) ||
      (a === 192 && b === 31 && parts[2] === 196) ||
      (a === 192 && b === 52 && parts[2] === 193) ||
      (a === 192 && b === 88 && parts[2] === 99) ||
      (a === 192 && b === 175 && parts[2] === 48) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && parts[2] === 100) ||
      (a === 203 && b === 0 && parts[2] === 113)
    )
  }
  const hextets = ipv6Hextets(normalizedAddress)
  if (!hextets) return false
  const a = hextets[0] || 0, b = hextets[1] || 0, c = hextets[2] || 0, d = hextets[3] || 0
  const e = hextets[4] || 0, f = hextets[5] || 0, g = hextets[6] || 0, h = hextets[7] || 0
  const ipv4Mapped = a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff
  if ((a & 0xe000) !== 0x2000) return false
  return !(
    hextets.every((part) => part === 0) ||
    (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && g === 0 && h === 1) ||
    ipv4Mapped ||
    (a & 0xfe00) === 0xfc00 ||
    (a & 0xffc0) === 0xfe80 ||
    (a & 0xff00) === 0xff00 ||
    (a === 0x0064 && b === 0xff9b) ||
    a === 0x2002 ||
    (a === 0x2001 && b === 0) ||
    (a === 0x2001 && b === 0x0002) ||
    (a === 0x2001 && (b & 0xfff0) === 0x0020) ||
    (a === 0x2001 && b === 0x0db8)
  )
}

const cloudMetadataHostnames = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
])

function normalizeHostname(hostname) {
  return unbracketIpLiteral(String(hostname).toLowerCase().replace(/(?<!\\.)\\.+$/, ""))
}

function loopbackOrMetadataHostname(hostname) {
  const lower = normalizeHostname(hostname)
  return lower === "localhost" || lower.endsWith(".localhost") || cloudMetadataHostnames.has(lower)
}

function internalHostname(hostname) {
  const lower = normalizeHostname(hostname)
  return (
    loopbackOrMetadataHostname(lower) ||
    lower.endsWith(".internal") ||
    lower.endsWith(".local") ||
    lower.endsWith(".lan") ||
    lower.endsWith(".home.arpa")
  )
}

function isIpLiteral(hostname) {
  return ipv4Hextets(hostname) !== null || ipv6Hextets(hostname) !== null
}

function publicEgressBlockedHost(hostname) {
  const host = normalizeHostname(hostname)
  if (!host) return true
  if (internalHostname(host)) return true
  if (isIpLiteral(host)) return !globallyRoutableIp(host)
  return host.includes(":") || host.includes("%")
}

function browserRunBlockedEgressHost(hostname) {
  if (publicEgressBlockedHost(hostname)) return true
  const host = normalizeHostname(hostname)
  if (!host || isIpLiteral(host)) return false
  return (
    !host.includes(".") ||
    host.endsWith(".svc") ||
    host.endsWith(".svc.cluster.local") ||
    host.endsWith(".cluster.local")
  )
}

function assertPublicEgressUrl(raw, label, allowWebSocket) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw publicBrowserRunError(label + " URL is invalid")
  }
  const webSocketScheme = url.protocol === "ws:" || url.protocol === "wss:"
  if (url.protocol !== "http:" && url.protocol !== "https:" && !(allowWebSocket && webSocketScheme)) {
    throw publicBrowserRunError(label + " URL scheme is not allowed")
  }
  if (browserRunBlockedEgressHost(url.hostname)) {
    throw publicBrowserRunError(label + " host is blocked by the Browser Run egress policy")
  }
  return url
}

function interceptionBlockReason(params, networkDisabled) {
  const request = params && params.request
  const raw = request && request.url
  if (typeof raw !== "string" || raw.length === 0) return "intercepted request is missing its URL"
  let url
  try {
    url = new URL(raw)
  } catch {
    return "intercepted request URL is invalid"
  }
  // data: and blob: never leave the browser. Every other scheme is network-
  // capable in this engine surface, so inline HTML may use neither it nor a
  // public WebSocket/HTTP endpoint.
  if (url.protocol === "data:" || url.protocol === "blob:") return null
  if (networkDisabled) return "inline HTML network access is disabled by the Browser Run egress policy"
  try {
    assertPublicEgressUrl(raw, "intercepted request", true)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function settleInterceptedRequest(cdp, sessionId, params, networkDisabled) {
  const requestId = params && params.requestId
  if (typeof requestId !== "string" || requestId.length === 0) return
  const reason = interceptionBlockReason(params, networkDisabled)
  if (reason) {
    void cdp.sendNow("Fetch.failRequest", { requestId, errorReason: "AccessDenied" }, sessionId).catch(() => {})
  } else {
    void cdp.sendNow("Fetch.continueRequest", { requestId }, sessionId).catch(() => {})
  }
}

async function installEgressGuard(cdp, sessionId, input) {
  const networkDisabled = typeof input.html === "string" && input.html.length > 0
  cdp.onEvent("Fetch.requestPaused", sessionId, (params) => {
    settleInterceptedRequest(cdp, sessionId, params, networkDisabled)
  })
  // Request-stage interception covers the first navigation, every redirect
  // hop (the browser issues each redirected request through the same network
  // path), and parser/script-initiated subrequests before they reach egress.
  await cdp.send(
    "Fetch.enable",
    { patterns: [{ urlPattern: "*", requestStage: "Request" }] },
    sessionId
  )
}
`

export const browserRunRunnerSource = `${browserRunRunnerEgressSource}

const ACTIONS = new Set(["content", "screenshot", "pdf"])
// Bound the body before JSON parsing without rejecting valid input: the
// 128 KiB html check below is a JavaScript string-length check, and UTF-8 or
// JSON escaping can make a valid maximum-size document several times larger
// on the wire.
const MAX_REQUEST_BODY_BYTES = 1024 * 1024
const MAX_RESULT_BODY_BYTES = 16 * 1024 * 1024

const textEncoder = new TextEncoder()

const tokenDigest = async (value) => {
  const bytes = textEncoder.encode(value)
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
}

// Hash both sides to a fixed 32 bytes and walk every byte. Digesting hides
// the token length and the XOR pass makes the compared duration independent
// of a matching prefix.
const tokenMatches = async (presented, expected) => {
  if (typeof presented !== "string" || typeof expected !== "string") return false
  if (!presented || !expected) return false
  const [a, b] = await Promise.all([tokenDigest(presented), tokenDigest(expected)])
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  })

function decodedBase64Bytes(value) {
  let padding = 0
  if (value.endsWith("==")) padding = 2
  else if (value.endsWith("=")) padding = 1
  return Math.max(0, Math.floor((value.length * 3) / 4) - padding)
}

function utf8ByteLength(value, limit) {
  let bytes = 0
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const low = value.charCodeAt(index + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4
        index++
      } else bytes += 3
    } else bytes += 3
    if (bytes > limit) return bytes
  }
  return bytes
}

function assertResultBodySize(action, encoding, body) {
  const bytes = encoding === "base64" ? decodedBase64Bytes(body) : utf8ByteLength(body, MAX_RESULT_BODY_BYTES + 1)
  if (bytes > MAX_RESULT_BODY_BYTES) {
    throw publicBrowserRunError(action + " result exceeds the 16 MiB capture limit")
  }
}

async function readBoundedRequestText(request, maxBytes) {
  const declared = request.headers.get("content-length")
  if (declared !== null) {
    const length = Number(declared)
    if (Number.isFinite(length) && length > maxBytes) return null
  }
  if (!request.body) {
    const text = await request.text()
    return textEncoder.encode(text).byteLength > maxBytes ? null : text
  }
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ""
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    bytes += part.value.byteLength
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => {})
      return null
    }
    text += decoder.decode(part.value, { stream: true })
  }
  text += decoder.decode()
  return text
}

class CdpClient {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    this.eventListeners = new Map()
    this.eventHandlers = new Map()
    this.chain = Promise.resolve()
    socket.addEventListener("message", (event) => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      if (message.id !== undefined) {
        const pending = this.pending.get(message.id)
        if (!pending) return
        this.pending.delete(message.id)
        clearTimeout(pending.timer)
        if (message.error) pending.reject(new Error(message.error.message || "CDP error"))
        else pending.resolve(message.result || {})
        return
      }
      const handlers = this.eventHandlers.get(message.method)
      if (handlers) {
        for (const handler of [...handlers]) {
          if (!handler.sessionId || handler.sessionId === message.sessionId) {
            try {
              handler.handler(message.params || {})
            } catch {}
          }
        }
      }
      const listeners = this.eventListeners.get(message.method)
      if (!listeners) return
      for (const listener of [...listeners]) {
        if (!listener.sessionId || listener.sessionId === message.sessionId) {
          this.eventListeners.get(message.method).delete(listener)
          clearTimeout(listener.timer)
          listener.resolve(message.params || {})
        }
      }
    })
    const failAll = () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error("CDP websocket closed"))
      }
      this.pending.clear()
    }
    socket.addEventListener("close", failAll)
    socket.addEventListener("error", failAll)
  }

  waitEvent(method, sessionId, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const listener = { sessionId, resolve, timer: null }
      listener.timer = setTimeout(() => {
        this.eventListeners.get(method)?.delete(listener)
        reject(new Error(method + " timed out"))
      }, timeoutMs)
      let listeners = this.eventListeners.get(method)
      if (!listeners) {
        listeners = new Set()
        this.eventListeners.set(method, listeners)
      }
      listeners.add(listener)
    })
  }

  onEvent(method, sessionId, handler) {
    let handlers = this.eventHandlers.get(method)
    if (!handlers) {
      handlers = new Set()
      this.eventHandlers.set(method, handlers)
    }
    handlers.add({ sessionId, handler })
  }

  send(method, params = {}, sessionId) {
    const run = this.chain.then(() => this.sendNow(method, params, sessionId))
    this.chain = run.catch(() => {})
    return run
  }

  sendNow(method, params, sessionId) {
    const id = this.nextId++
    const message = { id, method, params }
    if (sessionId) message.sessionId = sessionId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(method + " timed out"))
      }, 15000)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.socket.send(JSON.stringify(message))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  close() {
    try {
      this.socket.close(1000, "done")
    } catch {}
  }
}

async function connectCdp(env) {
  if (!env.BROWSER) throw new Error("BROWSER binding is missing")
  const response = await env.BROWSER.fetch("http://browser/v1/devtools/browser", {
    headers: { upgrade: "websocket" },
  })
  const socket = response.webSocket
  if (response.status !== 101 || !socket) throw new Error("browser websocket connect failed")
  socket.accept()
  return new CdpClient(socket)
}

function assertInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw publicBrowserRunError("input must be an object")
  const hasUrl = typeof input.url === "string" && input.url.length > 0
  const hasHtml = typeof input.html === "string" && input.html.length > 0
  if (hasUrl === hasHtml) throw publicBrowserRunError("exactly one of url or html is required")
  if (hasUrl) {
    if (input.url.length > 2048) throw publicBrowserRunError("url is too long")
    assertPublicEgressUrl(input.url, "url", false)
  }
  if (hasHtml && input.html.length > 128 * 1024) throw publicBrowserRunError("html exceeds 128 KiB")
}

async function evaluate(cdp, sessionId, expression) {
  const result = await cdp.send(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    sessionId
  )
  if (result.exceptionDetails) throw publicBrowserRunError("page evaluation failed")
  return result.result ? result.result.value : undefined
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForReady(cdp, sessionId, timeoutMs, expectNavigation = false) {
  const deadline = Date.now() + Math.min(Math.max(timeoutMs || 10000, 1000), 25000)
  for (;;) {
    let state
    try {
      // This source is itself inside a TypeScript template literal. Four
      // backslashes here become two in the deployed worker, so the CDP
      // expression text still contains a backslash-n escape inside its
      // single-quoted string literal. One fewer level lets the runner pass
      // a raw newline to the engine, which is an unterminated JS string.
      state = await evaluate(cdp, sessionId, "location.href + '\\\\n' + document.readyState")
    } catch {
      state = undefined
    }
    const [href, ready] = typeof state === "string" ? state.split("\\n") : ["", ""]
    if (href.startsWith("chrome-error://")) throw publicBrowserRunError("navigation failed", href)
    const committed = !expectNavigation || (href && href !== "about:blank")
    if (committed && ready === "complete") return
    if (Date.now() > deadline) {
      throw publicBrowserRunError("page load timed out", "ready=" + (ready || "unknown") + " committed=" + Boolean(committed))
    }
    await sleep(100)
  }
}

async function preparePage(cdp, sessionId, input) {
  await cdp.send("Runtime.enable", {}, sessionId)
  await cdp.send("Page.enable", {}, sessionId)
  const viewport = input.viewport && typeof input.viewport === "object" ? input.viewport : {}
  const width = Math.min(Math.max(Number(viewport.width) || 1280, 320), 3840)
  const height = Math.min(Math.max(Number(viewport.height) || 720, 320), 2160)
  await cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { width, height, deviceScaleFactor: 1, mobile: false },
    sessionId
  )
  await installEgressGuard(cdp, sessionId, input)
  if (input.url) {
    const navigation = await cdp.send("Page.navigate", { url: input.url }, sessionId)
    if (navigation.errorText) throw publicBrowserRunError("navigation failed", navigation.errorText)
  } else {
    const tree = await cdp.send("Page.getFrameTree", {}, sessionId)
    const frameId = tree.frameTree && tree.frameTree.frame && tree.frameTree.frame.id
    if (!frameId) throw new Error("page frame unavailable")
    await cdp.send("Page.setDocumentContent", { frameId, html: input.html }, sessionId)
  }
  await waitForReady(cdp, sessionId, input.timeout, Boolean(input.url))
  if (input.waitForTimeout) await sleep(Math.min(Number(input.waitForTimeout) || 0, 5000))
}

async function runAction(env, action, input) {
  assertInput(input)
  const cdp = await connectCdp(env)
  let targetId
  try {
    await cdp.send("Target.setAutoAttach", { autoAttach: false, flatten: true })
    const created = await cdp.send("Target.createTarget", { url: "about:blank" })
    targetId = created.targetId
    if (!targetId) throw new Error("browser target unavailable")
    const attached = await cdp.send("Target.attachToTarget", { targetId, flatten: true })
    const sessionId = attached.sessionId
    if (!sessionId) throw new Error("browser session unavailable")
    await preparePage(cdp, sessionId, input)

    if (action === "content") {
      const html = await evaluate(cdp, sessionId, "document.documentElement.outerHTML")
      const body = String(html || "")
      assertResultBodySize(action, "utf8", body)
      return { ok: true, action, contentType: "text/html", encoding: "utf8", body }
    }

    if (action === "screenshot") {
      const options = input.screenshotOptions && typeof input.screenshotOptions === "object" ? input.screenshotOptions : {}
      const format = options.type === "jpeg" || options.format === "jpeg" ? "jpeg" : "png"
      // CDP captureBeyondViewport without an explicit clip captures the FULL
      // document, not the viewport (this is the lever puppeteer's fullPage
      // implementation relies on). Passing it unconditionally therefore makes
      // every default screenshot content-height whenever the document
      // overflows the viewport — diverging from puppeteer's viewport-clipped
      // page.screenshot() contract. Reserve it for fullPage, where the
      // explicit full-document clip (or the no-metrics fallback) needs it.
      const fullPage = options.fullPage === true
      const params = { format, fromSurface: true, captureBeyondViewport: fullPage }
      if (format === "jpeg" && options.quality !== undefined) {
        params.quality = Math.min(Math.max(Number(options.quality) || 80, 0), 100)
      }
      if (options.omitBackground === true) {
        await cdp.send(
          "Emulation.setDefaultBackgroundColorOverride",
          { color: { r: 0, g: 0, b: 0, a: 0 } },
          sessionId
        )
      }
      if (fullPage) {
        const metrics = await cdp.send("Page.getLayoutMetrics", {}, sessionId)
        const size = metrics.cssContentSize || metrics.contentSize
        if (size) {
          params.clip = {
            x: 0,
            y: 0,
            width: Math.min(Math.ceil(size.width), 4096),
            height: Math.min(Math.ceil(size.height), 8192),
            scale: 1,
          }
        }
      }
      const shot = await cdp.send("Page.captureScreenshot", params, sessionId)
      const body = String(shot.data || "")
      assertResultBodySize(action, "base64", body)
      return {
        ok: true,
        action,
        contentType: format === "jpeg" ? "image/jpeg" : "image/png",
        encoding: "base64",
        body,
      }
    }

    const options = input.pdfOptions && typeof input.pdfOptions === "object" ? input.pdfOptions : {}
    const pdf = await cdp.send(
      "Page.printToPDF",
      {
        printBackground: options.printBackground !== false,
        preferCSSPageSize: options.preferCSSPageSize === true,
      },
      sessionId
    )
    const body = String(pdf.data || "")
    assertResultBodySize(action, "base64", body)
    return { ok: true, action, contentType: "application/pdf", encoding: "base64", body }
  } finally {
    if (targetId) {
      try {
        await cdp.send("Target.closeTarget", { targetId })
      } catch {}
    }
    cdp.close()
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname !== "/__openflare/browser-run") return json({ error: "not found" }, 404)
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405)
    const authorization = request.headers.get("authorization") || ""
    const bearer = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : null
    const presented = bearer || request.headers.get("x-openflare-browser-run-token")
    if (!(await tokenMatches(presented, env.BROWSER_RUN_TOKEN))) {
      return json({ error: "unauthorized" }, 401)
    }
    const bodyText = await readBoundedRequestText(request, MAX_REQUEST_BODY_BYTES)
    if (bodyText === null) return json({ error: "request body too large" }, 413)
    let body
    try {
      body = JSON.parse(bodyText)
    } catch {
      return json({ error: "invalid json" }, 400)
    }
    if (!ACTIONS.has(body && body.action)) return json({ error: "unsupported action" }, 400)
    try {
      const result = await runAction(env, body.action, body.input || {})
      return json(result)
    } catch (error) {
      if (error instanceof PublicBrowserRunError) {
        if (error.logDetail) console.error("browser-run action failed: " + error.message + ": " + error.logDetail)
        return json({ error: error.message }, 502)
      }
      const detail = error instanceof Error ? error.stack || error.message : String(error)
      console.error("browser-run action failed: " + detail)
      return json({ error: "browser run failed" }, 502)
    }
  },
}
`
