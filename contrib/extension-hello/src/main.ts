import { createServer } from 'node:http'
import { createHelloExtension, helloHeartbeatIntervalMs } from './index.js'

const planeUrl = process.env.PLANE_URL ?? 'http://plane:8787'
const token = process.env.EXTENSION_TOKEN
const port = Number(process.env.EXTENSION_PORT ?? 8080)
if (!token) throw new Error('EXTENSION_TOKEN is required')
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('EXTENSION_PORT must be 1..65535')
}

const extension = createHelloExtension({ planeUrl, token })
const server = createServer(async (req, res) => {
  const url = `http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`
  const response = await extension.handleHttp(
    new Request(url, { method: req.method ?? 'GET', headers: req.headers as HeadersInit })
  )
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
  res.end(Buffer.from(await response.arrayBuffer()))
})

await extension.register()
await extension.readConfig()
await extension.heartbeat('healthy')
const heartbeatTimer = setInterval(() => {
  void extension.heartbeat('healthy').catch((error) => {
    console.error(
      `[extension-hello] heartbeat failed: ${error instanceof Error ? error.message : String(error)}`
    )
  })
}, helloHeartbeatIntervalMs)
const watchTimer = setInterval(() => {
  void extension.watch().catch((error) => {
    console.error(
      `[extension-hello] watch failed: ${error instanceof Error ? error.message : String(error)}`
    )
  })
}, 5_000)

server.listen(port, () => {
  console.log(`[extension-hello] listening on :${port}`)
})

const shutdown = () => {
  clearInterval(heartbeatTimer)
  clearInterval(watchTimer)
  server.close(() => process.exit(0))
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
