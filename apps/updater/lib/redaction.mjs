// Exact-match secret scrubbing for persisted updater failures. Child-process
// errors embed the full argv and captured output, so nothing upstream proves a
// failing command can never echo a credential. Every secret-shaped env-file
// value is redacted before a message reaches the job log or job record.

import { readFileSync } from 'node:fs'

// Keys use the dotenv shape and secret detection is case-insensitive: env
// files edited by hand rarely keep the installer's exact uppercase style,
// and a lowercase `openflare_api_token` holds the same credential.
const KEY_LINE = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=(.*)$/
// Key-material names: the R2 access keys (OF_R2_ACCESS_KEY and the binding
// pair) end in ACCESS_KEY, not in one of the classic secret words, yet their
// values are half of a credential pair that failing commands can echo after
// interpolation. `_KEY` covers them and every other key-shaped secret —
// including the hand-edited `accessKey` spelling, which `ACCESS_?KEY`
// catches — and over-redacting a rare non-secret key-shaped value in an
// error is the safe direction. Keep in step with the reconcile registry in
// scripts/all-in-one-reconcile.mjs, whose uppercase-only parser needs no
// ACCESS_?KEY alternative.
const SECRET_KEY_PATTERN = /(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|ACCESS_?KEY|_KEY)/i

/**
 * Read the content of a double-quoted value the way Compose does: the value
 * ends at the first unescaped closing quote, `\n` `\r` `\t` `\"` `\\` and
 * `\$` expand to their characters, and unknown escapes stay verbatim. An
 * unterminated quote fails closed toward redacting more — everything after
 * the opening quote is the candidate value.
 *
 * @param {string} value value text starting at the opening quote
 * @returns {string}
 */
function parseDoubleQuoted(value) {
  let out = ''
  for (let index = 1; index < value.length; index++) {
    const char = value[index]
    if (char === '\\' && index + 1 < value.length) {
      const next = value[++index]
      if (next === 'n') out += '\n'
      else if (next === 'r') out += '\r'
      else if (next === 't') out += '\t'
      else if (next === '"' || next === '\\' || next === '$') out += next
      else out += `\\${next}`
    } else if (char === '"') {
      return out
    } else {
      out += char
    }
  }
  return out
}

/**
 * Read the content of a single-quoted value. Single quotes are literal in
 * dotenv files: no escapes are expanded and the value ends at the next quote.
 *
 * @param {string} value value text starting at the opening quote
 * @returns {string}
 */
function parseSingleQuoted(value) {
  const end = value.indexOf("'", 1)
  return end === -1 ? value.slice(1) : value.slice(1, end)
}

/**
 * Parse one env-file value the way `docker compose` reads it, because compose
 * is what expands these entries into container environments — and therefore
 * what a failing command can echo back. Quotes make their content literal;
 * for unquoted values an inline comment starts at the first `#` preceded by
 * whitespace, a `#` without preceding whitespace is part of the value, and
 * outer whitespace is never part of the value.
 *
 * @param {string} raw everything after the `=` of one assignment line
 * @returns {string}
 */
function parseEnvValue(raw) {
  const value = raw.trim()
  if (value.startsWith('"')) return parseDoubleQuoted(value)
  if (value.startsWith("'")) return parseSingleQuoted(value)
  const comment = /[ \t]+#/.exec(value)
  return (comment === null ? value : value.slice(0, comment.index)).trimEnd()
}

/**
 * Collect the exact values of secret-shaped keys from the deployment env
 * file. Only empty values are skipped: a short operator-chosen password is
 * still secret material, and this redactor runs per job rather than over
 * every runner log line, so the cost of rewriting a short needle is bounded
 * to one job's error text. An unreadable env file simply yields no needles.
 * Needles are deduplicated and ordered longest-first so an overlapping short
 * value can never shadow the longer secret it is a prefix of.
 *
 * @param {string} envFile
 * @returns {string[]}
 */
export function envSecretValues(envFile) {
  /** @type {Set<string>} */
  const values = new Set()
  try {
    const text = readFileSync(envFile, 'utf8')
    for (const rawLine of text.split('\n')) {
      // `.` in KEY_LINE never matches a carriage return, so a CRLF file
      // would otherwise hide every assignment on it.
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      const match = KEY_LINE.exec(line)
      if (!match) continue
      if (!SECRET_KEY_PATTERN.test(match[1])) continue
      const value = parseEnvValue(match[2])
      if (value.length > 0) values.add(value)
    }
  } catch {
    // unreadable env file: redaction simply has no needles
  }
  return [...values].sort((a, b) => b.length - a.length)
}

/**
 * Build a redactor for one deployment's env-file secrets. Needles are read
 * lazily and cached, matching the updater's per-job lifetime.
 *
 * @param {string} envFile
 * @returns {(message: string) => string}
 */
export function createEnvSecretRedactor(envFile) {
  /** @type {string[] | null} */
  let needles = null
  return (message) => {
    if (needles === null) needles = envSecretValues(envFile)
    let out = message
    for (const needle of needles) {
      out = out.split(needle).join('[redacted]')
    }
    return out
  }
}
