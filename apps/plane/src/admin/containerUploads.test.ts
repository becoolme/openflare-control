/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this handler test */
/** Detection-preview handler bounds: concurrent previews of one stored
 * upload are capped (excess refuse 429), a preview past its deadline is
 * cancelled (504), and a client disconnect cancels the inflation promptly
 * (499) and frees the slot. The pool and object store are fakes; the route
 * registration, limiter, detector and error mapping are the real ones. */
import { gzipSync } from 'node:zlib'
import { Readable } from 'node:stream'
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import type { ContainerUploadStore } from '../containerUploadStore.js'
import type { AdminDeps } from './context.js'
import { registerContainerUploads } from './containerUploads.js'

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0'
}

function tarGz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = []
  for (const [name, content] of Object.entries(files)) {
    const bytes = Buffer.from(content)
    const block = Buffer.alloc(512)
    block.write(name, 0, 100, 'utf8')
    block.write(octal(0o644, 8), 100, 'ascii')
    block.write(octal(0, 8), 108, 'ascii')
    block.write(octal(0, 8), 116, 'ascii')
    block.write(octal(bytes.byteLength, 12), 124, 'ascii')
    block.write(octal(0, 12), 136, 'ascii')
    block.write('        ', 148, 'ascii')
    block.write('0', 156, 'ascii')
    block.write('ustar\0', 257, 'ascii')
    block.write('00', 263, 'ascii')
    let sum = 0
    for (const byte of block) sum += byte
    block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
    blocks.push(block)
    if (bytes.byteLength > 0) {
      const padded = Buffer.alloc(Math.ceil(bytes.byteLength / 512) * 512)
      bytes.copy(padded)
      blocks.push(padded)
    }
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}

const BODY = tarGz({
  'package.json': JSON.stringify({ dependencies: { vite: '^6.0.0' } }),
  'index.html': '<div id="app"></div>\n',
})
const CELL = 'cell-a'
const TEAM = 'team-a'
const UPLOAD_ID = 'upl_' + 'a'.repeat(24)
const PREVIEW_PATH = `/api/v1/cells/${CELL}/teams/${TEAM}/containers/demo/uploads/${UPLOAD_ID}/detection-preview`

/** Store whose streams wait on a gate the test opens, so a preview can be
 * held mid-inflation deterministically instead of racing real CPU work. */
class GatedStore implements ContainerUploadStore {
  openCount = 0
  /** Streams handed out by `open`, for asserting a late open was destroyed. */
  readonly streams: Readable[] = []
  /** When true, `open` itself waits on the open gate before resolving. */
  gateOpenPhase = false
  private gate: Promise<void>
  private releaseGate: () => void = () => undefined
  private openGatePromise: Promise<void>
  private releaseOpenGate: () => void = () => undefined

  constructor() {
    this.gate = new Promise<void>((resolve) => {
      this.releaseGate = resolve
    })
    this.openGatePromise = new Promise<void>((resolve) => {
      this.releaseOpenGate = resolve
    })
  }

  openGate(): void {
    this.releaseGate()
  }

  releaseOpen(): void {
    this.releaseOpenGate()
  }

  async putStream(): Promise<{ sha256: string; bytes: number }> {
    throw new Error('not used by preview tests')
  }
  async get(): Promise<Uint8Array | null> {
    return new Uint8Array(BODY)
  }
  async open(): Promise<Readable | null> {
    this.openCount += 1
    if (this.gateOpenPhase) await this.openGatePromise
    const gate = this.gate
    const stream = Readable.from(
      (async function* () {
        await gate
        yield BODY
      })()
    )
    this.streams.push(stream)
    return stream
  }
  async delete(): Promise<void> {}
  async list(): Promise<{ uploadId: string; createdAtMs: number | null }[]> {
    return []
  }
}

function makeApp(store: GatedStore, imageBuilds: NonNullable<AdminDeps['imageBuilds']>): Hono {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('masterPrincipal', true)
    c.set('auditActor', { kind: 'admin', id: 'master' })
    await next()
  })
  // The plane's top-level error mapping, reduced to the envelope these
  // assertions read; route registration itself is the production code.
  app.onError((error, c) => {
    if (error instanceof OfControlError) {
      return c.json(
        {
          data: null,
          error: { code: error.errorCode ?? 'REQUEST_REJECTED', message: error.message },
        },
        error.status as 400
      )
    }
    return c.json({ data: null, error: { code: 'INTERNAL_ERROR', message: 'internal error' } }, 500)
  })
  const pool = {
    query: async (sql: string) => {
      if (sql.includes('from plane_teams')) return { rows: [{ '?column?': 1 }] }
      if (sql.includes('from plane_container_uploads')) {
        return {
          rows: [
            {
              status: 'READY',
              expires_at: new Date(Date.now() + 60_000),
              storage_key: UPLOAD_ID,
            },
          ],
        }
      }
      return { rows: [] }
    },
  }
  const deps = {
    pool,
    containerUploadStore: store,
    imageBuilds: { enabled: true, ...imageBuilds },
  } as unknown as AdminDeps
  registerContainerUploads(app, deps)
  return app
}

async function settleWithin<T>(
  // Hono's test client answers `Response | Promise<Response>`; accept both.
  promise: Promise<T> | T,
  ms: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

describe('container upload detection preview bounds', () => {
  it('bounds parallel previews of one upload: excess refuse 429 before opening the object', async () => {
    const store = new GatedStore()
    const app = makeApp(store, {
      detectionPreviewMaxConcurrent: 4,
      detectionPreviewMaxPerPrincipal: 1,
      detectionPreviewMaxPerTeam: 2,
      detectionPreviewTimeoutMs: 5_000,
    })

    const previews = Array.from({ length: 4 }, () => app.request(PREVIEW_PATH))
    // Let every request reach the limiter while the admitted preview is
    // still gated mid-stream: only the admitted one may open the object.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(store.openCount).toBe(1)

    store.openGate()
    const responses = await Promise.all(
      previews.map((preview) => settleWithin(preview, 5_000, 'parallel preview'))
    )
    const results = await Promise.all(
      responses.map(async (res) => ({ status: res.status, body: (await res.json()) as any }))
    )
    expect(results.map((r) => r.status).sort()).toEqual([200, 429, 429, 429])
    for (const refused of results.filter((r) => r.status === 429)) {
      expect(refused.body.error.code).toBe('OF_BUILD_CONTEXT_DETECTION_BUSY')
    }
    const admitted = results.find((r) => r.status === 200)
    expect(admitted?.body.data.plan.ok).toBe(true)
    expect(admitted?.body.data.plan.plan.detection.framework).toBe('vite-spa')
    expect(admitted?.body.data.portHint).toBe(8080)
  })

  it('cancels a preview that exceeds its deadline and frees the slot', async () => {
    const store = new GatedStore()
    const app = makeApp(store, {
      detectionPreviewMaxConcurrent: 1,
      detectionPreviewMaxPerPrincipal: 1,
      detectionPreviewMaxPerTeam: 1,
      detectionPreviewTimeoutMs: 60,
    })

    const started = Date.now()
    const res = await settleWithin(app.request(PREVIEW_PATH), 2_000, 'timed-out preview')
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(res.status).toBe(504)
    expect(((await res.json()) as any).error.code).toBe('OF_BUILD_CONTEXT_TIMEOUT')

    // The slot was released: with the gate open, the next preview completes
    // with the same detection result a legitimate preview returns.
    store.openGate()
    const next = await settleWithin(app.request(PREVIEW_PATH), 5_000, 'preview after timeout')
    expect(next.status).toBe(200)
    const body = (await next.json()) as any
    expect(body.data.plan.plan.detection.framework).toBe('vite-spa')
  })

  it('cancels promptly when the client disconnects and frees the slot', async () => {
    const store = new GatedStore()
    const app = makeApp(store, {
      detectionPreviewMaxConcurrent: 1,
      detectionPreviewMaxPerPrincipal: 1,
      detectionPreviewMaxPerTeam: 1,
      detectionPreviewTimeoutMs: 30_000,
    })

    const controller = new AbortController()
    const preview = app.request(PREVIEW_PATH, { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(store.openCount).toBe(1)
    const started = Date.now()
    controller.abort()
    const res = await settleWithin(preview, 2_000, 'disconnected preview')
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(res.status).toBe(499)
    expect(((await res.json()) as any).error.code).toBe('OF_BUILD_CONTEXT_CANCELLED')

    store.openGate()
    const next = await settleWithin(app.request(PREVIEW_PATH), 5_000, 'preview after disconnect')
    expect(next.status).toBe(200)
    expect(((await next.json()) as any).data.plan.ok).toBe(true)
  })

  it('deadline also bounds a stalled store open and destroys the late stream', async () => {
    const store = new GatedStore()
    store.gateOpenPhase = true
    const app = makeApp(store, {
      detectionPreviewMaxConcurrent: 1,
      detectionPreviewMaxPerPrincipal: 1,
      detectionPreviewMaxPerTeam: 1,
      detectionPreviewTimeoutMs: 60,
    })

    const res = await settleWithin(app.request(PREVIEW_PATH), 2_000, 'stalled-open preview')
    expect(res.status).toBe(504)
    expect(((await res.json()) as any).error.code).toBe('OF_BUILD_CONTEXT_TIMEOUT')
    expect(store.streams).toHaveLength(0)

    // The open eventually lands: its stream is destroyed, not leaked, and
    // the slot is already free for the next preview.
    store.releaseOpen()
    store.openGate()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(store.streams[0]?.destroyed).toBe(true)

    const next = await settleWithin(app.request(PREVIEW_PATH), 5_000, 'preview after stalled open')
    expect(next.status).toBe(200)
  })
})
