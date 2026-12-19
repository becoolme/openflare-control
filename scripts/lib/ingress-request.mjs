import http from 'node:http'

/** Bounded HTTP probe through ingress with an explicit Host override.
 * Options mirror the verifier harness contract: method, headers and an
 * optional string/Buffer/JSON body. The default remains a plain GET. */
export function ingressRequest(ingressUrl, host, path = '/', options = {}) {
  const url = new URL(ingressUrl)
  const method = options.method ?? 'GET'
  let body = options.body
  const headers = { ...(options.headers ?? {}), host, connection: 'close' }
  if (body !== undefined && typeof body === 'object' && !Buffer.isBuffer(body)) {
    body = JSON.stringify(body)
    if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json'
    }
  }
  // Probe responses are small worker outputs. The peer controls chunk timing,
  // and the socket-inactivity timeout below resets on every chunk — so bytes
  // are additionally bounded in total and a single overall deadline applies
  // regardless of activity. Without both, a trickling peer grows the chunk
  // list without bound or holds the harness open indefinitely.
  const maxResponseBytes = options.maxResponseBytes ?? 1024 * 1024
  const deadlineMs = options.deadlineMs ?? 30_000
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: url.hostname,
        port: url.port,
        path,
        method,
        headers,
      },
      (res) => {
        const chunks = []
        let totalBytes = 0
        res.on('data', (chunk) => {
          totalBytes += chunk.length
          if (totalBytes > maxResponseBytes) {
            req.destroy(new Error(`ingress probe response exceeded ${maxResponseBytes} bytes`))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') })
        )
      }
    )
    req.on('error', reject)
    req.setTimeout(options.timeoutMs ?? 10_000, () =>
      req.destroy(new Error('ingress probe timed out'))
    )
    const deadline = setTimeout(
      () => req.destroy(new Error('ingress probe exceeded its overall deadline')),
      deadlineMs
    )
    req.on('close', () => clearTimeout(deadline))
    req.end(body)
  })
}
