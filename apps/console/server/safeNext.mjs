/**
 * The post-sign-in redirect target. Shared by the console server
 * (server/session.mjs) and the browser bundle (app/composables/useConsoleAuth.ts),
 * so it must stay free of Node built-ins.
 */

const ORIGIN = 'http://console.local'

/** A same-origin path to return to after sign-in, or `/`. Rejects absolute
 *  and protocol-relative URLs, backslashes and control characters, and
 *  checks the NORMALIZED result too: dot segments and encoded dots
 *  (`/.//evil.example`, `/a/..//evil.example`, `/%2e//evil.example`) collapse
 *  to `//evil.example`, which a browser would treat as another origin. */
export function safeNext(next) {
  if (typeof next !== 'string' || !next.startsWith('/')) return '/'
  if (next.startsWith('//') || next.startsWith('/\\')) return '/'
  // eslint-disable-next-line no-control-regex -- reject control characters
  if (/[\\\u0000-\u001f\u007f]/.test(next)) return '/'
  try {
    const parsed = new URL(next, ORIGIN)
    if (parsed.origin !== ORIGIN) return '/'
    if (parsed.pathname === '/sign-in') return '/'
    const out = parsed.pathname + parsed.search + parsed.hash
    if (!out.startsWith('/') || out.startsWith('//') || out.startsWith('/\\')) return '/'
    return out
  } catch {
    return '/'
  }
}
