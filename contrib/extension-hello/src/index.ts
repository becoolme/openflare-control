/**
 * Reference OpenFlare extension.
 *
 * This package exercises every extension API surface a v1 controller uses:
 * registration, heartbeats, a declared labs feature, opaque configuration,
 * cursor-based event watching and one UI page (served for the console
 * extension proxy).
 */
import {
  EXTENSION_API_VERSION,
  EXTENSION_HEARTBEAT_INTERVAL_MS,
  extensionManifestV1,
  type ExtensionConfigResult,
  type ExtensionEvent,
  type ExtensionEventPage,
  type ExtensionRegistrationResult,
} from 'openflare-control'

export const HELLO_EXTENSION_ID = 'hello'
export const HELLO_EXTENSION_VERSION = '0.1.0'

export const helloManifest = extensionManifestV1.parse({
  features: [
    {
      id: 'hello-labs',
      displayName: 'Hello Labs',
      description: 'Reference labs feature declared by the hello extension.',
      stage: 'labs',
    },
  ],
  navItems: [{ label: 'Hello', path: `/ext/${HELLO_EXTENSION_ID}` }],
  uiBasePath: '/',
})

export type HelloRegistrationResult = ExtensionRegistrationResult
export type HelloEventPage = ExtensionEventPage
export type HelloConfig = ExtensionConfigResult['config']

export interface HelloExtensionOptions {
  planeUrl: string
  token: string
  id?: string
  displayName?: string
  version?: string
  fetch?: typeof fetch
  now?: () => Date
}

export interface HelloExtension {
  readonly id: string
  readonly manifest: typeof helloManifest
  readonly state: {
    registered: boolean
    config: HelloConfig
    cursor: string
    events: ExtensionEvent[]
    lastHeartbeatAt: string | null
  }
  register(): Promise<HelloRegistrationResult>
  heartbeat(
    status?: 'healthy' | 'degraded' | 'unhealthy',
    statusReason?: string
  ): Promise<HelloRegistrationResult>
  readConfig(): Promise<HelloConfig>
  watch(cursor?: string, limit?: number): Promise<HelloEventPage>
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
  const displayName = options.displayName ?? 'Hello Extension'
  const version = options.version ?? HELLO_EXTENSION_VERSION
  const baseUrl = options.planeUrl.replace(/\/+$/, '')
  const doFetch = options.fetch ?? globalThis.fetch
  const now = options.now ?? (() => new Date())
  const state: HelloExtension['state'] = {
    registered: false,
    config: {},
    cursor: '0',
    events: [],
    lastHeartbeatAt: null,
  }

  async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await doFetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${options.token}`,
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(init.headers as Record<string, string> | undefined),
      },
    })
    const text = await response.text()
    let body: unknown
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    if (!response.ok) {
      const error = body && typeof body === 'object' ? (body as { error?: { code?: string } }) : {}
      throw new Error(
        `extension request ${path} failed with ${response.status}${error.error?.code ? ` (${error.error.code})` : ''}`
      )
    }
    return (body as { data: T }).data
  }

  return {
    id,
    manifest: helloManifest,
    state,
    async register() {
      const result = await api<HelloRegistrationResult>('/api/internal/extensions/register', {
        method: 'POST',
        body: JSON.stringify({
          id,
          displayName,
          version,
          extensionApi: EXTENSION_API_VERSION,
          manifest: helloManifest,
        }),
      })
      state.registered = true
      return result
    },
    async heartbeat(status = 'healthy', statusReason) {
      const result = await api<HelloRegistrationResult>('/api/internal/extensions/heartbeat', {
        method: 'POST',
        body: JSON.stringify({
          status,
          ...(statusReason === undefined ? {} : { statusReason }),
        }),
      })
      state.lastHeartbeatAt = now().toISOString()
      return result
    },
    async readConfig() {
      const result = await api<ExtensionConfigResult>(
        `/api/internal/extensions/${encodeURIComponent(id)}/config`
      )
      state.config = result.config
      return result.config
    },
    async watch(cursor = state.cursor, limit = 50) {
      const query = new URLSearchParams({ cursor, limit: String(limit) })
      const result = await api<HelloEventPage>(`/api/internal/extensions/events?${query}`)
      state.cursor = result.cursor
      if (result.events.length > 0) state.events = result.events
      return result
    },
    async handleHttp(request) {
      const url = new URL(request.url)
      if (request.method === 'GET' && url.pathname === '/healthz') {
        return Response.json({ ok: true, extension: id, registered: state.registered })
      }
      if (request.method === 'GET' && url.pathname === '/') {
        const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeHtml(displayName)}</title></head>
<body>
  <main>
    <h1>${escapeHtml(displayName)}</h1>
    <p>Extension <code>${escapeHtml(id)}</code> v${escapeHtml(version)} is registered and watching events.</p>
    <h2>Labs feature</h2>
    <p><code>${escapeHtml(helloManifest.features[0]?.id ?? '')}</code> is declared through the extension manifest and defaults off.</p>
    <h2>Configuration</h2>
    <pre>${escapeHtml(JSON.stringify(state.config, null, 2))}</pre>
    <h2>Watch cursor</h2>
    <p><code>${escapeHtml(state.cursor)}</code> (${state.events.length} recent event(s))</p>
  </main>
</body>
</html>`
        return new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      }
      return Response.json({ error: 'not_found' }, { status: 404 })
    },
  }
}

export const helloHeartbeatIntervalMs = EXTENSION_HEARTBEAT_INTERVAL_MS
