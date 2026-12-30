/** Shared real-backend harness: boots the actual plane (real Postgres,
 *  real signing, in-memory bundle store) on a loopback port plus the real
 *  console server as a child process. Used by both the proxy-level backend
 *  e2e and the playwright browser e2e. Nothing is mocked. */
import { spawn, type ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { Pool } from 'pg'
import type { Browser, BrowserContext, BrowserContextOptions } from 'playwright'
// @ts-expect-error -- plane has no exported types entrypoint for its src
import { createApp } from '../../plane/src/routes.js'
// @ts-expect-error -- same workspace source import as the plane factory
import { MemoryAssetStore } from '../../plane/src/assetStore.js'
// @ts-expect-error -- same
import { createPlaneStore } from '../../plane/src/store.js'
// @ts-expect-error -- same
import { resolvePlaneSigningKey } from '../../plane/src/signing.js'
// @ts-expect-error -- same
import { createSecretsCipher } from '../../plane/src/secretsCipher.js'
// @ts-expect-error -- same
import { testMetricsStore } from '../../plane/src/metrics/testing.js'
// @ts-expect-error -- same workspace source import as the plane factory
import { testLogStore, TailHub } from '../../plane/src/logstore/index.js'
// @ts-expect-error -- same
import { ingestCellReport } from '../../plane/src/metrics/ingest.js'
// @ts-expect-error -- same
import { MemoryContainerUploadStore } from '../../plane/src/containerUploadStore.js'
// @ts-expect-error -- same
import { createGitHubBindingTestDeps } from '../../plane/src/gitProviders/githubBindingTesting.js'
// @ts-expect-error -- same workspace source import as the plane factory
import { FeatureFlags } from '../../plane/src/featureFlags.js'
import type { S3TransportOptions } from '../../plane/src/s3Client.js'

export const TOKEN = 'console-e2e-admin-token-000000000001'
/** The console admin password (`CONSOLE_AUTH_PASSWORD`). The plane checks it
 *  on sign-in as login `admin`. */
export const PASSWORD = 'console-e2e-password'
export const SETUP_TOKEN = 'console-e2e-setup-token-0000000001'
/** The deterministic plane secret-storage key every harness boots with. */
export const SECRETS_KEY = 'console-e2e-cipher-key-00001'
const hyperdriveDnsLookup = async () => [{ address: '93.184.215.14', family: 4 }]
/** Only for a console booted with `legacyBasicAuth`. */
export const AUTH = 'Basic ' + Buffer.from(`admin:${PASSWORD}`).toString('base64')

class MemoryBundles {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    this.objects.set(key.slice(key.lastIndexOf('/') + 1), body)
    return { key, sha256: '' }
  }
  async get(key: string) {
    const body = this.objects.get(key.slice(key.lastIndexOf('/') + 1))
    if (!body) return null
    return {
      stream: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(body)
          c.close()
        },
      }),
      bytes: body.byteLength,
    }
  }
}

export interface Harness {
  pool: Pool
  planeServer: Server
  consoleProc: ChildProcess
  consolePort: number
  /** Set with `consolePublicOrigin`: `http://localhost:<consolePort>`, the
   *  passkey relying party the plane was configured with. */
  consoleOrigin?: string
  /** Write worker log records straight into the plane's log store, the same
   *  store the ingest endpoint writes and every log API reads. Records keep
   *  the given `seq`/`tsMs`; omitted columns take the ingest defaults. The
   *  owning team defaults to the `team:` prefix of a worker id. */
  seedLogs: (cellId: string, records: SeedLog[]) => Promise<void>
  close: () => Promise<void>
}

/** One log row for {@link Harness.seedLogs}. */
export interface SeedLog {
  workerId: string
  seq: number
  tsMs: number
  message: string
  teamId?: string
  bootId?: string
  level?: string
  kind?: string
  outcome?: string | null
  status?: number | null
  code?: string | null
  invocationId?: string | null
}

/** A port nothing listens on right now (the console binds it next). */
async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
  const port = (probe.address() as { port: number }).port
  await new Promise<void>((r) => probe.close(() => r()))
  return port
}

export async function bootHarness(
  git?: {
    gitCatalogUrl: string
    gitRunnerToken: string
  },
  options: {
    legacyBasicAuth?: boolean
    consolePublicOrigin?: boolean
    imageBuilds?: boolean
    /** Boot as an unclaimed installation with the one-time setup token. */
    firstRunSetup?: boolean
    resolveImageDigest?: (image: string) => Promise<string>
    /** In-process TXT lookup for custom hostname verification (no real DNS). */
    resolveHostnameTxt?: (name: string) => Promise<string[][]>
    /** Volume-backup encryption recipients the plane is configured with. */
    backupAgeRecipients?: readonly string[]
    /** Test-only S3 transport override for plane-dialed volume-backup requests. */
    backupS3Transport?: S3TransportOptions
  } = {}
): Promise<Harness> {
  // Passkeys bind to CONSOLE_PUBLIC_ORIGIN, so the console port must be
  // known before the plane is configured.
  const fixedPort = options.consolePublicOrigin ? await freePort() : 0
  const consoleOrigin = fixedPort ? `http://localhost:${fixedPort}` : undefined
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL required')
  // hermetic database per harness: vitest runs test files in parallel, and
  // concurrent schema application against one shared database races on
  // catalog rows (pg_type_typname_nsp_index). each boot creates its own
  // scratch database and drops it on close.
  const base = new URL(url)
  const dbName = `e2e_${Math.random().toString(16).slice(2, 12)}`
  const maint = new Pool({ connectionString: url })
  await maint.query(`CREATE DATABASE "${dbName}"`)
  base.pathname = `/${dbName}`
  const pool = new Pool({ connectionString: base.toString() })
  await pool.query(await readFile(join(process.cwd(), '../plane/src/schema.sql'), 'utf8'))
  const logstore = testLogStore()
  const featureFlags = new FeatureFlags(pool, {
    provisioning: {
      imageBuildPipeline: Boolean(options.imageBuilds),
      gitDeploymentPipeline: Boolean(git?.gitRunnerToken),
    },
  })
  await featureFlags.refresh()
  const app = createApp({
    ...git,
    featureFlags,
    store: createPlaneStore(pool),
    pool,
    bundleStore: new MemoryBundles() as never,
    assetStore: new MemoryAssetStore(),
    adminToken: TOKEN,
    consolePassword: options.firstRunSetup ? undefined : PASSWORD,
    setupToken: options.firstRunSetup ? SETUP_TOKEN : undefined,
    secrets: createSecretsCipher(SECRETS_KEY),
    hyperdriveDnsLookup,
    signing: resolvePlaneSigningKey('console-e2e-signing-secret-0123456789'),
    metrics: testMetricsStore(),
    logstore,
    tailHub: new TailHub(),
    // Bind-time repository checks hit GitHub; answer them in-process.
    gitBinding: createGitHubBindingTestDeps().deps,
    ...(options.resolveImageDigest ? { resolveImageDigest: options.resolveImageDigest } : {}),
    ...(options.resolveHostnameTxt ? { resolveHostnameTxt: options.resolveHostnameTxt } : {}),
    // Mirror the one-click deployment: worker creation auto-attaches
    // `<name>.<domain>` as the MANAGED hostname the console renders.
    defaultWorkerDomain: 'workers.example.com',
    ...(options.backupAgeRecipients ? { backupAgeRecipients: options.backupAgeRecipients } : {}),
    ...(options.backupS3Transport ? { backupS3Transport: options.backupS3Transport } : {}),
    ...(options.imageBuilds
      ? {
          containerUploadStore: new MemoryContainerUploadStore(),
          imageBuilds: {
            enabled: true,
            uploadMaxBytes: 1024 * 1024,
            uploadTtlMs: 60_000,
            uploadStorageBytes: 8 * 1024 * 1024,
          },
        }
      : {}),
    ...(consoleOrigin ? { consolePublicOrigin: consoleOrigin } : {}),
  })
  // PLANE_WRITE_DELAY_MS (tests only, unset in CI): inject latency into the
  // plane's write path only, emulating a plane whose writes lose races
  // against reads under load (contended postgres in the CI lane). Exists so
  // timing-sensitivity regressions can be verified deterministically — e.g.
  // the D1 time-travel op-gate race of #299 reproduces byte-identically with
  // PLANE_WRITE_DELAY_MS=400 against the pre-fix test. Unset: zero cost, the
  // request passes straight through.
  const writeDelayMs = Number(process.env.PLANE_WRITE_DELAY_MS ?? 0)
  const planeServer = createServer((req, res) => {
    const writeDelay = req.method !== 'GET' && req.method !== 'HEAD' ? writeDelayMs : 0
    const respond = (r: Response) =>
      r.arrayBuffer().then((buf) => {
        res.writeHead(r.status, Object.fromEntries(r.headers.entries()))
        res.end(Buffer.from(buf))
      })
    const fail = () => res.writeHead(500).end()
    // The real plane refreshes this cache on a timer. Console e2e changes
    // capability rows directly in Postgres, so make the feature read itself
    // observe those rows deterministically instead of racing that timer.
    const refreshFeatures =
      req.method === 'GET' && req.url?.split('?')[0] === '/api/v1/features'
        ? featureFlags.refresh()
        : Promise.resolve()
    if (writeDelay <= 0) {
      refreshFeatures
        .then(() =>
          app.fetch(
            new Request(`http://x${req.url}`, {
              method: req.method,
              headers: req.headers as never,
              ...(req.method !== 'GET' && req.method !== 'HEAD'
                ? { body: req, duplex: 'half' as const }
                : {}),
            })
          )
        )
        .then(respond)
        .catch(fail)
      return
    }
    // delayed path: the body must be buffered first — the delayed dispatch
    // can no longer consume the request stream lazily
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      setTimeout(() => {
        const method = req.method ?? 'GET'
        app
          .fetch(
            new Request(`http://x${req.url}`, {
              method,
              headers: req.headers as never,
              body: Buffer.concat(chunks),
              duplex: 'half',
            })
          )
          .then(respond)
          .catch(fail)
      }, writeDelay)
    })
  })
  await new Promise<void>((r) => planeServer.listen(0, '127.0.0.1', r))
  const planePort = (planeServer.address() as { port: number }).port

  const consoleProc = spawn(process.execPath, [join(process.cwd(), 'server/main.mjs')], {
    env: {
      ...process.env,
      PORT: String(fixedPort),
      PLANE_URL: `http://127.0.0.1:${planePort}`,
      PLANE_ADMIN_TOKEN: TOKEN,
      CONSOLE_AUTH_PASSWORD: PASSWORD,
      CONSOLE_LEGACY_BASIC_AUTH: options.legacyBasicAuth ? 'true' : '',
    },
    stdio: 'pipe',
  })
  consoleProc.stderr?.on('data', (d) => console.error('[console stderr]', String(d).slice(0, 300)))
  const consolePort = await new Promise<number>((resolvePort, reject) => {
    let buf = ''
    consoleProc.stdout?.on('data', (d) => {
      buf += String(d)
      const m = buf.match(/listening on :(\d+)/)
      if (m) resolvePort(Number(m[1]))
    })
    consoleProc.on('exit', (code) => reject(new Error(`console exited early: ${code}`)))
    setTimeout(() => reject(new Error('console did not announce a port')), 8_000)
  })
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      await fetch(`http://127.0.0.1:${consolePort}/console-healthz`)
      break
    } catch {
      if (Date.now() > deadline) throw new Error('console server did not start')
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  const seedLogs = async (cellId: string, records: SeedLog[]): Promise<void> => {
    await logstore.writeBatch(
      cellId,
      '',
      records.map((record) => ({
        teamId: record.workerId.slice(0, Math.max(0, record.workerId.indexOf(':'))),
        bootId: '',
        level: 'info',
        kind: '',
        outcome: null,
        status: null,
        code: null,
        truncated: false,
        invocationId: null,
        meta: null,
        fields: null,
        ...record,
      }))
    )
  }
  const close = async () => {
    consoleProc?.kill()
    planeServer?.close()
    await pool?.end()
    try {
      await maint.query(`DROP DATABASE IF EXISTS "${dbName}"`)
    } finally {
      await maint.end()
    }
  }
  return { pool, planeServer, consoleProc, consolePort, consoleOrigin, seedLogs, close }
}

/** Sign in through the console's sign-in endpoint and return the session
 *  cookie (`of_session=…`: the plain-HTTP loopback fallback). */
export async function signIn(
  consolePort: number,
  login = 'admin',
  password = PASSWORD
): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${consolePort}/api/v1/auth/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-openflare-console-request': '1' },
    body: JSON.stringify({ login, password }),
  })
  if (res.status !== 201) throw new Error(`sign-in failed: ${res.status} ${await res.text()}`)
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('of_session='))
  if (!cookie) throw new Error('sign-in set no session cookie')
  return cookie.split(';')[0]!
}

const adminCookies = new Map<number, Promise<string>>()
/** One cached admin session per console, for API calls made by tests. */
export function adminCookie(consolePort: number): Promise<string> {
  let cookie = adminCookies.get(consolePort)
  if (!cookie) {
    cookie = signIn(consolePort)
    cookie.catch(() => adminCookies.delete(consolePort))
    adminCookies.set(consolePort, cookie)
  }
  return cookie
}

/**
 * A browser context signed in to the console. `viaPage` fills in the real
 * sign-in form; otherwise the context's own request client posts to the same
 * endpoint (the cookie lands in the context's jar either way).
 */
export async function signedInContext(
  browser: Browser,
  consolePort: number,
  options: BrowserContextOptions & { login?: string; password?: string; viaPage?: boolean } = {}
): Promise<BrowserContext> {
  const { login = 'admin', password = PASSWORD, viaPage = false, ...contextOptions } = options
  const origin = `http://127.0.0.1:${consolePort}`
  const ctx = await browser.newContext(contextOptions)
  if (viaPage) {
    const page = await ctx.newPage()
    await page.goto(origin + '/sign-in', { waitUntil: 'domcontentloaded' })
    await page.getByLabel('Login').fill(login)
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.waitForURL((url) => url.pathname !== '/sign-in')
    await page.close()
  } else {
    const res = await ctx.request.post(origin + '/api/v1/auth/sign-in', {
      headers: { 'x-openflare-console-request': '1' },
      data: { login, password },
    })
    if (res.status() !== 201) throw new Error(`sign-in failed: ${res.status()} ${await res.text()}`)
  }
  return ctx
}

/** Minimal api helper through the console proxy, as the signed-in admin. */
export async function api(
  consolePort: number,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; body: { data?: never; error?: { message: string } } }> {
  const mutation = !['GET', 'HEAD'].includes(method.toUpperCase())
  const res = await fetch(`http://127.0.0.1:${consolePort}${path}`, {
    method,
    headers: {
      cookie: await adminCookie(consolePort),
      ...(mutation ? { 'x-openflare-console-request': '1' } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let parsed: unknown = null
  try {
    parsed = JSON.parse(text)
  } catch {
    /* html or empty */
  }
  return { status: res.status, body: parsed as never }
}

/** Metrics live in the plane's store, not Postgres: seed through it. */
export function seedResourceSample(
  cell: string,
  kind: 'd1' | 'queue' | 'do' | 'workflow',
  id: string,
  ms: number,
  values: Record<string, number>,
  partial = false
) {
  const labels = { cell, kind, id }
  testMetricsStore().write('resource', [
    ...Object.entries(values).map(([metric, value]) => ({
      metric,
      kind: 'gauge' as const,
      labels,
      ts: ms,
      value,
    })),
    { metric: 'partial', kind: 'gauge' as const, labels, ts: ms, value: partial ? 1 : 0 },
  ])
}

/** Ingest a minimal cell report (pods only) the way the plane does. */
export function ingestPodReport(cellId: string, sampledAtMs: number, pods: unknown[]) {
  ingestCellReport(testMetricsStore(), { cellId, sampledAtMs, windowMs: 30_000, pods })
}
