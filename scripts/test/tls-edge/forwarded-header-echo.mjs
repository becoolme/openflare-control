// Test-only fixture for the hermetic TLS-edge lane. It sits directly behind
// Traefik, before cell-router/of-host normalization, so its response is an
// honest oracle for which forwarding headers the edge passed or rewrote.
import { createServer } from 'node:http'

createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(
    JSON.stringify({
      forwardedFor: request.headers['x-forwarded-for'] ?? null,
      forwardedHost: request.headers['x-forwarded-host'] ?? null,
      forwardedProto: request.headers['x-forwarded-proto'] ?? null,
      realIp: request.headers['x-real-ip'] ?? null,
    })
  )
}).listen(8799, '0.0.0.0')
