import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import http from 'node:http'
import { Readable } from 'node:stream'
import { createPinnedFetch, createPinnedLookup } from '../lib/pinnedFetch.mjs'

// #1010: the backup destination host is validated at registration, but the
// signed upload used to resolve DNS unpinned at fetch time — a controlled
// DNS answer of 127.0.0.1 or 169.254.169.254 would receive the artifact.
// These tests pin the regression: connect-time validation under the
// private-network egress policy.

const resolveReturning =
  (...addresses) =>
  async () =>
    addresses.map((address) => ({ address, family: net.isIP(address) }))

test('lookup refuses loopback, link-local and metadata answers at connect time', async () => {
  for (const bad of ['127.0.0.1', '169.254.169.254', '100.100.100.200', '::1', 'fe80::1']) {
    const lookup = createPinnedLookup(resolveReturning(bad))
    const error = await new Promise((resolve) => {
      lookup('minio.example.com', {}, (err) => resolve(err))
    })
    assert.match(
      String(error?.message),
      /egress policy/,
      `${bad} must be refused even though the hostname passed registration`
    )
  }
})

test('lookup refuses loopback and metadata hostname literals before resolving', async () => {
  let resolved = 0
  const lookup = createPinnedLookup(async () => {
    resolved += 1
    return [{ address: '93.184.216.34', family: 4 }]
  })
  for (const badName of ['localhost', 'metadata.google.internal', 'metadata']) {
    const error = await new Promise((resolve) => {
      lookup(badName, {}, (err) => resolve(err))
    })
    assert.match(String(error?.message), /loopback or cloud metadata/)
  }
  assert.equal(resolved, 0, 'blocked names never reach the resolver')
})

test('lookup refuses a literal loopback IP even when resolution never runs', async () => {
  const lookup = createPinnedLookup(resolveReturning('93.184.216.34'))
  const error = await new Promise((resolve) => {
    lookup('127.0.0.1', {}, (err) => resolve(err))
  })
  assert.match(String(error?.message), /egress policy/)
})

test('lookup accepts private-network and public answers and returns them all', async () => {
  const lookup = createPinnedLookup(resolveReturning('10.0.0.20', '93.184.216.34'))
  const result = await new Promise((resolve, reject) => {
    lookup('minio.example.com', { all: true }, (err, addresses) =>
      err ? reject(err) : resolve(addresses)
    )
  })
  assert.deepEqual(
    result.map((entry) => entry.address),
    ['10.0.0.20', '93.184.216.34']
  )
})

test('lookup revalidates on every connect, so a later poisoned answer is refused', async () => {
  let answer = [{ address: '10.0.0.20', family: 4 }]
  const lookup = createPinnedLookup(async () => answer)
  const first = await new Promise((resolve) => lookup('minio.example.com', {}, (e) => resolve(e)))
  assert.equal(first, null)
  answer = [{ address: '169.254.169.254', family: 4 }]
  const second = await new Promise((resolve) => lookup('minio.example.com', {}, (e) => resolve(e)))
  assert.match(String(second?.message), /egress policy/)
})

test('pinned fetch refuses to dial when the answer leaves the policy', async () => {
  const pinned = createPinnedFetch({ resolve: resolveReturning('127.0.0.1') })
  await assert.rejects(
    pinned('http://minio.example.com:9000/bucket/key', { method: 'PUT', body: 'x' }),
    /egress policy/
  )
})

test('pinned fetch completes a real request when answers pass the guard', async () => {
  // The loopback server stands in for a private-network destination; the
  // injected guard widens the policy for the test exactly like the plane's
  // own egress tests do, while production keeps the default guard.
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      res.writeHead(200, { 'x-amz-test': 'yes' })
      res.end(`echo:${req.method}:${body}`)
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const pinned = createPinnedFetch({
      resolve: resolveReturning('127.0.0.1'),
      isAllowed: () => true,
    })
    const res = await pinned(`http://minio.example.com:${server.address().port}/bucket/key`, {
      method: 'PUT',
      body: 'artifact-bytes',
      headers: { 'content-length': '14' },
    })
    assert.equal(res.ok, true)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-amz-test'), 'yes')
    assert.equal(await res.text(), 'echo:PUT:artifact-bytes')

    // Production uploads stream the artifact; the transport must pipe node
    // streams rather than buffering them through the fetch body contract.
    const streamed = await pinned(`http://minio.example.com:${server.address().port}/bucket/key`, {
      method: 'PUT',
      body: Readable.from([Buffer.from('streamed-artifact')]),
    })
    assert.equal(await streamed.text(), 'echo:PUT:streamed-artifact')
  } finally {
    server.close()
  }
})
