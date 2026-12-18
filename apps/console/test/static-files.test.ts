// @vitest-environment node
/**
 * Static-file read failures must not reach the process as unhandled `error`
 * events. A file can pass the stat checks and still fail to read, and that
 * failure arrives after `sendFile` returned, where the request-level
 * try/catch cannot see it.
 */
import { createReadStream, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error — plain .mjs module, no types
import { createStaticFiles } from '../server/staticFiles.mjs'

interface Reply {
  status: number
  body: string
  aborted: boolean
  contentType?: string
  error?: string
}

/** One HTTP GET that always settles, whether the server aborts the response
 *  or a normal body completes. */
function get(port: number, path: string): Promise<Reply> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (reply: Reply) => {
      if (settled) return
      settled = true
      resolve(reply)
    }
    const req = httpRequest({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      const chunks: Buffer[] = []
      let aborted = false
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      res.on('aborted', () => {
        aborted = true
      })
      res.on('error', () => {
        aborted = true
      })
      res.on('close', () => {
        finish({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString(),
          aborted: aborted || !res.complete,
          contentType:
            typeof res.headers['content-type'] === 'string'
              ? res.headers['content-type']
              : undefined,
        })
      })
    })
    req.on('error', (error) => finish({ status: 0, body: '', aborted: true, error: error.message }))
    req.end()
  })
}

describe('console static files', () => {
  let dir = ''
  const servers: Server[] = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'console-static-'))
    writeFileSync(join(dir, 'ok.txt'), 'static body')
    writeFileSync(join(dir, 'fail.txt'), 'will not be read')
    writeFileSync(join(dir, 'partial.txt'), 'will fail mid-stream')
  })

  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections?.()
      server.close()
    }
    rmSync(dir, { recursive: true, force: true })
  })

  /** Boot a real HTTP server around the extracted static file module; the
   *  injected stream factory fails only for the file named `failing`. */
  async function boot(failing: string, openStream: (file: string) => NodeJS.ReadableStream) {
    const files = createStaticFiles(dir, { openStream })
    const server = createServer((req, res) => {
      const name = (req.url ?? '/').split('?')[0]!.replace(/^\//, '') || 'index.html'
      try {
        if (!files.sendFile(req, res, join(dir, name))) {
          res.writeHead(404, { 'content-type': 'text/plain' }).end('not found')
        }
      } catch {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' }).end('error')
        else res.end()
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    const port = (server.address() as { port: number }).port
    return { port, failing }
  }

  it('an unreadable file aborts the request and the server keeps serving', async () => {
    const failing = 'fail.txt'
    const { port } = await boot(failing, (file) =>
      file.endsWith(failing)
        ? new Readable({
            read() {
              this.destroy(new Error('simulated read failure'))
            },
          })
        : createReadStream(file)
    )

    const failed = await get(port, '/fail.txt')
    // Headers are written before the read starts, so the client sees either
    // the interrupted 200 or a connection reset — never a complete body.
    expect(failed.aborted).toBe(true)
    expect(failed.body).not.toBe('will not be read')

    // The process (this test process hosts the server) is still up and able
    // to serve a normal file after the failed read.
    const ok = await get(port, '/ok.txt')
    expect(ok).toMatchObject({ status: 200, body: 'static body', aborted: false })
  })

  it('serves plain-text static files with a readable text content type', async () => {
    const { port } = await boot('', createReadStream)

    const ok = await get(port, '/ok.txt')
    expect(ok).toMatchObject({
      status: 200,
      body: 'static body',
      aborted: false,
      contentType: 'text/plain; charset=utf-8',
    })
  })

  it('a read failure after the first chunk terminates the response cleanly', async () => {
    const failing = 'partial.txt'
    const { port } = await boot(failing, (file) => {
      if (!file.endsWith(failing)) return createReadStream(file)
      let pushed = false
      return new Readable({
        read() {
          if (pushed) return
          pushed = true
          this.push('partial')
          // Let the first chunk reach the client, then fail mid-body.
          setTimeout(() => this.destroy(new Error('simulated mid-stream read failure')), 25)
        },
      })
    })

    const failed = await get(port, '/partial.txt')
    expect(failed.status).toBe(200)
    expect(failed.aborted).toBe(true)
    expect(failed.body).toContain('partial')

    const ok = await get(port, '/ok.txt')
    expect(ok).toMatchObject({ status: 200, body: 'static body', aborted: false })
  })
})
