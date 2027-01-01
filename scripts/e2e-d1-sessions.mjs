#!/usr/bin/env node
/**
 * D1 read sessions e2e: read-your-writes through the plane against a
 * replicated database.
 *
 *   DATABASE_URL=... RUNTIME_DIR=../openflare node scripts/e2e-d1-sessions.mjs
 *
 * Real processes, no fakes: the built plane, a real cell-controller, a real
 * `of-sql` writer, and a real `of-sql follower` read replica that replays the
 * writer's object-store chain (fs backend) and serves the read-only D1 wire.
 * The writer and the replica share the bookmark key, exactly as a deployed
 * cell does.
 *
 * The scenario:
 *   1. a write submitted through `POST .../d1/databases/{id}/query` with
 *      `session: "first-primary"` reaches DONE with a signed `bookmark`;
 *   2. a read pinned to that bookmark through the plane sees the write and
 *      returns a bookmark at or after it;
 *   3. the replica serves a read pinned to the write bookmark once it has
 *      replayed that commit, and its watermark bookmark covers it;
 *   4. with the replica held behind (it polls the chain once an hour), a
 *      newer write's bookmark is refused by the replica with
 *      `OF_REPLICA_STALE` while an unpinned replica read still returns the
 *      old value — the lag is real, and the bookmark is what prevents the
 *      stale read;
 *   5. the refused read, retried through the plane with the same bookmark,
 *      returns the new value (the writer fallback the provider performs);
 *   6. after the replica catches up, it serves the newer bookmark with the
 *      new value;
 *   7. a bookmark the cell did not sign never yields data from the replica.
 *
 * Binaries default to `$RUNTIME_DIR/target/debug/{cell-controller,of-sql}`;
 * override with CELL_CONTROLLER_BIN / OF_SQL_BIN. D1_SESSIONS_VERBOSE=1
 * streams process logs, D1_SESSIONS_KEEP=1 keeps the temp directory.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RUNTIME_DIR = resolve(process.env.RUNTIME_DIR ?? join(ROOT, '..', 'openflare'))
const CELL_CONTROLLER_BIN =
  process.env.CELL_CONTROLLER_BIN ?? join(RUNTIME_DIR, 'target/debug/cell-controller')
const OF_SQL_BIN = process.env.OF_SQL_BIN ?? join(RUNTIME_DIR, 'target/debug/of-sql')
const DATABASE_URL = process.env.DATABASE_URL
const VERBOSE = process.env.D1_SESSIONS_VERBOSE === '1'
const KEEP = process.env.D1_SESSIONS_KEEP === '1'
const ADMIN_TOKEN = process.env.PLANE_ADMIN_TOKEN ?? 'd1-sessions-admin-token-0123456789abcdef'
const SIGNING_SECRET =
  process.env.PLANE_SIGNING_SECRET ?? 'd1-sessions-signing-secret-0123456789abcdef'
const SECRETS_KEY = process.env.PLANE_SECRETS_KEY ?? 'd1-sessions-secrets-key-0123456789abcdef'

const BOOKMARK_HEADER = 'x-cf-d1-session-commit-token'
const BOOKMARK_RE = /^[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}$/
const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
const cell = `d1sess-${suffix}`
const team = `t${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const q = (value) => JSON.stringify(value)

async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolvePort(port))
    })
  })
}

async function waitFor(fn, label, timeoutMs = 60_000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(intervalMs)
  }
  throw new Error(`${label} timed out${last ? `: ${last.message ?? last}` : ''}`)
}

// ---------------------------------------------------------------- processes

const processes = []
const logs = new Map()

function start(name, command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd ?? ROOT,
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const ring = logs.get(name) ?? []
  logs.set(name, ring)
  const capture = (chunk) => {
    const text = chunk.toString()
    ring.push(text)
    if (ring.length > 200) ring.shift()
    if (VERBOSE) process.stdout.write(`[${name}] ${text}`)
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  processes.push({ name, child })
  return child
}

async function stopNamed(name, timeoutMs = 8_000) {
  for (const { child } of processes.filter((entry) => entry.name === name).reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    child.kill('SIGTERM')
    const done = await Promise.race([
      new Promise((r) => child.once('exit', () => r(true))),
      sleep(timeoutMs).then(() => false),
    ])
    if (!done) {
      child.kill('SIGKILL')
      await sleep(300)
    }
  }
}

async function stopAll() {
  await Promise.all([...new Set(processes.map((entry) => entry.name))].map((n) => stopNamed(n)))
}

function dumpLogs() {
  for (const [name, ring] of logs) {
    console.error(`\n===== ${name} (last ${ring.length} chunks) =====`)
    console.error(ring.join(''))
  }
}

// ---------------------------------------------------------------- plane API

let planeUrl = ''

async function api(method, path, body) {
  const headers = { authorization: `Bearer ${ADMIN_TOKEN}` }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${planeUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  /** @type {any} */
  let parsed = text
  if (text && (response.headers.get('content-type') ?? '').includes('json')) {
    parsed = JSON.parse(text)
  }
  return { status: response.status, body: parsed }
}

let dbId = ''

/** Submit one statement through the plane and wait for its terminal op. */
async function planeQuery(sql, session) {
  const input = session === undefined ? { sql } : { sql, session }
  const submitted = await api('POST', `/api/v1/cells/${cell}/d1/databases/${dbId}/query`, input)
  assert.equal(submitted.status, 202, `query enqueue: ${q(submitted.body)}`)
  const { opId, statusUrl } = submitted.body.data
  assert.ok(opId && statusUrl, `query enqueue returned ${q(submitted.body)}`)
  return await waitFor(
    async () => {
      const got = await api('GET', `${statusUrl}?waitMs=2000`)
      if (got.status !== 200) return null
      const op = got.body?.data?.op
      if (!op || op.status === 'PENDING') return null
      return op
    },
    `op ${opId} (${sql})`,
    30_000,
    100
  )
}

async function planeDone(sql, session) {
  const op = await planeQuery(sql, session)
  assert.equal(op.status, 'DONE', `${sql}: ${op.status} ${op.error ?? ''}`)
  return op
}

/** Values of column `v` from an EXECUTE result, whatever the statement nesting. */
function valuesOf(result) {
  const out = []
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node.results)) {
      for (const row of node.results) {
        if (row && typeof row === 'object' && !Array.isArray(row) && 'v' in row) out.push(row.v)
        else visit(row)
      }
      return
    }
    if (node.result !== undefined) visit(node.result)
  }
  visit(result)
  return out
}

// ---------------------------------------------------------------- replica

let replicaUrl = ''
let authSecret = Buffer.alloc(0)

/** of-sql service auth: `v1:<ts>:<hmac(ts|method|path?query|sha256(body)|epoch|seq)>`. */
function signReplica(method, pathQuery, body) {
  const ts = Math.floor(Date.now() / 1000)
  const bodySha = createHash('sha256').update(body).digest('hex')
  const mac = createHmac('sha256', authSecret)
    .update(`${ts}|${method}|${pathQuery}|${bodySha}|-|-`)
    .digest('hex')
  return `v1:${ts}:${mac}`
}

async function replicaQuery(sql, session) {
  const path = `/dbs/${dbId}/query`
  const body = Buffer.from(JSON.stringify([{ sql }]))
  const headers = {
    'content-type': 'application/json',
    'x-of-sql-auth': signReplica('POST', path, body),
  }
  if (session !== undefined) headers[BOOKMARK_HEADER] = session
  const response = await fetch(`${replicaUrl}${path}`, { method: 'POST', headers, body })
  const text = await response.text()
  /** @type {any} */
  let parsed = text
  try {
    parsed = JSON.parse(text)
  } catch {
    // keep text for diagnostics
  }
  return { status: response.status, body: parsed, bookmark: response.headers.get(BOOKMARK_HEADER) }
}

async function replicaStatus() {
  const path = '/internal/replica/status'
  const response = await fetch(`${replicaUrl}${path}`, {
    headers: { 'x-of-sql-auth': signReplica('GET', path, Buffer.alloc(0)) },
  })
  if (response.status !== 200) return null
  return await response.json()
}

// ---------------------------------------------------------------- scenario

async function main() {
  assert.ok(DATABASE_URL, 'DATABASE_URL is required')
  assert.ok(
    existsSync(CELL_CONTROLLER_BIN),
    `cell-controller binary missing: ${CELL_CONTROLLER_BIN}`
  )
  assert.ok(existsSync(OF_SQL_BIN), `of-sql binary missing: ${OF_SQL_BIN}`)
  assert.ok(existsSync(join(ROOT, 'apps/plane/dist/main.js')), 'build the plane first')

  const root = await mkdtemp(join(tmpdir(), 'ofd1s-'))
  const dirs = {
    state: join(root, 'state'),
    delivery: join(root, 'delivery'),
    writerDb: join(root, 'writer-db'),
    replicaDb: join(root, 'replica-db'),
    persistence: join(root, 'persistence'),
    bundles: join(root, 'bundles'),
    assets: join(root, 'assets'),
  }
  for (const dir of [root, ...Object.values(dirs)]) {
    await mkdir(dir, { recursive: true })
    await chmod(dir, 0o700)
  }
  const secret = async (name, value) => {
    const path = join(root, name)
    await writeFile(path, value, { mode: 0o600 })
    await chmod(path, 0o600)
    return path
  }
  authSecret = Buffer.from(randomBytes(32).toString('hex'))
  const authFile = await secret('of-sql-auth-secret', authSecret)
  const bookmarkFile = await secret('of-sql-bookmark-secret', randomBytes(32).toString('hex'))
  const cellTokenFile = join(root, 'cell-token')

  const planePort = await freePort()
  const writerPort = await freePort()
  const replicaPort = await freePort()
  const healthPort = await freePort()
  planeUrl = `http://127.0.0.1:${planePort}`
  replicaUrl = `http://127.0.0.1:${replicaPort}`

  // Plane.
  const planeEnv = {
    DATABASE_URL,
    PORT: String(planePort),
    PLANE_ADMIN_TOKEN: ADMIN_TOKEN,
    PLANE_SIGNING_SECRET: SIGNING_SECRET,
    PLANE_SECRETS_KEY: SECRETS_KEY,
    PLANE_BUNDLE_DIR: dirs.bundles,
    PLANE_ASSET_DIR: dirs.assets,
    PLANE_BROWSER_ARTIFACT_DIR: join(root, 'browser-artifacts'),
    PLANE_METRICS_DIR: join(root, 'plane-metrics'),
    PLANE_LOGS_DIR: join(root, 'plane-logs'),
  }
  const migrate = spawnSync('node', ['apps/plane/dist/migrate.js'], {
    cwd: ROOT,
    env: { ...process.env, ...planeEnv },
    stdio: VERBOSE ? 'inherit' : 'pipe',
  })
  assert.equal(migrate.status, 0, `plane migrate failed: ${migrate.stderr ?? ''}`)
  start('plane', 'node', ['apps/plane/dist/main.js'], { env: planeEnv })
  await waitFor(async () => (await fetch(`${planeUrl}/healthz`)).ok, 'plane healthz', 30_000)

  // of-sql writer (fs persistence: every commit is published to the chain
  // the replica replays).
  const persistence = `[persistence]
backend = "fs"
allowSameDeviceDurability = true
fs = { root = ${q(dirs.persistence)} }
`
  const writerConfig = join(root, 'of-sql.toml')
  await writeFile(
    writerConfig,
    `dbRoot = ${q(dirs.writerDb)}
listenTcp = "127.0.0.1:${writerPort}"
bookmarkSecretFile = ${q(bookmarkFile)}
authSecretFile = ${q(authFile)}
globalConcurrency = 16
operationTimeoutMs = 5000
drainTimeoutMs = 2000
bodyMaxBytes = 1048576

${persistence}`,
    { mode: 0o600 }
  )
  start('of-sql', OF_SQL_BIN, [writerConfig], { env: { RUST_LOG: 'info' } })
  await waitFor(
    async () => (await fetch(`http://127.0.0.1:${writerPort}/healthz`)).ok,
    'of-sql writer healthz',
    30_000
  )

  // Cell + team, then the cell-controller (D1 ops only).
  assert.equal((await api('POST', '/api/v1/cells', { cellId: cell })).status, 201)
  const issued = await api('POST', `/api/v1/cells/${cell}/token`)
  assert.equal(issued.status, 201, `cell token: ${q(issued.body)}`)
  await writeFile(cellTokenFile, `${issued.body.data.token}\n`, { mode: 0o600 })
  assert.equal(
    (await api('POST', '/api/v1/teams', { teamId: team, name: 'D1 sessions' })).status,
    201
  )

  const { resolvePlaneSigningKey } = await import(
    pathToFileURL(join(ROOT, 'apps/plane/dist/signing.js')).href
  )
  const key = resolvePlaneSigningKey(SIGNING_SECRET)
  const controllerConfig = join(root, 'cell-controller.toml')
  await writeFile(
    controllerConfig,
    `cell_id = ${q(cell)}
control_plane_url = ${q(planeUrl)}
allow_insecure_http = true
token_file = ${q(cellTokenFile)}
health_listen = "127.0.0.1:${healthPort}"
poll_interval_secs = 1
cron_holder = "d1-sessions"
fence_file = ${q(join(dirs.state, 'fence.json'))}
cron_state_dir = ${q(dirs.state)}
replicas = 1
egress_required = false

[[trusted_keys]]
keyId = ${q(key.keyId)}
publicKey = ${q(key.publicKey)}

[d1sql]
endpoint = "http://127.0.0.1:${writerPort}"
auth_secret_file = ${q(authFile)}
timeout_secs = 5

[[pods]]
id = "pod-0"
dir = ${q(dirs.delivery)}
readyz = "http://127.0.0.1:1"

[report]
enabled = false
`,
    { mode: 0o600 }
  )
  start('cell-controller', CELL_CONTROLLER_BIN, [controllerConfig], { env: { RUST_LOG: 'info' } })

  // Database.
  const created = await waitFor(
    async () => {
      const r = await api('POST', `/api/v1/cells/${cell}/d1/databases`, {
        teamId: team,
        name: `ryw-${suffix}`,
      })
      if (r.status === 201) return r
      if (r.status >= 500) throw new Error(`d1 create ${r.status}: ${q(r.body)}`)
      return null
    },
    'd1 create',
    30_000,
    500
  )
  dbId = created.body.data.database.database_id
  assert.match(dbId, /^[0-9a-z]{26}$/, `database id ${dbId}`)

  // 1. Write with a primary session: the terminal op carries a bookmark.
  await planeDone('CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL)', 'first-primary')
  const w1 = await planeDone("INSERT INTO kv (k, v) VALUES ('a', 1)", 'first-primary')
  const b1 = w1.bookmark
  assert.match(b1 ?? '', BOOKMARK_RE, `write op must carry a signed bookmark: ${q(w1)}`)
  console.log(`write 1 DONE, bookmark ${b1}`)

  // The bookmark is part of the public op read, not only the poll response.
  const listed = await api('GET', `/api/v1/cells/${cell}/d1/databases/${dbId}/ops`)
  assert.equal(listed.status, 200, `d1 op listing: ${q(listed.body)}`)
  assert.ok(
    q(listed.body).includes(b1),
    `D1 op listing must expose the write bookmark: ${q(listed.body).slice(0, 400)}`
  )

  // 2. Read pinned to the write bookmark through the plane.
  const r1 = await planeDone("SELECT v FROM kv WHERE k = 'a'", b1)
  assert.deepEqual(valuesOf(r1.result), [1], `pinned plane read: ${q(r1.result)}`)
  assert.match(r1.bookmark ?? '', BOOKMARK_RE, `pinned read bookmark: ${q(r1)}`)
  assert.ok(r1.bookmark >= b1, `read bookmark ${r1.bookmark} must not precede ${b1}`)
  const unconstrained = await planeDone("SELECT v FROM kv WHERE k = 'a'", 'first-unconstrained')
  assert.deepEqual(valuesOf(unconstrained.result), [1])

  // 3. Start the replica. It replays the chain once at startup and then
  // polls only hourly, so it stays at write 1 until it is restarted.
  const replicaConfig = join(root, 'follower.toml')
  await writeFile(
    replicaConfig,
    `dbRoot = ${q(dirs.replicaDb)}
listenTcp = "127.0.0.1:${replicaPort}"
authSecretFile = ${q(authFile)}
bookmarkSecretFile = ${q(bookmarkFile)}

${persistence}
[follower]
databaseId = ${q(dbId)}
pollIntervalMs = 3600000
retainGenerations = 2
`,
    { mode: 0o600 }
  )
  const startReplica = async (label) => {
    start('of-sql-follower', OF_SQL_BIN, ['follower', '--config', replicaConfig], {
      env: { RUST_LOG: 'info' },
    })
    await waitFor(
      async () => (await fetch(`${replicaUrl}/readyz`)).status === 200,
      `replica readyz (${label})`,
      60_000
    )
  }
  await startReplica('initial')
  const caught = await waitFor(
    async () => {
      const r = await replicaQuery("SELECT v FROM kv WHERE k = 'a'", b1)
      return r.status === 200 ? r : null
    },
    'replica serves the write-1 bookmark',
    30_000
  )
  assert.deepEqual(valuesOf(caught.body), [1], `replica pinned read: ${q(caught.body)}`)
  assert.match(caught.bookmark ?? '', BOOKMARK_RE, 'replica must sign its watermark')
  assert.ok(caught.bookmark >= b1, `replica watermark ${caught.bookmark} must cover ${b1}`)
  const statusBefore = await replicaStatus()
  console.log(`replica at write 1: ${q(statusBefore)}`)

  // 4. A newer write. The replica is now behind it.
  const w2 = await planeDone("UPDATE kv SET v = 2 WHERE k = 'a'", b1)
  const b2 = w2.bookmark
  assert.match(b2 ?? '', BOOKMARK_RE, `write 2 bookmark: ${q(w2)}`)
  assert.ok(b2 > b1, `write 2 bookmark ${b2} must follow ${b1}`)
  console.log(`write 2 DONE, bookmark ${b2}`)

  const stale = await replicaQuery("SELECT v FROM kv WHERE k = 'a'", b2)
  assert.equal(stale.status, 409, `lagging replica must refuse b2: ${q(stale.body)}`)
  assert.equal(stale.body?.code, 'OF_REPLICA_STALE', `refusal code: ${q(stale.body)}`)
  const lagging = await replicaQuery("SELECT v FROM kv WHERE k = 'a'")
  assert.equal(lagging.status, 200, `unpinned replica read: ${q(lagging.body)}`)
  assert.deepEqual(
    valuesOf(lagging.body),
    [1],
    'the replica must really lag: an unpinned read still sees write 1'
  )
  const olderPin = await replicaQuery("SELECT v FROM kv WHERE k = 'a'", b1)
  assert.equal(olderPin.status, 200, 'the replica still serves bookmarks it covers')
  assert.deepEqual(valuesOf(olderPin.body), [1])
  const primaryOnly = await replicaQuery("SELECT v FROM kv WHERE k = 'a'", 'first-primary')
  assert.equal(primaryOnly.status, 409)
  assert.equal(primaryOnly.body?.code, 'OF_REPLICA_PRIMARY_REQUIRED')

  // 5. The refused read, retried through the plane with the same bookmark.
  const fallback = await planeDone("SELECT v FROM kv WHERE k = 'a'", b2)
  assert.deepEqual(valuesOf(fallback.result), [2], `writer fallback read: ${q(fallback.result)}`)
  assert.ok(fallback.bookmark >= b2, `fallback bookmark ${fallback.bookmark} must cover ${b2}`)

  // 6. Catch the replica up; it now serves b2 with the new value.
  await stopNamed('of-sql-follower')
  await startReplica('after write 2')
  const caughtUp = await waitFor(
    async () => {
      const r = await replicaQuery("SELECT v FROM kv WHERE k = 'a'", b2)
      return r.status === 200 ? r : null
    },
    'replica serves the write-2 bookmark',
    30_000
  )
  assert.deepEqual(valuesOf(caughtUp.body), [2], `caught-up replica read: ${q(caughtUp.body)}`)
  assert.ok(caughtUp.bookmark >= b2, `replica watermark ${caughtUp.bookmark} must cover ${b2}`)

  // 7. Bookmarks the cell did not sign are never served by the replica.
  const [epoch, lsn] = b2.split('-')
  const forgedAhead = `${epoch}-${(BigInt(`0x${lsn}`) + 1000n).toString(16).padStart(16, '0')}-${'0'.repeat(16)}`
  for (const forged of [forgedAhead, `${b2.slice(0, -1)}${b2.endsWith('0') ? '1' : '0'}`]) {
    const refused = await replicaQuery("SELECT v FROM kv WHERE k = 'a'", forged)
    assert.equal(refused.status, 409, `forged bookmark ${forged}: ${q(refused.body)}`)
    assert.equal(refused.body?.code, 'OF_REPLICA_BOOKMARK_INVALID')
  }

  console.log(
    `OK: D1 read-your-writes e2e passed (cell ${cell}, database ${dbId}, bookmarks ${b1} -> ${b2})`
  )
  await stopAll()
  if (!KEEP) await rm(root, { recursive: true, force: true })
  else console.log(`kept ${root}`)
}

main().catch(async (error) => {
  console.error(`D1 SESSIONS E2E FAILED: ${error.stack ?? error}`)
  dumpLogs()
  await stopAll()
  process.exit(1)
})
