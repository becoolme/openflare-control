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
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') })
        )
      }
    )
    req.on('error', reject)
    req.setTimeout(options.timeoutMs ?? 10_000, () =>
      req.destroy(new Error('ingress probe timed out'))
    )
    req.end(body)
  })
}
