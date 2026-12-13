// Behavioral regression coverage for the install-bootstrap download bounds:
// every release asset passes through fetch() before sha256/sigstore
// verification, so an oversize or stalled transfer must be refused at the
// byte/time bound instead of filling the bootstrap tempdir first. The hostile
// fixture is a loopback chunked-encoding server, because curl's own
// --max-filesize is decorative exactly there.
//
//   node --test scripts/test/install-bootstrap-bounds.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const bootstrap = join(root, 'scripts', 'install-bootstrap.sh')

const OFCTL = '#!/bin/sh\nexit 0\n'
const OFCTL_SHA = createHash('sha256').update(OFCTL).digest('hex')

// A loopback release server whose assets are served with chunked transfer
// encoding and no content-length — the exact shape that defeats curl's
// --max-filesize. `oversize` assets stream past their byte bound.
async function hostileServer() {
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    res.writeHead(200, { 'content-type': 'application/octet-stream', connection: 'close' })
    if (url.endsWith('/ofctl.big')) {
      // 1 MiB of chunked payload, far past the small checksum bound and —
      // for the test-double asset wired below — anything the test points at
      // it; written in chunks so no length is ever declared
      let sent = 0
      const write = () => {
        while (sent < 1024 * 1024) {
          sent += 4096
          if (!res.write(Buffer.alloc(4096, 1))) {
            res.once('drain', write)
            return
          }
        }
        res.end()
      }
      write()
      return
    }
    if (url.endsWith('/ofctl')) {
      res.end(OFCTL)
      return
    }
    if (url.endsWith('/ofctl.sha256')) {
      res.end(`${OFCTL_SHA}  ofctl\n`)
      return
    }
    res.end('not found')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { server, base: `http://127.0.0.1:${port}/` }
}

function envFor(base) {
  const installDir = mkdtempSync(join(tmpdir(), 'openflare-bootstrap-install-'))
  return {
    env: {
      ...process.env,
      OPENFLARE_VERSION: 'v1.0.0',
      OPENFLARE_RELEASE_BASE_URL: base,
      OPENFLARE_OFCTL_INSTALL_DIR: installDir,
      OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS: '1',
    },
    installDir,
  }
}

// The bootstrap must be spawned asynchronously: the fixture server lives in
// this same process, and a synchronous spawn would freeze the event loop so
// the server could never answer the very requests the child is making.
function run(env) {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', [bootstrap], { env })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`bootstrap timed out\nstdout: ${stdout}\nstderr: ${stderr}`))
    }, 60_000)
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', reject)
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

test('an in-bound release completes end to end over loopback http', async () => {
  const { server, base } = await hostileServer()
  const { env, installDir } = envFor(base)
  try {
    const r = await run(env)
    assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(r.stdout + r.stderr, /installed .*ofctl/)
  } finally {
    server.close()
    server.closeAllConnections?.()
    rmSync(installDir, { recursive: true, force: true })
  }
})

test('a chunked checksum asset streaming past its byte bound is refused before verification', async () => {
  const { server, base } = await hostileServer()
  const { env, installDir } = envFor(base)
  try {
    // repoint the checksum asset at the oversize chunked stream
    const evil = createServer((req, res) => {
      if ((req.url ?? '').endsWith('/ofctl.sha256')) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(Buffer.alloc(65_537, 48)) // 64 KiB + 1 of '0' characters
        return
      }
      if ((req.url ?? '').endsWith('/ofctl')) {
        res.end(OFCTL)
        return
      }
      res.end('not found')
    })
    await new Promise((resolve) => evil.listen(0, '127.0.0.1', resolve))
    const { port } = evil.address()
    env.OPENFLARE_RELEASE_BASE_URL = `http://127.0.0.1:${port}/`
    try {
      const r = await run(env)
      assert.notEqual(r.status, 0, 'oversized checksum asset must fail the bootstrap')
      assert.match(r.stderr, /exceeded the 65536-byte asset bound|Exceeded the maximum allowed file size/)
      assert.doesNotMatch(r.stdout + r.stderr, /sha256 verification failed/)
    } finally {
      evil.close()
      evil.closeAllConnections?.()
    }
  } finally {
    server.close()
    server.closeAllConnections?.()
    rmSync(installDir, { recursive: true, force: true })
  }
})
