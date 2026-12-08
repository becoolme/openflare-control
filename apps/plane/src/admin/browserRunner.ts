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

export const browserRunRunnerSource = `const ACTIONS = new Set(["content", "screenshot", "pdf"])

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

class CdpClient {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    this.eventListeners = new Map()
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
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("input must be an object")
  const hasUrl = typeof input.url === "string" && input.url.length > 0
  const hasHtml = typeof input.html === "string" && input.html.length > 0
  if (hasUrl === hasHtml) throw new Error("exactly one of url or html is required")
  if (hasUrl) {
    if (input.url.length > 2048) throw new Error("url is too long")
    const url = new URL(input.url)
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("url must be http or https")
  }
  if (hasHtml && input.html.length > 128 * 1024) throw new Error("html exceeds 128 KiB")
}

async function evaluate(cdp, sessionId, expression) {
  const result = await cdp.send(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    sessionId
  )
  if (result.exceptionDetails) throw new Error("page evaluation failed")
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
    if (href.startsWith("chrome-error://")) throw new Error("navigation failed: " + href)
    const committed = !expectNavigation || (href && href !== "about:blank")
    if (committed && ready === "complete") return
    if (Date.now() > deadline) throw new Error("page load timed out at " + (href || "unknown") + " ready=" + (ready || "unknown"))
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
  if (input.url) {
    const navigation = await cdp.send("Page.navigate", { url: input.url }, sessionId)
    if (navigation.errorText) throw new Error("navigation failed: " + navigation.errorText)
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
      return { ok: true, action, contentType: "text/html", encoding: "utf8", body: String(html || "") }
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
      return {
        ok: true,
        action,
        contentType: format === "jpeg" ? "image/jpeg" : "image/png",
        encoding: "base64",
        body: shot.data,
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
    return { ok: true, action, contentType: "application/pdf", encoding: "base64", body: pdf.data }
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
    let body
    try {
      body = await request.json()
    } catch {
      return json({ error: "invalid json" }, 400)
    }
    if (!ACTIONS.has(body && body.action)) return json({ error: "unsupported action" }, 400)
    try {
      const result = await runAction(env, body.action, body.input || {})
      return json(result)
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 502)
    }
  },
}
`
