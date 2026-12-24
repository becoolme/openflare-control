/**
 * Minimal OpenFlare extension (extension API v1).
 *
 * An extension is an out-of-process controller that authenticates to the
 * plane with an extension credential. This one registers a manifest with a
 * single labs feature, heartbeats, reads its own features and configuration,
 * follows the plane event log and serves one HTML page under its UI base
 * path. It is deliberately dependency-free apart from the shared contract in
 * `openflare-control/extension-api`.
 */
import {
  OF_EXTENSION_API_V1,
  OF_EXTENSION_OFFLINE_AFTER_MS,
  ofExtensionRegisterInput,
  type OfExtensionConfigV1Result,
  type OfExtensionFeaturesV1Result,
  type OfExtensionHeartbeatV1Request,
  type OfExtensionHeartbeatV1Result,
  type OfExtensionManifestV1,
  type OfExtensionRegisterV1Request,
  type OfExtensionRegisterV1Result,
} from 'openflare-control/extension-api'

export const HELLO_EXTENSION_ID = 'hello'
export const HELLO_EXTENSION_VERSION = '0.1.0'
/** Local feature name; the plane exposes it as `ext.<id>.greeting`. */
export const HELLO_FEATURE = 'greeting'
/** Configuration key holding the greeting text (UTF-8). */
export const HELLO_GREETING_KEY = 'greeting'
/** Heartbeat well inside the plane's offline window. */
export const HELLO_HEARTBEAT_INTERVAL_MS = Math.floor(OF_EXTENSION_OFFLINE_AFTER_MS / 3)

/** One plane event from `GET /api/v1/watch`. */
export interface HelloWatchEvent {
  readonly seq: number
  readonly kind: string
  readonly resourceKind: string
  readonly resourceId: string
  readonly teamId: string | null
  readonly payload: Record<string, unknown>
  readonly createdAt: string
}

export interface HelloWatchPage {
  readonly events: readonly HelloWatchEvent[]
  readonly cursor: number
}

/** A non-2xx plane response, with the stable `error.code` when present. */
export class HelloApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly body: unknown
  ) {
    super(message)
    this.name = 'HelloApiError'
  }
}

export function helloManifest(id: string = HELLO_EXTENSION_ID): OfExtensionManifestV1 {
  return {
    features: [
      {
        id: HELLO_FEATURE,
        stage: 'labs',
        name: { en: 'Hello greeting', 'zh-CN': '问候示例' },
        description: {
          en: 'Example labs feature declared by the hello extension.',
          'zh-CN': 'hello 示例扩展声明的实验功能。',
        },
        navItems: [id],
        consoleRoutes: [`/ext/${id}/`],
      },
    ],
    navItems: [{ id, label: 'Hello', path: `/ext/${id}` }],
    ui: { basePath: `/ext/${id}` },
  }
}

/** The register body, validated locally against the same schema the plane
 * enforces so a malformed manifest fails before it reaches the network. */
export function helloRegistration(
  options: { id?: string; displayName?: string; version?: string; extensionApi?: number } = {}
): OfExtensionRegisterV1Request {
  const id = options.id ?? HELLO_EXTENSION_ID
  const body: OfExtensionRegisterV1Request = {
    id,
    displayName: options.displayName ?? 'Hello',
    version: options.version ?? HELLO_EXTENSION_VERSION,
    extensionApi: options.extensionApi ?? OF_EXTENSION_API_V1,
    manifest: helloManifest(id),
  }
  ofExtensionRegisterInput.parse(body)
  return body
}

export interface HelloExtensionOptions {
  /** Plane origin, e.g. `http://plane:8787`. */
  planeUrl: string
  /** Extension credential (`ofk_...`) minted for this extension id. */
  token: string
  id?: string
  displayName?: string
  version?: string
  /** Override only to speak a different protocol major (contract tests). */
  extensionApi?: number
  fetch?: typeof fetch
}

export interface HelloState {
  registered: boolean
  installationId: string | null
  featureOn: boolean
  greeting: string | null
  configRevision: number | null
  cursor: number | null
  eventsSeen: number
  lastEventKind: string | null
}

export interface HelloExtension {
  readonly id: string
  readonly basePath: string
  readonly state: HelloState
  register(): Promise<OfExtensionRegisterV1Result>
  heartbeat(
    status?: OfExtensionHeartbeatV1Request['status'],
    statusReason?: string | null
  ): Promise<OfExtensionHeartbeatV1Result>
  features(): Promise<OfExtensionFeaturesV1Result>
  /** Reads this extension's configuration. `forExtensionId` exists only to
   * show that naming another extension is refused. */
  readConfig(forExtensionId?: string): Promise<OfExtensionConfigV1Result>
  /** One page of the plane event log after the stored cursor (or from the
   * current head on the first call). Needs the `events:read` scope. */
  watch(options?: { waitSeconds?: number; kinds?: readonly string[] }): Promise<HelloWatchPage>
  handleHttp(request: Request): Promise<Response>
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function createHelloExtension(options: HelloExtensionOptions): HelloExtension {
  const id = options.id ?? HELLO_EXTENSION_ID
  const displayName = options.displayName ?? 'Hello'
  const baseUrl = options.planeUrl.replace(/\/+$/, '')
  const doFetch = options.fetch ?? globalThis.fetch
  const basePath = `/ext/${id}`
  const featureId = `ext.${id}.${HELLO_FEATURE}`
  const state: HelloState = {
    registered: false,
    installationId: null,
    featureOn: false,
    greeting: null,
    configRevision: null,
    cursor: null,
    eventsSeen: 0,
    lastEventKind: null,
  }

  async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const response = await doFetch(`${baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Bearer ${options.token}`,
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
    const text = await response.text()
    let body: unknown
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    if (!response.ok) {
      const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error
      const code = typeof error?.code === 'string' ? error.code : null
      const message = typeof error?.message === 'string' ? error.message : response.statusText
      throw new HelloApiError(
        response.status,
        code,
        `${init.method ?? 'GET'} ${path} failed with ${response.status}${code ? ` ${code}` : ''}: ${message}`,
        body
      )
    }
    return (body as { data: T }).data
  }

  return {
    id,
    basePath,
    state,
    async register() {
      const result = await api<OfExtensionRegisterV1Result>('/api/internal/extensions/register', {
        method: 'POST',
        body: helloRegistration({
          id,
          displayName,
          ...(options.version === undefined ? {} : { version: options.version }),
          ...(options.extensionApi === undefined ? {} : { extensionApi: options.extensionApi }),
        }),
      })
      state.registered = true
      state.installationId = result.installationId
      return result
    },
    async heartbeat(status = 'healthy', statusReason) {
      const body: OfExtensionHeartbeatV1Request =
        statusReason === undefined ? { status } : { status, statusReason }
      return api<OfExtensionHeartbeatV1Result>('/api/internal/extensions/heartbeat', {
        method: 'POST',
        body,
      })
    },
    async features() {
      const result = await api<OfExtensionFeaturesV1Result>('/api/internal/extensions/features')
      state.featureOn = result.features.some(
        (feature) => feature.id === featureId && feature.status === 'on'
      )
      return result
    },
    async readConfig(forExtensionId) {
      const query =
        forExtensionId === undefined ? '' : `?extensionId=${encodeURIComponent(forExtensionId)}`
      const result = await api<OfExtensionConfigV1Result>(`/api/internal/extensions/config${query}`)
      const greeting = result.configs.find((config) => config.key === HELLO_GREETING_KEY)
      state.greeting = greeting
        ? Buffer.from(greeting.valueBase64, 'base64').toString('utf8')
        : null
      state.configRevision = greeting?.revision ?? null
      return result
    },
    async watch(watchOptions = {}) {
      const query = new URLSearchParams()
      if (state.cursor !== null) query.set('since', String(state.cursor))
      if (watchOptions.waitSeconds !== undefined)
        query.set('wait', String(watchOptions.waitSeconds))
      if (watchOptions.kinds?.length) query.set('kinds', watchOptions.kinds.join(','))
      const suffix = query.size > 0 ? `?${query}` : ''
      const page = await api<HelloWatchPage>(`/api/v1/watch${suffix}`)
      state.cursor = page.cursor
      state.eventsSeen += page.events.length
      state.lastEventKind = page.events.at(-1)?.kind ?? state.lastEventKind
      return page
    },
    async handleHttp(request) {
      const url = new URL(request.url)
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } })
      }
      if (url.pathname === '/healthz') {
        return Response.json({ ok: true, extension: id, registered: state.registered })
      }
      if (url.pathname === basePath || url.pathname === `${basePath}/`) {
        const greeting = state.greeting ?? 'Hello from an OpenFlare extension.'
        const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeHtml(displayName)}</title></head>
<body>
  <main>
    <h1>${escapeHtml(greeting)}</h1>
    <p>Extension <code>${escapeHtml(id)}</code> is ${state.registered ? 'registered' : 'not registered'}.</p>
    <p>Feature <code>${escapeHtml(featureId)}</code> is ${state.featureOn ? 'on' : 'off'}.</p>
    <p>Events seen: ${state.eventsSeen}${state.lastEventKind ? ` (last: <code>${escapeHtml(state.lastEventKind)}</code>)` : ''}.</p>
  </main>
</body>
</html>`
        return new Response(request.method === 'HEAD' ? null : html, {
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          },
        })
      }
      return Response.json({ error: 'not_found' }, { status: 404 })
    },
  }
}
