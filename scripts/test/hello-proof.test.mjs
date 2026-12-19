// Hello-world proof routing (issue #1849): under the containers overlay
// of-host leaves the bridge network, so the in-container proof must fetch
// through the registered cell endpoint (bridge gateway) instead of the
// hardcoded `of-host:8080`; and a verification-fetch failure after the
// publication applied must be reported as such by both the proof and the
// host wrapper, not as a generic "is the stack up?" failure.
//   node --test scripts/test/hello-proof.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HELLO_APPLIED_MARKER,
  HELLO_VERIFY_FAILED_EXIT_CODE,
  HELLO_VERIFY_FAILED_MARKER,
  helloFailureKind,
  helloFailureLines,
} from '../lib/hello-proof.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const helloSource = readFileSync(join(root, 'apps/plane/src/hello.ts'), 'utf8')
const helloIngressSource = readFileSync(join(root, 'apps/plane/src/helloIngress.ts'), 'utf8')
const wrapperSource = readFileSync(join(root, 'scripts/hello-all-in-one.mjs'), 'utf8')

test('verify-phase failures are classified by exit code or output marker', () => {
  // Exit code from the in-container proof.
  assert.equal(helloFailureKind({ status: HELLO_VERIFY_FAILED_EXIT_CODE, output: '' }), 'verify')
  // Output markers, for plane images older than the exit-code contract.
  assert.equal(
    helloFailureKind({ status: 1, output: 'cell applied the publication\nError: boom' }),
    'verify'
  )
  assert.equal(
    helloFailureKind({ status: 1, output: 'verification fetch failed after the cell applied...' }),
    'verify'
  )
})

test('pre-apply failures stay generic', () => {
  assert.equal(helloFailureKind({ status: 1, output: 'Error: connect ECONNREFUSED' }), 'generic')
  assert.equal(helloFailureKind({ status: null, output: '' }), 'generic')
  assert.equal(helloFailureKind({}), 'generic')
  assert.equal(helloFailureKind(), 'generic')
})

test('verify hint names the applied publication, never asks if the stack is up', () => {
  const lines = helloFailureLines('verify', [
    'docker-compose.all-in-one.yml',
    'docker-compose.all-in-one.containers.yml',
  ])
  const text = lines.join('\n')
  assert.match(text, /after the cell applied the publication/)
  assert.match(text, /verification fetch|fetch from inside the plane container/)
  assert.doesNotMatch(text, /Is the stack up/)
  // Hints use the compose files the wrapper was actually invoked with.
  assert.match(text, /-f docker-compose\.all-in-one\.containers\.yml logs of-host/)
  assert.match(text, /logs plane/)
})

test('generic hint keeps the stack-up question and honours COMPOSE_FILE', () => {
  const text = helloFailureLines('generic', ['custom.yml']).join('\n')
  assert.match(text, /Is the stack up\?\s+docker compose -f custom\.yml ps/)
  assert.match(text, /docker compose -f custom\.yml logs plane/)
  // No compose files at all falls back to the default all-in-one file.
  assert.match(helloFailureLines('generic', []).join('\n'), /docker-compose\.all-in-one\.yml ps/)
  assert.match(
    helloFailureLines('generic', undefined).join('\n'),
    /docker-compose\.all-in-one\.yml/
  )
})

test('wrapper and in-container proof share one phase contract', () => {
  // Exit code pinned in both runtimes.
  const tsCode = /HELLO_VERIFY_FAILED_EXIT_CODE = (\d+)/.exec(helloIngressSource)
  assert.ok(tsCode, 'helloIngress.ts exports HELLO_VERIFY_FAILED_EXIT_CODE')
  assert.equal(Number(tsCode[1]), HELLO_VERIFY_FAILED_EXIT_CODE)
  // Markers the classifier greps for are the lines the proof prints.
  assert.ok(helloSource.includes(HELLO_APPLIED_MARKER), 'hello.ts prints the applied marker')
  assert.ok(
    helloSource.includes(HELLO_VERIFY_FAILED_MARKER),
    'hello.ts prints the verify-failed marker'
  )
  assert.ok(
    helloSource.includes('HELLO_VERIFY_FAILED_EXIT_CODE'),
    'hello.ts exits with the pinned code on verify failure'
  )
  // The wrapper streams and classifies instead of inheriting blindly.
  assert.match(wrapperSource, /from 'node:child_process'/)
  assert.match(wrapperSource, /helloFailureKind/)
  assert.doesNotMatch(wrapperSource, /stdio: 'inherit'/)
})

// Behavioural wrapper check with a stub `docker` that plays back a fixed
// proof outcome: the wrapper must stream the proof output, classify the
// phase, print the matching hint, and preserve the exit code. Unix-only
// (the stub is a /bin/sh script); skipped where sh is unavailable.
const wrapperPath = join(root, 'scripts/hello-all-in-one.mjs')
function runWrapperWithStub(script) {
  const dir = mkdtempSync(join(tmpdir(), 'hello-proof-test-'))
  try {
    const stub = join(dir, 'docker')
    writeFileSync(stub, `#!/bin/sh\n${script}\n`)
    chmodSync(stub, 0o755)
    return spawnSync('node', [wrapperPath], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test(
  'wrapper streams output and splits verify failures from stack failures',
  { skip: process.platform === 'win32' && 'stub docker needs /bin/sh' },
  () => {
    // Verification fetch failed after apply (pinned exit code).
    const verify = runWrapperWithStub(
      [
        'echo "cell applied the publication"',
        'echo "verification fetch failed after the cell applied the publication (revision 4): boom" >&2',
        'exit 2',
      ].join('\n')
    )
    assert.equal(verify.status, 2, verify.stderr)
    assert.match(verify.stdout, /cell applied the publication/, 'proof output is streamed')
    assert.match(verify.stderr, /verification failed after the cell applied the publication/)
    assert.doesNotMatch(verify.stderr, /Is the stack up/)

    // Same phase against an older proof image: marker only, exit 1.
    const stale = runWrapperWithStub(
      [
        'echo "cell applied the publication"',
        'echo "Error: getaddrinfo ENOTFOUND of-host" >&2',
        'exit 1',
      ].join('\n')
    )
    assert.equal(stale.status, 1, stale.stderr)
    assert.match(stale.stderr, /verification failed after the cell applied the publication/)
    assert.doesNotMatch(stale.stderr, /Is the stack up/)

    // Failure before anything applied: generic hint, exit preserved.
    const down = runWrapperWithStub('echo "no such service" >&2\nexit 1')
    assert.equal(down.status, 1, down.stderr)
    assert.match(down.stderr, /Is the stack up\?/)
    assert.doesNotMatch(down.stderr, /verification failed/)

    // Success: streamed output, no hint, exit 0.
    const ok = runWrapperWithStub(
      'echo "cell applied the publication"\necho "worker response: hello from openflare: one click works"\nexit 0'
    )
    assert.equal(ok.status, 0, ok.stderr)
    assert.match(ok.stdout, /worker response: hello from openflare: one click works/)
    assert.doesNotMatch(ok.stderr, /hello failed|verification failed/)
  }
)

test('proof exercises the documented no-DNS Host-header path', async () => {
  const hostname = 'proof-host.workers.local'
  const respond = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const plane = createServer((req, res) => {
    void (async () => {
      for await (const _ of req) {
        void _
      }
      const path = new URL(req.url ?? '/', 'http://plane.test').pathname
      if (req.method === 'POST' && path === '/api/v1/teams') return respond(res, 201, { data: {} })
      if (req.method === 'POST' && path === '/api/v1/cells/local/workers')
        return respond(res, 201, { data: {} })
      if (
        req.method === 'POST' &&
        /^\/api\/v1\/cells\/local\/teams\/[^/]+\/workers\/[^/]+\/hostnames$/.test(path)
      )
        return respond(res, 201, { data: {} })
      if (req.method === 'PUT' && path.startsWith('/api/v1/cells/local/bundles/'))
        return respond(res, 201, { data: {} })
      if (
        req.method === 'POST' &&
        /^\/api\/v1\/cells\/local\/teams\/[^/]+\/workers\/[^/]+\/deploy$/.test(path)
      )
        return respond(res, 201, { data: { revision: '7' } })
      if (req.method === 'GET' && path === '/api/v1/cells/local/publications/7')
        return respond(res, 200, { data: { publication: { ackStatus: 'APPLIED' } } })
      respond(res, 404, { error: `${req.method} ${path}` })
    })()
  })
  const ingressHosts = []
  const ingress = createServer((req, res) => {
    ingressHosts.push(req.headers.host)
    if (req.headers.host === hostname) {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('hello from openflare: one click works\n')
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('wrong host')
    }
  })
  const listen = (server) =>
    new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
  const close = (server) => new Promise((resolve) => server.close(() => resolve()))
  await Promise.all([listen(plane), listen(ingress)])
  const child = spawn(
    process.execPath,
    [join(root, 'apps/plane/node_modules/tsx/dist/cli.mjs'), join(root, 'apps/plane/src/hello.ts')],
    {
      env: {
        ...process.env,
        PLANE_API: `http://127.0.0.1:${plane.address().port}`,
        INGRESS: `http://127.0.0.1:${ingress.address().port}/`,
        PLANE_ADMIN_TOKEN: 'proof-token',
        HELLO_HOSTNAME: hostname,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  )
  const timeout = setTimeout(() => child.kill('SIGTERM'), 20_000)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const status = await new Promise((resolve) => {
    child.on('error', () => resolve(null))
    child.on('close', (code) => resolve(code))
  })
  clearTimeout(timeout)
  await Promise.all([close(plane), close(ingress)])
  assert.equal(status, 0, `stdout: ${stdout}\nstderr: ${stderr}`)
  assert.deepEqual(ingressHosts, [hostname])
  assert.match(stdout, /worker response: hello from openflare: one click works/)
  assert.match(
    stdout,
    new RegExp(`curl -H "Host: ${hostname.replaceAll('.', '\\.')}" http://127\\.0\\.0\\.1:`)
  )
})

test('proof resolves the registered cell endpoint instead of hardcoding of-host', () => {
  // No unconditional of-host default remains in the proof...
  assert.doesNotMatch(helloSource, /const INGRESS = process\.env\.INGRESS \?\?/)
  // ...resolution goes through the shared helper fed by the cell registry...
  assert.match(helloSource, /resolveHelloIngress\(process\.env\.INGRESS, endpoints\)/)
  assert.match(helloSource, /`\/api\/v1\/cells\/\$\{CELL\}`/)
  // ...and the containers-overlay gateway endpoint is what the registry
  // holds there (containers-config renders it; pinned here so a drift in
  // either place breaks this test rather than the quickstart).
  const containersConfig = readFileSync(
    join(root, 'deploy/docker/all-in-one/containers-config.mjs'),
    'utf8'
  )
  assert.match(containersConfig, /return `\$\{settings\.hostAddr\}:\$\{settings\.ingressPort\}`/)
  assert.match(helloIngressSource, /parseCellEndpoint/)
})
