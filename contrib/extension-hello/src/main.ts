/**
 * Process entry point: register, then heartbeat, refresh features and config,
 * follow the event log and serve the UI page until SIGTERM.
 *
 *   PLANE_URL=http://plane:8787 EXTENSION_TOKEN=ofk_... node dist/main.js
 *
 * Set EXTENSION_UI_BASE_URL (for example
 * `http://extension-hello:8080/ext/hello/`) to register a console UI; the
 * console then proxies `/ext/hello/*` here with a signed identity header.
 */
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { HELLO_HEARTBEAT_INTERVAL_MS, HelloApiError, createHelloExtension } from './index.js'

const planeUrl = process.env.PLANE_URL ?? 'http://127.0.0.1:8787'
/** Standalone runs pass EXTENSION_TOKEN; updater-installed containers mount
 * the credential file at OPENFLARE_EXTENSION_CREDENTIAL_FILE instead. */
const token =
  process.env.EXTENSION_TOKEN ||
  (process.env.OPENFLARE_EXTENSION_CREDENTIAL_FILE
    ? readFileSync(process.env.OPENFLARE_EXTENSION_CREDENTIAL_FILE, 'utf8').trim()
    : '')
const id = process.env.OPENFLARE_EXTENSION_ID || undefined
const port = Number(process.env.EXTENSION_PORT ?? 8080)
const uiBaseUrl = process.env.EXTENSION_UI_BASE_URL || undefined
const version = process.env.EXTENSION_VERSION || undefined
/** Request bodies this example accepts (the echo endpoint). */
const MAX_BODY_BYTES = 64 * 1024
if (!token) throw new Error('EXTENSION_TOKEN or OPENFLARE_EXTENSION_CREDENTIAL_FILE is required')
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('EXTENSION_PORT must be 1..65535')
}

const log = (message: string) => console.log(`[extension-hello] ${message}`)
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

const extension = createHelloExtension({
  planeUrl,
  token,
  ...(id === undefined ? {} : { id }),
  ...(version === undefined ? {} : { version }),
  ...(uiBaseUrl === undefined ? {} : { uiBaseUrl }),
})

async function readBody(req: import('node:http').IncomingMessage): Promise<Buffer | null> {
  if (req.method === 'GET' || req.method === 'HEAD') return null
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

const server = createServer(async (req, res) => {
  try {
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(name, value)
      else if (Array.isArray(value)) for (const item of value) headers.append(name, item)
    }
    const body = await readBody(req)
    const response = await extension.handleHttp(
      new Request(`http://localhost${req.url ?? '/'}`, {
        method: req.method ?? 'GET',
        headers,
        ...(body === null ? {} : { body: new Uint8Array(body) }),
      })
    )
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
    res.end(Buffer.from(await response.arrayBuffer()))
  } catch (error) {
    log(`request failed: ${describe(error)}`)
    if (!res.headersSent) res.writeHead(400, { 'content-type': 'text/plain' })
    res.end('bad request')
  }
})

const registration = await extension.register()
log(`registered installation ${registration.installationId}`)

async function refresh(): Promise<void> {
  await extension.heartbeat('healthy')
  await extension.features()
  await extension.readConfig()
}
await refresh()

const heartbeatTimer = setInterval(() => {
  refresh().catch((error) => log(`refresh failed: ${describe(error)}`))
}, HELLO_HEARTBEAT_INTERVAL_MS)

let stopping = false
async function watchLoop(): Promise<void> {
  while (!stopping) {
    try {
      const page = await extension.watch({ waitSeconds: 25 })
      for (const event of page.events) log(`event ${event.seq} ${event.kind} ${event.resourceId}`)
    } catch (error) {
      if (error instanceof HelloApiError && error.code === 'OF_WATCH_CURSOR_EXPIRED') {
        // The log was trimmed past our cursor: resume from the current head.
        extension.state.cursor = null
        continue
      }
      log(`watch failed: ${describe(error)}`)
      await new Promise((resolve) => setTimeout(resolve, 5_000))
    }
  }
}
void watchLoop()

server.listen(port, () => log(`serving ${extension.basePath} on :${port}`))

const shutdown = () => {
  stopping = true
  clearInterval(heartbeatTimer)
  extension
    .heartbeat('offline', 'shutting down')
    .catch(() => undefined)
    .finally(() => server.close(() => process.exit(0)))
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
