/**
 * Bounded build-log tail handling. Build output is repo-controlled arbitrary
 * data: it is never a complete log, it is redacted against every registered
 * control-plane/GitHub credential before storage, and it is hard-capped in
 * serialized form so job metadata stays small. Control-regex-free iteration
 * keeps the lint invariant explicit.
 */

/** Per-stream tail cap in characters before the serialized hard cap applies. */
export const LOG_TAIL_MAX_CHARS = 1000

/**
 * Hard cap on the JSON-serialized build log tail metadata object. Enforced
 * after redaction and serialization so a multibyte-heavy tail can never
 * inflate job metadata beyond this bound.
 */
export const LOG_TAIL_SERIALIZED_MAX_BYTES = 3072

/**
 * Strip ANSI/VT escape sequences (CSI, OSC, and single-character Fe forms)
 * by iteration. Lone or truncated escape bytes are dropped.
 *
 * @param {string} value
 * @returns {string}
 */
export function stripAnsiSequences(value) {
  let output = ''
  let index = 0
  while (index < value.length) {
    if (value.charCodeAt(index) !== 27) {
      output += value[index]
      index += 1
      continue
    }
    const next = value[index + 1]
    if (next === '[') {
      // CSI: ESC '[' parameter/intermediate bytes, one final byte 0x40-0x7E.
      index += 2
      while (index < value.length) {
        const code = value.charCodeAt(index)
        index += 1
        if (code >= 0x40 && code <= 0x7e) break
      }
    } else if (next === ']') {
      // OSC: ESC ']' payload terminated by BEL or ESC '\'.
      index += 2
      while (index < value.length) {
        const code = value.charCodeAt(index)
        if (code === 7) {
          index += 1
          break
        }
        if (code === 27 && value[index + 1] === '\\') {
          index += 2
          break
        }
        index += 1
      }
    } else if (next !== undefined && next >= '@' && next <= '_') {
      // Fe escape sequence: ESC plus one byte in 0x40-0x5F.
      index += 2
    } else {
      // Lone escape byte.
      index += 1
    }
  }
  return output
}

/**
 * Replace control characters except the line feed with a single space by
 * iteration. Log tails keep their line structure; everything else control-
 * shaped (tabs, carriage returns after normalization, DEL, C1 controls) is
 * neutralized so stored metadata cannot smuggle terminal control.
 *
 * @param {string} value
 * @returns {string}
 */
function cleanLogControlCharacters(value) {
  let output = ''
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code === 10) {
      output += '\n'
    } else if (code < 32 || code === 127) {
      output += ' '
    } else {
      output += value[index]
    }
  }
  return output
}

/**
 * Keep the last `count` UTF-16 units of a string without splitting a
 * surrogate pair at the cut boundary.
 *
 * @param {string} text
 * @param {number} count
 * @returns {string}
 */
function keepLastChars(text, count) {
  if (count <= 0) return ''
  let cut = text.slice(-count)
  const first = cut.charCodeAt(0)
  if (first >= 0xdc00 && first <= 0xdfff) cut = cut.slice(1)
  return cut
}

/** Normalize terminal output while preserving line breaks, including the last one.
 * @param {unknown} input */
export function normalizedLogText(input) {
  const stripped = stripAnsiSequences(String(input ?? ''))
  return cleanLogControlCharacters(stripped.replace(/\r\n?/g, '\n'))
}

/**
 * Produce a genuine bounded tail of arbitrary process output: ANSI sequences
 * stripped, newlines normalized, control characters neutralized, trailing
 * whitespace removed, and only the final `maxChars` characters kept. A
 * leading ellipsis marks the cut so the tail can never be mistaken for a
 * complete capture. Redaction must happen BEFORE this function is applied to
 * raw output — the redaction input here is the already-redacted text.
 *
 * @param {unknown} input process output text
 * @param {number} [maxChars] total maximum length including the cut marker
 * @returns {string}
 */
export function logTailText(input, maxChars = LOG_TAIL_MAX_CHARS) {
  const cleaned = normalizedLogText(input).trimEnd()
  if (cleaned.length <= maxChars) return cleaned
  return `…${keepLastChars(cleaned, maxChars - 1)}`
}

/**
 * Redact then tail-cut arbitrary process output. ANSI sequences are stripped
 * BEFORE redaction so escape-interleaved exact credentials cannot evade the
 * registered-secret match only to become visible once sequences are removed.
 *
 * @param {unknown} input raw process output
 * @param {{ redact(input: unknown): string } | undefined} redactor secret redactor
 * @param {number} [maxChars]
 * @returns {string}
 */
export function redactedLogTail(input, redactor, maxChars = LOG_TAIL_MAX_CHARS) {
  const stripped = stripAnsiSequences(String(input ?? ''))
  const redacted = redactor?.redact(stripped) ?? stripped
  return logTailText(redacted, maxChars)
}

/**
 * Assemble the exact build log tail metadata shape and enforce the hard cap
 * on its JSON-serialized form. `complete` is permanently false: this object
 * is never a complete build log, only a bounded redacted tail. When even the
 * emptied tails cannot fit (structurally near-impossible), the object degrades
 * to an explicit omission marker rather than exceeding the cap.
 *
 * @param {{ stdoutTail?: unknown, stderrTail?: unknown, outputTruncated?: unknown }} outcome bounded tails plus the capture-truncation flag
 * @param {number} [byteCap] serialized byte hard cap
 * @returns {Record<string, unknown>}
 */
export function buildLogTailMetadata(outcome, byteCap = LOG_TAIL_SERIALIZED_MAX_BYTES) {
  let stdout = typeof outcome?.stdoutTail === 'string' ? outcome.stdoutTail : ''
  let stderr = typeof outcome?.stderrTail === 'string' ? outcome.stderrTail : ''
  const outputTruncated = outcome?.outputTruncated === true
  for (;;) {
    /** @type {Record<string, unknown>} */
    const candidate = {
      stdout,
      stderr,
      outputTruncated,
      complete: false,
    }
    const serialized = JSON.stringify(candidate)
    if (Buffer.byteLength(serialized, 'utf8') <= byteCap) return candidate
    if (stdout.length === 0 && stderr.length === 0) {
      return { omitted: 'too-large', outputTruncated, complete: false }
    }
    if (stdout.length >= stderr.length) {
      stdout = keepLastChars(stdout, Math.floor(stdout.length / 2))
    } else {
      stderr = keepLastChars(stderr, Math.floor(stderr.length / 2))
    }
  }
}
