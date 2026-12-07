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
