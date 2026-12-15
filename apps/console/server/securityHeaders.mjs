/**
 * Browser hardening headers for the console server.
 *
 * The Content-Security-Policy is restrictive by default and carries a
 * SHA-256 hash for every inline executable script in the built SPA shell
 * (the theme bootstrap in `nuxt.config.ts`, Nuxt's import map and its
 * `window.__NUXT__` config block). Those blocks change on every build — the
 * entry chunk name and the build id are build output — so the hashes are
 * collected from the served `public` directory at startup instead of being
 * pinned in source. Whoever can write that directory already controls the
 * same-origin scripts the policy allows, so hashing its inline scripts
 * grants nothing new; what it prevents is a script injected into a
 * response (a future `v-html` regression, a compromised stylesheet path)
 * running in the console origin, where it could call the session API.
 *
 * Inline styles stay allowed: the templates use `style="…"` attributes
 * throughout, which CSP can only express as `'unsafe-inline'` for styles.
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** One year. Emitted only in secure-cookie mode (see `main.mjs`), never for
 *  plain-HTTP loopback development. No `includeSubDomains`/`preload`: the
 *  console origin is one host, and pinning every subdomain to HTTPS is a
 *  deployment-wide commitment this header should not silently make. */
export const STRICT_TRANSPORT_SECURITY = 'max-age=31536000'

/** Script element types that execute (or, for import maps, take effect).
 *  Data blocks such as Nuxt's `application/json` payload are not scripts
 *  and need no hash. */
const EXECUTABLE_SCRIPT_TYPES = new Set([
  '',
  'module',
  'importmap',
  'text/javascript',
  'application/javascript',
])

const BASE64_SHA256 = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * SHA-256 hashes (base64) of the inline executable scripts in an HTML
 * document, in document order without duplicates. Scripts with a `src`
 * are external files and are covered by `'self'`, not by a hash.
 *
 * @param {string} html
 * @returns {string[]}
 */
export function inlineScriptHashes(html) {
  const hashes = []
  const seen = new Set()
  // Attribute text may contain a quoted `>`, so the tag scan consumes
  // quoted strings instead of stopping at the first `>`.
  for (const match of String(html).matchAll(
    /<script\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/script\s*>/gi
  )) {
    const attrs = match[1] ?? ''
    if (/(?:^|\s)src\s*=/i.test(attrs)) continue
    const type = /type\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs)
    // Drop MIME parameters (`text/javascript; charset=utf-8`) before classifying.
    const kind = (type?.[1] ?? type?.[2] ?? type?.[3] ?? '').split(';')[0].trim().toLowerCase()
    if (!EXECUTABLE_SCRIPT_TYPES.has(kind)) continue
    const body = match[2] ?? ''
    if (!body) continue
    const hash = createHash('sha256').update(body).digest('base64')
    if (seen.has(hash)) continue
    seen.add(hash)
    hashes.push(hash)
  }
  return hashes
}

/**
 * The console Content-Security-Policy. `scriptHashes` are the base64
 * SHA-256 values from `inlineScriptHashes`/`collectInlineScriptHashes`;
 * anything that is not a plausible hash token is dropped so a stray value
 * can never break out of the `script-src` directive.
 *
 * Directives, and the console surface each one covers:
 * - `default-src 'self'`: everything not listed below stays same-origin.
 * - `style-src`: built stylesheets, the Google Fonts stylesheet, and the
 *   inline `style="…"` attributes the templates rely on.
 * - `font-src`: the font files the Google Fonts stylesheet references.
 * - `img-src data: blob:`: the MFA QR code and Browser Run screenshots
 *   (`data:`), and verified R2 image previews (`blob:`).
 * - `connect-src 'self'`: the same-origin API, uploads and the live-tail
 *   `EventSource`. No cross-origin connections are needed.
 * - `frame-src 'none'` / `object-src 'none'`: the console embeds nothing.
 *
 * @param {string[]} [scriptHashes]
 * @returns {string}
 */
export function contentSecurityPolicy(scriptHashes = []) {
  const hashes = [...new Set(scriptHashes)]
    .filter((hash) => typeof hash === 'string' && BASE64_SHA256.test(hash))
    .sort()
  const scriptSrc = `'self'${hashes.length ? ` ${hashes.map((h) => `'sha256-${h}'`).join(' ')}` : ''}`
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "worker-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ')
}

// Startup scan bound: SPA shells are tens of KiB. A larger `.html` file is
// not a shell this server generated, and reading unbounded files into the
// hash scan would let a stray large file slow startup for no benefit.
const MAX_HTML_BYTES = 2 * 1024 * 1024

/**
 * Collect the sorted, deduplicated inline-script hashes of every `.html`
 * file under `publicDir` (recursively). Missing or unreadable directories
 * and files yield no hashes rather than failing startup: the server then
 * serves the base policy, and a SPA shell that needs a hash fails visibly
 * (blocked scripts) instead of the process never coming up.
 *
 * @param {string} publicDir
 * @returns {string[]}
 */
export function collectInlineScriptHashes(publicDir) {
  const hashes = new Set()
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const file = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(file)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.html')) {
        try {
          if (statSync(file).size > MAX_HTML_BYTES) continue
          for (const hash of inlineScriptHashes(readFileSync(file, 'utf8'))) hashes.add(hash)
        } catch {
          // One unreadable shell must not lose the others' hashes.
        }
      }
    }
  }
  walk(publicDir)
  return [...hashes].sort()
}
