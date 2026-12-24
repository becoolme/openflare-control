/**
 * Process entry point: register, then heartbeat, refresh features and config,
 * follow the event log and serve the UI page until SIGTERM.
 *
 *   PLANE_URL=http://plane:8787 EXTENSION_TOKEN=ofk_... node dist/main.js
 */
import { createServer } from 'node:http'
import { HELLO_HEARTBEAT_INTERVAL_MS, HelloApiError, createHelloExtension } from './index.js'

const planeUrl = process.env.PLANE_URL ?? 'http://127.0.0.1:8787'
const token = process.env.EXTENSION_TOKEN
const port = Number(process.env.EXTENSION_PORT ?? 8080)
if (!token) throw new Error('EXTENSION_TOKEN is required')
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('EXTENSION_PORT must be 1..65535')
}

const log = (message: string) => console.log(`[extension-hello] ${message}`)
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

const extension = createHelloExtension({ planeUrl, token })

const server = createServer(async (req, res) => {
  const response = await extension.handleHttp(
    new Request(`http://localhost${req.url ?? '/'}`, { method: req.method ?? 'GET' })
  )
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
  res.end(Buffer.from(await response.arrayBuffer()))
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
