/**
 * Static file delivery for the generated console SPA.
 *
 * Kept separate from the HTTP routing in `main.mjs` so the read-failure path
 * can be exercised directly: a file can pass the stat checks and still fail
 * to open or read (removed or made unreadable mid-request, I/O error). That
 * error arrives on the read stream asynchronously, where the request-level
 * try/catch cannot see it, so this module owns it explicitly.
 */
import { createReadStream, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.map': 'application/json; charset=utf-8',
}

/**
 * `publicDir` is resolved once at startup. The optional `openStream` /
 * `statFile` hooks exist for tests that need a stream to fail deterministically;
 * production keeps the real `createReadStream` / `statSync`.
 */
export function createStaticFiles(publicDir, options = {}) {
  const openStream = options.openStream ?? ((file) => createReadStream(file))
  const statFile = options.statFile ?? ((file) => statSync(file, { throwIfNoEntry: false }))

  function safePath(urlPath) {
    const decoded = decodeURIComponent(urlPath.split('?')[0] ?? '/')
    const rel = normalize(decoded).replace(/^(\.\.[/\\])+/, '')
    const full = join(publicDir, rel === '/' ? 'index.html' : rel)
    if (full !== publicDir && !full.startsWith(publicDir + sep)) return null
    return full
  }

  function sendFile(req, res, file, status = 200) {
    const stat = statFile(file)
    if (!stat?.isFile()) return false
    const type = MIME[extname(file)] ?? 'application/octet-stream'
    const etag = `W/"${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}"`
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304).end()
      return true
    }
    // Open (and attach the error handler to) the stream before writing
    // headers, so a synchronous open failure can still answer 500.
    const stream = openStream(file)
    stream.on('error', (error) => {
      stream.unpipe(res)
      console.error('[openflare-console] static file read failed:', error?.message ?? error)
      if (res.destroyed) return
      // Headers are already on the wire: a truncated body must abort the
      // connection rather than look like a complete response.
      if (res.headersSent) {
        // No error argument: an unhandled `error` event on the response
        // would reproduce the very crash this handler exists to prevent.
        res.destroy()
        return
      }
      res.writeHead(500, { 'content-type': 'text/plain' }).end('internal error')
    })
    res.writeHead(status, {
      'content-type': type,
      etag,
      'cache-control': file.includes('/_nuxt/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache',
    })
    // A client that disconnects early should not keep the file read alive.
    res.on('close', () => {
      if (!stream.readableEnded) stream.destroy()
    })
    stream.pipe(res)
    return true
  }

  return { safePath, sendFile }
}
