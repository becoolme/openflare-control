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
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
      // Keep the bootstrap's own mktemp workspace inside installDir so a
      // regression-time SIGKILL cannot leave an unbounded partial download on
      // the host after the test cleans installDir up.
      TMPDIR: installDir,
    },
    installDir,
  }
}

// The bootstrap must be spawned asynchronously: the fixture server lives in
// this same process, and a synchronous spawn would freeze the event loop so
// the server could never answer the very requests the child is making.
function run(env, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', [bootstrap], { env, detached: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      // The bootstrap starts downloader children in pipelines. Kill the
      // whole process group, not only sh, so a regression cannot leave an
      // endless fixture downloader writing after the test has failed.
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
      reject(new Error(`bootstrap timed out\nstdout: ${stdout}\nstderr: ${stderr}`))
    }, timeoutMs)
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
      assert.match(
        r.stderr,
        /exceeded the 65536-byte asset bound|Exceeded the maximum allowed file size/
      )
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

test('a never-ending chunked checksum stream is cut at the byte bound while downloading', async () => {
  const endless = createServer((req, res) => {
    if ((req.url ?? '').endsWith('/ofctl.sha256')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      // 4 KiB every 5 ms crosses the 64 KiB checksum bound in well under a
      // second but remains small if a regression lets the transfer run until
      // the test timeout. The response never ends: a post-transfer size check
      // cannot pass this test because there is no "after the transfer".
      let stopped = false
      let timer = null
      res.on('close', () => {
        stopped = true
        if (timer) clearTimeout(timer)
      })
      const chunk = Buffer.alloc(4096, 48)
      const write = () => {
        if (stopped || res.destroyed || res.writableEnded) return
        if (!res.write(chunk)) {
          res.once('drain', () => {
            timer = setTimeout(write, 5)
          })
          return
        }
        timer = setTimeout(write, 5)
      }
      write()
      return
    }
    if ((req.url ?? '').endsWith('/ofctl')) {
      res.end(OFCTL)
      return
    }
    res.end('not found')
  })
  await new Promise((resolve) => endless.listen(0, '127.0.0.1', resolve))
  const { port } = endless.address()
  const { env, installDir } = envFor(`http://127.0.0.1:${port}/`)
  try {
    const r = await run(env, 10_000)
    assert.notEqual(r.status, 0, 'a never-ending checksum asset must fail the bootstrap')
    assert.match(
      r.stderr,
      /exceeded the 65536-byte asset bound|Exceeded the maximum allowed file size/
    )
    assert.doesNotMatch(r.stdout + r.stderr, /sha256 verification failed/)
  } finally {
    endless.close()
    endless.closeAllConnections?.()
    rmSync(installDir, { recursive: true, force: true })
  }
})

function downloaderOnlyPath(tool) {
  const bin = mkdtempSync(join(tmpdir(), 'openflare-bootstrap-bin-'))
  const tools = [
    'sh',
    'sed',
    'grep',
    'head',
    'mktemp',
    'chmod',
    'stat',
    'rm',
    'cat',
    'awk',
    'tr',
    'cp',
    'install',
    'mv',
    'id',
    'uname',
    'shasum',
    'sha256sum',
  ]
  const missingRequired = []
  let hasHashTool = false
  for (const tool of tools) {
    let resolved = ''
    try {
      resolved = execFileSync('/bin/sh', ['-c', `command -v ${tool}`], {
        encoding: 'utf8',
      }).trim()
    } catch {
      resolved = ''
    }
    if (resolved) {
      symlinkSync(resolved, join(bin, tool))
      if (tool === 'shasum' || tool === 'sha256sum') hasHashTool = true
    } else if (!['shasum', 'sha256sum'].includes(tool)) {
      missingRequired.push(tool)
    }
  }
  assert.ok(hasHashTool, 'test host needs shasum or sha256sum')
  assert.deepEqual(missingRequired, [])
  symlinkSync(process.execPath, join(bin, 'node'))
  writeFileSync(
    join(bin, tool),
    `#!/usr/bin/env node
import { createWriteStream } from 'node:fs'

let out = ''
const url = process.argv.at(-1) ?? ''
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === '-o' || process.argv[i] === '-O') {
    out = process.argv[i + 1] ?? ''
    i += 1
  }
}
const writeBody = (write, close) => {
  if (!url.endsWith('/ofctl.sha256')) {
    write(Buffer.from('#!/bin/sh\\nexit 0\\n'))
    close()
    return
  }
  const chunk = Buffer.alloc(4096, 120)
  const timer = setInterval(() => {
    try {
      write(chunk)
    } catch {
      clearInterval(timer)
      process.exit(0)
    }
  }, 5)
}
if (out === '-') {
  writeBody(
    (chunk) => process.stdout.write(chunk),
    () => process.exit(0)
  )
  process.stdout.on('error', () => process.exit(0))
} else {
  const stream = createWriteStream(out)
  writeBody(
    (chunk) => stream.write(chunk),
    () => stream.end()
  )
  stream.on('error', () => process.exit(1))
}
`,
    { mode: 0o755 }
  )
  return { bin, path: bin }
}

for (const tool of ['curl', 'wget']) {
  test(`the ${tool} download path is cut at the byte bound while streaming`, async () => {
    // The fixture downloader ignores curl's --max-filesize hint, so this
    // exercises the shell-level byte cap itself rather than a particular
    // curl build's optional early enforcement. It never contacts the loopback
    // URL; its checksum response is an endless stream by construction.
    const { env, installDir } = envFor('http://127.0.0.1:1/')
    const downloaderPath = downloaderOnlyPath(tool)
    env.PATH = downloaderPath.path
    try {
      const r = await run(env, 10_000)
      assert.notEqual(
        r.status,
        0,
        `the fixture ${tool} streams past the checksum bound and must fail`
      )
      assert.match(r.stderr, /exceeded the 65536-byte asset bound/)
    } finally {
      rmSync(installDir, { recursive: true, force: true })
      rmSync(downloaderPath.bin, { recursive: true, force: true })
    }
  })
}
