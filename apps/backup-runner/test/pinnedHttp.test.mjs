// The pinned S3 transport: connect-time DNS resolution guarded against the
// loopback/link-local/cloud-metadata answers a rebinding attacker serves
// after registration, plus the IP-literal path node:http never resolves.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
  backupDestinationIp,
  createPinnedLookup,
  pinnedFetch,
  pinnedRequest,
} from '../lib/pinnedHttp.mjs'

const listen = async (server) => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return server.address().port
}

test('IP literals are classified before the transport, never dialed', async () => {
  let hits = 0
  const server = createServer((req, res) => {
    hits++
    res.end('ok')
  })
  const port = await listen(server)
  try {
    const strict = pinnedFetch()
    // Loopback and cloud metadata literals are refused before connect — the
    // server never sees a request, however benign the method.
    await assert.rejects(
      strict(`http://127.0.0.1:${port}/x`, { method: 'PUT' }),
      /IP literal is not a permitted destination/
    )
    await assert.rejects(strict('http://169.254.169.254/latest/meta-data'), /not a permitted/)
    await assert.rejects(strict('http://[::1]/x'), /not a permitted/)
    await assert.rejects(strict('http://100.100.100.200/x'), /not a permitted/)
    assert.equal(hits, 0)
  } finally {
    server.close()
  }
})

test('the destination guard admits private networks but never loopback or metadata', () => {
  // RFC-1918 / CGNAT / ULA: internal MinIO is a legitimate destination.
  for (const ok of ['10.0.0.5', '172.16.3.4', '192.168.1.2', '100.64.0.1', '8.8.8.8'])
    assert.equal(backupDestinationIp(ok), true, ok)
  for (const denied of [
    '127.0.0.1',
    '127.1.2.3',
    '0.0.0.0',
    '169.254.169.254',
    '169.254.1.1',
    '100.100.100.200',
    '224.0.0.1',
    '::1',
    'fe80::1',
    'fd00:ec2::254',
  ])
    assert.equal(backupDestinationIp(denied), false, denied)
})

test('hostnames are resolved once and denied answers veto the connection', async () => {
  const resolutions = []
  const resolve = async (hostname) => {
    resolutions.push(hostname)
    return [{ address: '8.8.8.8', family: 4 }]
  }
  const lookup = createPinnedLookup(resolve, 'backup-s3', backupDestinationIp)
  const once = await new Promise((resolvePromise, reject) => {
    lookup('backups.example.com', {}, (error, address, family) =>
      error ? reject(error) : resolvePromise({ address, family })
    )
  })
  assert.deepEqual(once, { address: '8.8.8.8', family: 4 })

  // A single loopback/metadata/private-but-denied answer vetoes the whole
  // resolution — the attacker cannot hide one bad answer among good ones.
  for (const bad of ['127.0.0.1', '169.254.169.254', '0.0.0.0']) {
    const mixed = createPinnedLookup(
      async () => [
        { address: '8.8.8.8', family: 4 },
        { address: bad, family: 4 },
      ],
      'backup-s3',
      backupDestinationIp
    )
    await assert.rejects(
      new Promise((resolvePromise, reject) => {
        mixed('backups.example.com', {}, (error, address) =>
          error ? reject(error) : resolvePromise(address)
        )
      }),
      /resolves to a denied address/
    )
  }
  // Loopback and metadata hostnames never even reach the resolver.
  const neverCalled = createPinnedLookup(
    async () => {
      throw new Error('resolver must not run')
    },
    'backup-s3',
    backupDestinationIp
  )
  for (const name of ['localhost', 'a.localhost', 'metadata.google.internal'])
    await assert.rejects(
      new Promise((resolvePromise, reject) => {
        neverCalled(name, {}, (error, address) => (error ? reject(error) : resolvePromise(address)))
      }),
      /loopback or cloud metadata/
    )
})

test('a loopback-resolving destination never receives the signed request', async () => {
  let hits = 0
  const server = createServer((req, res) => {
    hits++
    res.end('ok')
  })
  const port = await listen(server)
  try {
    // The attacker answers loopback for a name the operator registered when
    // it resolved publicly: the connect-time resolution vetoes it.
    const rebinding = pinnedFetch({
      resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    })
    await assert.rejects(
      rebinding(`http://rebinding.example.com:${port}/x`, { method: 'PUT' }),
      /denied address/
    )
    assert.equal(hits, 0)
  } finally {
    server.close()
  }
})

test('redirects are never followed off the pinned host', async () => {
  let redirectHits = 0
  const server = createServer((req, res) => {
    redirectHits++
    res.writeHead(307, { location: 'http://169.254.169.254/latest/meta-data' })
    res.end()
  })
  const port = await listen(server)
  try {
    const permissive = pinnedFetch({ isAllowed: () => true })
    const res = await permissive(`http://127.0.0.1:${port}/x`, { method: 'PUT' })
    // The 3xx surfaces to the caller as-is; no second request is ever made.
    assert.equal(res.status, 307)
    assert.equal(redirectHits, 1)
  } finally {
    server.close()
  }
})

test('permitted private destinations dial through the real pinned transport', async () => {
  const server = createServer((req, res) => {
    res.writeHead(204)
    res.end()
  })
  const port = await listen(server)
  try {
    const permissive = pinnedFetch({ isAllowed: () => true })
    const res = await permissive(`http://127.0.0.1:${port}/bk/ofb/a`, { method: 'DELETE' })
    assert.equal(res.status, 204)
    assert.equal(res.ok, true)
    assert.equal(await res.text(), '')
  } finally {
    server.close()
  }
})

test('pinnedRequest honors abort signals', async () => {
  const server = createServer((req, res) => {
    // never answers
    void req
    void res
  })
  const port = await listen(server)
  try {
    const controller = new AbortController()
    const pending = pinnedRequest(`http://127.0.0.1:${port}/x`, {
      method: 'GET',
      lookup: createPinnedLookup(
        async () => [{ address: '127.0.0.1', family: 4 }],
        't',
        () => true
      ),
      isAllowed: () => true,
      signal: controller.signal,
    })
    controller.abort()
    await assert.rejects(pending, /abort/i)
  } finally {
    server.close()
  }
})
