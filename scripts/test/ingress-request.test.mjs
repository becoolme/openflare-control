import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { ingressRequest } from '../lib/ingress-request.mjs'

test('ingressRequest forwards method, body, headers and Host override', async () => {
  const seen = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      seen.push({
        method: req.method,
        host: req.headers.host,
        contentType: req.headers['content-type'],
        extra: req.headers['x-probe'],
        body: Buffer.concat(chunks).toString(),
      })
      res.end('ok')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const response = await ingressRequest(base, 'tenant.example', '/probe?x=1', {
      method: 'POST',
      headers: { 'x-probe': 'yes' },
      body: { marker: 7 },
    })
    assert.equal(response.status, 200)
    assert.deepEqual(seen, [
      {
        method: 'POST',
        host: 'tenant.example',
        contentType: 'application/json',
        extra: 'yes',
        body: '{"marker":7}',
      },
    ])
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('ingressRequest negative control: default remains GET with no implicit body', async () => {
  const seen = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      seen.push({ method: req.method, body: Buffer.concat(chunks).toString() })
      res.end('ok')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await ingressRequest(`http://127.0.0.1:${server.address().port}`, 'tenant.example')
    assert.deepEqual(seen, [{ method: 'GET', body: '' }])
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('ingressRequest rejects a response that outgrows the byte budget', async () => {
  // The peer controls chunk sizing and timing: a response streamed in small
  // pieces previously reset the inactivity timeout on every chunk while the
  // chunk list grew without bound.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    let sent = 0
    const timer = setInterval(() => {
      sent += 1024
      res.write('x'.repeat(1024))
      if (sent > 64 * 1024) clearInterval(timer) // the client must die long before this
    }, 5)
    req.on('close', () => clearInterval(timer))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await assert.rejects(
      ingressRequest(`http://127.0.0.1:${server.address().port}`, 'tenant.example', '/', {
        maxResponseBytes: 8 * 1024,
      }),
      /exceeded 8192 bytes/
    )
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('ingressRequest enforces a single overall deadline against a trickling peer', async () => {
  // Each chunk arrives well inside the inactivity window, so a socket-level
  // timeout alone never fires: only the overall deadline terminates this.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    const timer = setInterval(() => res.write('tick'), 20)
    req.on('close', () => clearInterval(timer))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const started = Date.now()
    await assert.rejects(
      ingressRequest(`http://127.0.0.1:${server.address().port}`, 'tenant.example', '/', {
        deadlineMs: 150,
        timeoutMs: 5_000,
      }),
      /overall deadline/
    )
    assert.ok(
      Date.now() - started < 2_000,
      'the deadline must fire promptly, not at the inactivity timeout'
    )
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('ingressRequest positive control: bounded slow responses still complete', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    let ticks = 0
    const timer = setInterval(() => {
      ticks += 1
      if (ticks >= 3) {
        clearInterval(timer)
        res.end('done')
      } else {
        res.write('partial-')
      }
    }, 15)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await ingressRequest(
      `http://127.0.0.1:${server.address().port}`,
      'tenant.example',
      '/',
      {
        deadlineMs: 5_000,
      }
    )
    assert.equal(response.body, 'partial-partial-done')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
