/** Explicit disposable upstreams: real PostgreSQL gateway, SMTP sink and K2 readback. */
import http from 'node:http'
import net from 'node:net'
import { readFileSync } from 'node:fs'
import { createHash, createHmac } from 'node:crypto'
import pg from 'pg'
const pool = new pg.Pool({
  host: 'contract-pg',
  user: 'matrix',
  database: 'matrix',
  password: 'matrix-fixture-only',
})
const mail = []
net
  .createServer((socket) => {
    socket.write('220 matrix SMTP\r\n')
    let pending = '',
      data = false,
      lines = [],
      envelope = {}
    socket.on('data', (chunk) => {
      pending += chunk
      let n
      while ((n = pending.indexOf('\r\n')) >= 0) {
        const line = pending.slice(0, n)
        pending = pending.slice(n + 2)
        if (data) {
          if (line === '.') {
            mail.push({ ...envelope, body: lines.join('\r\n') })
            data = false
            lines = []
            socket.write('250 accepted\r\n')
          } else lines.push(line.startsWith('..') ? line.slice(1) : line)
          continue
        }
        if (/^EHLO|^HELO/i.test(line)) socket.write('250 matrix\r\n')
        else if (/^MAIL FROM:/i.test(line)) {
          envelope = { from: line.slice(10), to: [] }
          socket.write('250 ok\r\n')
        } else if (/^RCPT TO:/i.test(line)) {
          envelope.to.push(line.slice(8))
          socket.write('250 ok\r\n')
        } else if (/^DATA$/i.test(line)) {
          data = true
          socket.write('354 end with dot\r\n')
        } else if (/^QUIT$/i.test(line)) socket.end('221 bye\r\n')
        else socket.write('250 ok\r\n')
      }
    })
  })
  .listen(2525, '0.0.0.0')
http
  .createServer(async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    try {
      if (req.url === '/healthz') return send(200, { ok: true })
      if (req.url.startsWith('/mail/'))
        return send(
          200,
          mail.filter((m) => m.body.includes(decodeURIComponent(req.url.slice(6))))
        )
      const chunks = []
      for await (const c of req) chunks.push(c)
      const bytes = Buffer.concat(chunks)
      if (bytes.length > 1024 * 1024) return send(413, { error: 'too large' })
      const body = JSON.parse(bytes.toString())
      if (/^\/v1\/tenants\/[A-Za-z0-9_-]+\/sql$/.test(req.url)) {
        if (req.headers.authorization !== 'Bearer matrix-fixture-token')
          return send(401, { error: 'unauthorized' })
        const client = await pool.connect()
        try {
          await client.query(
            req.headers['neon-batch-read-only'] === 'true' ? 'BEGIN READ ONLY' : 'BEGIN'
          )
          const results = []
          for (const q of body.queries ?? [body]) {
            const r = await client.query(q.query, q.params ?? [])
            results.push({
              rows: r.rows,
              fields: r.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
              rowCount: r.rowCount,
              command: r.command,
            })
          }
          await client.query('COMMIT')
          return send(200, body.queries ? { results } : results[0])
        } catch (e) {
          await client.query('ROLLBACK')
          return send(400, { error: e.message, code: e.code })
        } finally {
          client.release()
        }
      }
      if (/^\/streams\/[a-f0-9]{32}\/(subscribe|consume|ack)$/.test(req.url)) {
        const ts = Math.floor(Date.now() / 1000)
        const sha = createHash('sha256').update(bytes).digest('hex')
        const key = readFileSync('/run/of/secrets/of-sql-auth-secret')
          .toString('utf8')
          .replace(/\n$/, '')
        const mac = createHmac('sha256', key)
          .update(`${ts}|POST|${req.url}|${sha}|-|-`)
          .digest('hex')
        const r = await fetch(`http://of-sql:8082${req.url}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-of-sql-auth': `v1:${ts}:${mac}` },
          body: bytes,
        })
        return send(r.status, await r.json())
      }
      send(404, { error: 'fixture route not found' })
    } catch (e) {
      send(500, { error: e.message })
    }
  })
  .listen(8899, '0.0.0.0')
