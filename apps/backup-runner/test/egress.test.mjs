import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  blockedEgressHost,
  createPinnedLookup,
  loopbackOrMetadataHostname,
  normalizeHostname,
  privateNetworkOrPublicIp,
} from '../lib/egress.mjs'
import { createPinnedRequest } from '../lib/pinnedRequest.mjs'
import { readResponseTextPrefix } from '../lib/httpResponse.mjs'
import { deleteFromS3, uploadToS3 } from '../lib/s3.mjs'

const target = {
  endpoint: 'https://s3.example.com',
  bucket: 'backups',
  accessKey: 'AKID',
  secretKey: 'secret',
  region: 'auto',
  prefix: 'ofb',
}

async function artifactFile() {
  const dir = await mkdtemp(join(tmpdir(), 'backup-egress-'))
  const file = join(dir, 'artifact.tar.gz')
  await writeFile(file, 'payload')
  return { dir, file }
}

function lookupResult(lookup, hostname, options = {}) {
  return new Promise((resolve) => {
    lookup(hostname, options, (error, address, family) => resolve({ error, address, family }))
  })
}

test('backup destinations refuse loopback, link-local and metadata addresses', () => {
  for (const address of [
    '127.0.0.1',
    '127.10.20.30',
    '::1',
    '0.0.0.0',
    '169.254.1.1',
    '169.254.169.254',
    '100.100.100.200',
    'fd00:ec2::254',
    'fe80::1',
    '224.0.0.1',
    '::ffff:127.0.0.1',
  ]) {
    assert.equal(privateNetworkOrPublicIp(address), false, address)
  }
  for (const address of [
    '10.0.0.20',
    '172.16.0.10',
    '192.168.1.20',
    '100.64.0.1',
    'fd12::5',
    '93.184.216.34',
    '52.94.1.1',
    '2606:4700::1111',
  ]) {
    assert.equal(privateNetworkOrPublicIp(address), true, address)
  }
})

test('the synchronous host check matches the plane private-network policy', () => {
  for (const host of [
    'localhost',
    'api.localhost',
    'metadata',
    'metadata.google.internal',
    '127.0.0.1',
    '[::1]',
    '169.254.169.254',
    '[fd00:ec2::254]',
    'fe80::1%eth0',
  ]) {
    assert.equal(blockedEgressHost(host), true, host)
  }
  for (const host of ['minio.example.com', 'minio', '10.0.0.20', '192.168.1.20', '[fd12::5]']) {
    assert.equal(blockedEgressHost(host), false, host)
  }
  assert.equal(loopbackOrMetadataHostname('minio'), false)
})

test('trailing root dots normalize before loopback rejection', async () => {
  let resolved = 0
  const lookup = createPinnedLookup(async () => {
    resolved += 1
    return [{ address: '93.184.216.34', family: 4 }]
  })
  for (const hostname of ['localhost.', 'localhost..']) {
    assert.equal(normalizeHostname(hostname), 'localhost')
    const result = await lookupResult(lookup, hostname)
    assert.match(result.error?.message ?? '', /host is not allowed/, hostname)
  }
  assert.equal(resolved, 0)
})

test('the pinned lookup vets DNS answers at connect time', async () => {
  const cases = [
    [[{ address: '127.0.0.1', family: 4 }], /resolves to a loopback, link-local or metadata/],
    [[{ address: '169.254.169.254', family: 4 }], /resolves to a loopback, link-local or metadata/],
    [[{ address: 'fd00:ec2::254', family: 6 }], /resolves to a loopback, link-local or metadata/],
    [
      [
        { address: '52.94.1.1', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
      /resolves to a loopback, link-local or metadata/,
    ],
  ]
  for (const [answers, expected] of cases) {
    const lookup = createPinnedLookup(async () => answers)
    const { error } = await lookupResult(lookup, 's3.example.test')
    assert.ok(error instanceof Error, `expected failure for ${JSON.stringify(answers)}`)
    assert.match(error.message, expected)
  }

  const privateLookup = createPinnedLookup(async () => [{ address: '10.0.0.20', family: 4 }])
  const allowed = await lookupResult(privateLookup, 'minio')
  assert.equal(allowed.error, null)
  assert.equal(allowed.address, '10.0.0.20')
  assert.equal(allowed.family, 4)
})

test('the pinned lookup refuses loopback names and IP literals without resolving', async () => {
  let resolved = 0
  const lookup = createPinnedLookup(async () => {
    resolved += 1
    return []
  })
  const localhost = await lookupResult(lookup, 'localhost')
  assert.match(localhost.error.message, /host is not allowed/)
  const literal = await lookupResult(lookup, '127.0.0.1')
  assert.match(literal.error.message, /host is not allowed/)
  const metadata = await lookupResult(lookup, '169.254.169.254')
  assert.match(metadata.error.message, /host is not allowed/)
  const scoped = await lookupResult(lookup, 'fe80::1%eth0')
  assert.match(scoped.error.message, /host is not allowed/)
  assert.equal(resolved, 0)
})

test('a signed upload whose DNS answer turns loopback is refused before connecting', async () => {
  const { dir, file } = await artifactFile()
  const hits = []
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`)
    req.resume()
    req.on('end', () => {
      res.writeHead(200)
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://backup.example.test:${server.address().port}`
  // Registration-time validation saw a harmless name; only the connect-time
  // lookup sees the attacker's private answer.
  const resolvingToLoopback = createPinnedRequest({
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
  })
  try {
    await assert.rejects(
      uploadToS3({ ...target, endpoint }, file, 'artifact.tar.gz', {
        requestImpl: resolvingToLoopback,
      }),
      /resolves to a loopback, link-local or metadata address/
    )
    await assert.rejects(
      deleteFromS3({ ...target, endpoint }, 'artifact.tar.gz', {
        requestImpl: resolvingToLoopback,
      }),
      /resolves to a loopback, link-local or metadata address/
    )
    assert.deepEqual(hits, [], 'no request may reach the loopback endpoint')
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('loopback and metadata literals are refused by the default transport', async () => {
  const { dir, file } = await artifactFile()
  try {
    for (const endpoint of [
      'http://127.0.0.1:9000',
      'http://169.254.169.254',
      'http://localhost:9000',
    ]) {
      await assert.rejects(
        uploadToS3({ ...target, endpoint }, file, 'artifact.tar.gz'),
        /host is not allowed/
      )
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a signed upload streams the artifact through the pinned transport', async () => {
  const { dir, file } = await artifactFile()
  const seen = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        length: req.headers['content-length'],
        body: Buffer.concat(chunks).toString(),
      })
      res.writeHead(200)
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://backup.example.test:${server.address().port}`
  const transport = createPinnedRequest({
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    isAllowed: () => true,
  })
  try {
    const result = await uploadToS3({ ...target, endpoint }, file, 'artifact.tar.gz', {
      requestImpl: transport,
    })
    assert.deepEqual(result, { key: 'ofb/artifact.tar.gz', bytes: 'payload'.length })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].method, 'PUT')
    assert.equal(seen[0].url, '/backups/ofb/artifact.tar.gz')
    assert.equal(seen[0].body, 'payload')
    assert.equal(seen[0].length, String('payload'.length))
    assert.match(seen[0].auth, /^AWS4-HMAC-SHA256 Credential=AKID\//)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('every multipart request resolves the destination again at connect time', async () => {
  const { dir, file } = await artifactFile()
  let resolved = 0
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.method === 'POST' && req.url.includes('uploads')) {
        res.writeHead(200)
        res.end(
          '<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>'
        )
        return
      }
      if (req.method === 'PUT') {
        res.writeHead(200, { etag: '"part"' })
        res.end()
        return
      }
      res.writeHead(200)
      res.end(
        '<CompleteMultipartUploadResult><Bucket>backups</Bucket><Key>ofb/artifact.tar.gz</Key><ETag>opaque-complete</ETag></CompleteMultipartUploadResult>'
      )
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://backup.example.test:${server.address().port}`
  // The permissive guard keeps this test local; the resolver still has to run
  // for every signed request, which is the property under test.
  const transport = createPinnedRequest({
    resolve: async () => {
      resolved += 1
      return [{ address: '127.0.0.1', family: 4 }]
    },
    isAllowed: () => true,
  })
  try {
    const result = await uploadToS3({ ...target, endpoint }, file, 'artifact.tar.gz', {
      requestImpl: transport,
      multipartThresholdBytes: 1,
      partBytes: 3,
    })
    assert.equal(result.multipart, true)
    assert.equal(resolved, 5, 'initiate + three parts + complete each resolved once')
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('a pinned response body still dies at the absolute deadline while trickling', async () => {
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.flushHeaders()
      // Enough activity to reset any socket-idle watchdog, but not enough to
      // finish before the absolute deadline. The eventual end keeps a
      // regression finite instead of hanging the whole test file.
      for (const delay of [30, 60, 90, 120, 150, 180, 210, 240, 270]) {
        setTimeout(() => {
          if (!res.destroyed) res.write('x')
        }, delay).unref()
      }
      setTimeout(() => {
        if (!res.destroyed) res.end('done')
      }, 300).unref()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const transport = createPinnedRequest({
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    isAllowed: () => true,
    isHostnameBlocked: () => false,
    socketIdleTimeoutMaxMs: 1000,
  })
  try {
    const started = Date.now()
    const response = await transport(`http://127.0.0.1:${server.address().port}/`, {}, 100)
    await assert.rejects(readResponseTextPrefix(response, 1024), /timed out after 100 ms/)
    assert.ok(Date.now() - started < 1000, 'trickling body escaped the absolute deadline')
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('pinned socket inactivity is bounded before a much larger total deadline', async () => {
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.flushHeaders()
      // Never write or end the body: only the socket-idle watchdog may fire
      // long before the five-second total request budget.
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const transport = createPinnedRequest({
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    isAllowed: () => true,
    isHostnameBlocked: () => false,
    socketIdleTimeoutMaxMs: 80,
  })
  try {
    const started = Date.now()
    const response = await transport(`http://127.0.0.1:${server.address().port}/`, {}, 5000)
    await assert.rejects(readResponseTextPrefix(response, 1024), /timed out after 80 ms/)
    assert.ok(Date.now() - started < 1000, 'silent socket waited for the total deadline')
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})
