/**
 * Console pages served by out-of-process extensions.
 *
 * An extension may declare `manifest.ui.baseUrl`: the internal origin (plus
 * optional path prefix) that the console proxies `/ext/<extensionId>/*` to.
 * This module owns the plane-side rules for that URL and for the console
 * routes an extension feature gates. The base URL is an internal routing
 * detail: it is returned only by owner endpoints and to the console server
 * itself, never to members or to API keys (including the extension's own).
 */
import { OfControlError, type OfExtensionManifestV1Stored } from 'openflare-control'
import { blockedInternalNetworkHost } from './outboundUrl.js'

function invalidBaseUrl(message: string): OfControlError {
  return new OfControlError(400, `ui.baseUrl ${message}`, 'OF_EXTENSION_MANIFEST_INVALID')
}

/** Canonicalize a registered base URL and apply the network rule that can be
 * decided before DNS: http(s) only, no credentials, query or fragment, no
 * public IP literal and no cloud metadata host. DNS names are accepted here
 * because resolution is deployment-local; the console re-checks every DNS
 * answer at connect time and pins the connection to a vetted address. The
 * stored path always ends in `/` so suffixes join without ambiguity. */
export function normalizeExtensionUiBaseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw invalidBaseUrl('must be a valid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalidBaseUrl('must use http or https')
  }
  if (url.username || url.password) throw invalidBaseUrl('must not carry credentials')
  if (url.search || url.hash || value.includes('?') || value.includes('#')) {
    throw invalidBaseUrl('must not carry a query or fragment')
  }
  if (blockedInternalNetworkHost(url.hostname)) {
    throw invalidBaseUrl('must name a loopback, private-network or internal DNS host')
  }
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`
  return url.toString()
}

/** The manifest as it is stored: `ui.baseUrl`, when present, normalized. */
export function normalizeExtensionUiManifest(
  manifest: OfExtensionManifestV1Stored
): OfExtensionManifestV1Stored {
  if (!manifest.ui?.baseUrl) return manifest
  return {
    ...manifest,
    ui: { ...manifest.ui, baseUrl: normalizeExtensionUiBaseUrl(manifest.ui.baseUrl) },
  }
}

/** The manifest with `ui.baseUrl` removed, for any response an API key or a
 * member can read. Other manifest fields are unchanged. */
export function withoutExtensionUiBaseUrl<T>(manifest: T): T {
  if (!manifest || typeof manifest !== 'object') return manifest
  const ui = (manifest as { ui?: unknown }).ui
  if (!ui || typeof ui !== 'object' || !('baseUrl' in ui)) return manifest
  const { baseUrl: _baseUrl, ...rest } = ui as Record<string, unknown>
  void _baseUrl
  return { ...manifest, ui: rest } as T
}

/** The stored base URL if it is still valid, else null. Revalidating on read
 * keeps a hand-edited row from widening the proxy target silently. */
export function storedExtensionUiBaseUrl(manifest: unknown): string | null {
  const value = (manifest as { ui?: { baseUrl?: unknown } } | null)?.ui?.baseUrl
  if (typeof value !== 'string') return null
  try {
    return normalizeExtensionUiBaseUrl(value)
  } catch {
    // ignore: a stored URL that no longer validates means no console UI
    return null
  }
}

function templateSegments(template: string): string[] {
  return template.split('/').filter(Boolean)
}

/** Whether a console route template covers `path`. Templates are prefixes:
 * `/ext/hello/reports` covers `/ext/hello/reports/2024`, a `:param` segment
 * matches any one segment and a segment ending in `*` matches the rest.
 * Treating templates as prefixes errs on the side of gating more paths. */
export function consoleRouteCovers(template: string, path: string): boolean {
  const wanted = templateSegments(template)
  let actual: string[]
  try {
    // Compare what the extension's HTTP server will see after its own
    // percent-decoding, so `%72eports` cannot slip past a `reports` gate.
    actual = path
      .split('/')
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment))
  } catch {
    // ignore: an undecodable path is treated as covered, so it stays gated
    return true
  }
  for (let index = 0; index < wanted.length; index++) {
    const segment = wanted[index]!
    if (segment.endsWith('*')) return true
    const value = actual[index]
    if (value === undefined) return false
    if (segment.startsWith(':')) continue
    if (segment !== value) return false
  }
  return true
}

/** Registry ids of the features whose console routes cover `path`. The
 * proxy is refused unless every one of them is on. */
export function featuresCoveringConsolePath(
  extensionId: string,
  manifest: Pick<OfExtensionManifestV1Stored, 'features'>,
  path: string
): string[] {
  const out: string[] = []
  for (const feature of manifest.features) {
    if (feature.consoleRoutes.some((route) => consoleRouteCovers(route, path))) {
      out.push(extensionFeatureRegistryId(extensionId, feature.id))
    }
  }
  return out
}

/** `ext.<extensionId>.<name>` for either manifest feature id form. */
export function extensionFeatureRegistryId(extensionId: string, featureId: string): string {
  return featureId.startsWith('ext.') ? featureId : `ext.${extensionId}.${featureId}`
}

/** Whether a manifest nav path stays inside the extension's console slot. */
export function extensionNavPathAllowed(extensionId: string, path: string): boolean {
  const slot = `/ext/${extensionId}`
  return path === slot || path.startsWith(`${slot}/`)
}
