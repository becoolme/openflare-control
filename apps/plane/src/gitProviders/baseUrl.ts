/**
 * Validation for operator-supplied self-hosted forge base URLs (GitLab,
 * Gitea). The base URL becomes the clone remote prefix and the API origin the
 * git-runner calls with a stored access token, so it must not be able to point
 * that token at cloud metadata services, loopback or link-local addresses, or
 * smuggle credentials or extra request parts.
 *
 * Host classification is the shared SSRF guard in ../outboundUrl.ts under its
 * `private-network` policy: globally routable addresses plus RFC 1918, CGNAT
 * and ULA ranges (self-hosted forges commonly live on internal networks);
 * loopback, link-local, multicast, documentation/transition ranges and cloud
 * metadata endpoints are refused.
 *
 * Limits (documented, not enforced here): hostnames are not resolved, so a
 * DNS name that resolves to a blocked address (or rebinds later) is not
 * caught by this check.
 */
import { blockedEgressHost } from '../outboundUrl.js'

export type BaseUrlResult = { ok: true; baseUrl: string } | { ok: false; reason: string }

/** True when the URL hostname is a blocked name or a blocked IP literal. */
export function isBlockedForgeHost(hostname: string): boolean {
  return blockedEgressHost(hostname, 'private-network')
}

/**
 * Validate and normalize a forge base URL. The result has no trailing slash,
 * e.g. `https://gitlab.example.com` or `https://code.example.com/gitea`.
 */
export function validateForgeBaseUrl(input: unknown): BaseUrlResult {
  if (typeof input !== 'string' || input.length === 0 || input.length > 2048) {
    return { ok: false, reason: 'base URL must be a non-empty string up to 2048 characters' }
  }
  if (!/^[!-~]+$/.test(input) || /[\\%]/.test(input)) {
    return { ok: false, reason: 'base URL contains whitespace, control or escaped characters' }
  }
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return { ok: false, reason: 'base URL is not a valid URL' }
  }
  if (url.protocol !== 'https:' || !/^https:\/\//i.test(input)) {
    return { ok: false, reason: 'base URL must use https' }
  }
  if (url.username || url.password || input.slice(8).split('/')[0]?.includes('@')) {
    return { ok: false, reason: 'base URL must not contain credentials' }
  }
  if (url.search || url.hash || input.includes('?') || input.includes('#')) {
    return { ok: false, reason: 'base URL must not contain a query or fragment' }
  }
  const rawPath = input.slice(8).replace(/^[^/]*/, '')
  if (rawPath.split('/').some((segment) => segment === '.' || segment === '..')) {
    return { ok: false, reason: 'base URL path must not contain dot segments' }
  }
  if (!url.hostname || isBlockedForgeHost(url.hostname)) {
    return { ok: false, reason: 'base URL host is not allowed' }
  }
  const path = url.pathname.replace(/\/+$/, '')
  return { ok: true, baseUrl: `https://${url.host}${path}` }
}
