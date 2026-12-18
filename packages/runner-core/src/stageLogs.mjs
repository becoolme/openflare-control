import { normalizedLogText, stripAnsiSequences } from './logTail.mjs'

/** @typedef {Pick<import('./process.mjs').ProcessResult,'stdout'|'stderr'|'outputTruncated'>} StageOutput */
/** @typedef {(stage:string,output:StageOutput) => Promise<void>} RecordOutput */

/**
 * The plane's per-stage image-build log cap: at most this many bytes of
 * `stdout` plus `stderr` are accepted for one `(build, attempt, stage)`.
 * The plane imports this same constant to enforce its bound, so runner and
 * plane can never disagree. Runners must truncate to it before uploading,
 * or the plane rejects the capture at the end of a long build.
 */
export const IMAGE_BUILD_STAGE_LOG_BYTES = 2 * 1024 * 1024

/** The plane's per-stage worker git-deploy log cap (4 MiB, applied the same way). */
export const GIT_STAGE_LOG_BYTES = 4 * 1024 * 1024

/**
 * Marker appended to a capture that `stageCapture` cut to fit its byte
 * limit, so the stored log can never be mistaken for complete output. The
 * marker's bytes count toward the limit.
 */
export const STAGE_LOG_TRUNCATION_MARKER = '\n[truncated: output exceeded the stage-log limit]\n'

/** @param {string} value */
export function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

// Derived fragments shorter than this are too likely to occur in ordinary
// output; the whole value is still masked at any length.
const MIN_FRAGMENT = 8
const BASE64_LINE = 76

/**
 * Caps on the derived-fragment part of the secret-masking variant set
 * (lines, trailing-newline encodings, embedded-blob cores, wrapped chunks).
 * Exceeding them drops only derived fragments.
 */
export const MAX_SECRET_MASK_VARIANT_COUNT = 8192
export const MAX_SECRET_MASK_VARIANT_CHARS = 256 * 1024

/**
 * Separate budget for whole forms of each secret (raw, shell-quoted,
 * URI-encoded, JSON-escaped, base64), which derived fragments never consume.
 * The plane bounds a build environment to 64 variables and 64 KiB in total;
 * the worst-case expansion of that across all whole forms (URI-encoding a
 * non-ASCII code unit is 9 characters, shell-quoting `'` is 4, JSON-escaping
 * a control character is 6, base64 of 3 UTF-8 bytes is 4, each possibly in
 * two normalizations) stays under this cap, so every whole form of a
 * plane-bounded environment is always masked. The cap only bounds the
 * automaton for an environment the plane should never have sent.
 */
export const MAX_SECRET_MASK_WHOLE_FORM_CHARS = 4 * 1024 * 1024

/**
 * The lines of a multiline value: util.inspect and similar pretty-printers
 * split a printed secret at its newlines, so each line can leak on its own.
 *
 * @param {string} value
 * @returns {string[]}
 */
function secretLineVariants(value) {
  /** @type {string[]} */
  const out = []
  const lines = value.split(/\r?\n/)
  if (lines.length > 1) {
    for (const line of lines) {
      if (line.length >= MIN_FRAGMENT) {
        out.push(line)
        out.push(JSON.stringify(line).slice(1, -1))
      }
    }
  }
  return out
}

/**
 * The stable base64 core of a value embedded in a larger encoded blob: the
 * value starts at offset 0, 1 or 2 mod 3, and base64 char i covers bits
 * [6i, 6i+6), so only the chars whose bits all fall inside the value are
 * stable whatever bytes surround it.
 *
 * @param {string} value
 * @returns {string[]}
 */
function base64OffsetVariants(value) {
  /** @type {string[]} */
  const out = []
  const bytes = Buffer.from(value)
  for (const offset of [0, 1, 2]) {
    const length = offset + bytes.length
    const encoded = Buffer.concat([new Uint8Array(offset), bytes]).toString('base64')
    const fragment = encoded.slice(Math.ceil((8 * offset) / 6), Math.floor((8 * length) / 6))
    if (fragment.length >= MIN_FRAGMENT) out.push(fragment)
  }
  return out
}

/**
 * The 76-column chunks of an encoded value: `base64` wraps its output, so a
 * wrapped encoding contains no whole form for the unwrapped pattern to
 * match, only one chunk per line.
 *
 * @param {string} encoded
 * @returns {string[]}
 */
function base64ChunkVariants(encoded) {
  /** @type {string[]} */
  const out = []
  for (let at = 0; at < encoded.length; at += BASE64_LINE) {
    const chunk = encoded.slice(at, at + BASE64_LINE)
    if (chunk.length >= MIN_FRAGMENT) out.push(chunk)
  }
  return out
}

/**
 * Build an Aho-Corasick automaton over the reversed variants. Scanning the
 * output backwards through it yields, for every start position, the longest
 * variant starting there: a reversed match ending at a given point is a
 * forward match starting at the mirror position, and the longest such
 * match is the one the old length-ordered alternation would have chosen.
 * Building and scanning are both linear in the variant and output sizes.
 *
 * @param {Iterable<string>} patterns
 * @returns {{ next: Map<number, number>[], fail: number[], longestEnding: number[] }}
 */
function buildReversedAutomaton(patterns) {
  /** @type {Map<number, number>[]} */
  const next = [new Map()]
  /** @type {number[]} */
  const fail = [0]
  /** @type {number[]} */
  const terminal = [0]
  /** @type {number[]} */
  const longestEnding = [0]
  for (const pattern of patterns) {
    let state = 0
    for (let at = pattern.length - 1; at >= 0; at--) {
      const code = pattern.charCodeAt(at)
      let moved = next[state].get(code)
      if (moved === undefined) {
        moved = next.length
        next[state].set(code, moved)
        next.push(new Map())
        fail.push(0)
        terminal.push(0)
        longestEnding.push(0)
      }
      state = moved
    }
    terminal[state] = pattern.length
  }
  /** @type {number[]} */
  const queue = []
  let head = 0
  for (const child of next[0].values()) {
    longestEnding[child] = terminal[child]
    queue.push(child)
  }
  while (head < queue.length) {
    const state = queue[head++]
    for (const [code, child] of next[state]) {
      let candidateState = fail[state]
      while (candidateState !== 0 && !next[candidateState].has(code)) {
        candidateState = fail[candidateState]
      }
      const candidate = next[candidateState].get(code)
      fail[child] = candidate === undefined ? 0 : candidate
      longestEnding[child] = terminal[child] || longestEnding[fail[child]]
      queue.push(child)
    }
  }
  return { next, fail, longestEnding }
}

/**
 * Replace every leftmost-longest variant occurrence with `[redacted]` in
 * one forward pass over the original text, so a short secret can never
 * match inside a replacement produced for an earlier occurrence.
 *
 * @param {string} text
 * @param {ReturnType<typeof buildReversedAutomaton>} automaton
 * @returns {string}
 */
function maskAutomatonText(text, automaton) {
  if (!text) return text
  const longestAtStart = new Int32Array(text.length)
  let found = false
  let state = 0
  for (let at = text.length - 1; at >= 0; at--) {
    const code = text.charCodeAt(at)
    let moved = automaton.next[state].get(code)
    while (moved === undefined && state !== 0) {
      state = automaton.fail[state]
      moved = automaton.next[state].get(code)
    }
    state = moved === undefined ? 0 : moved
    const length = automaton.longestEnding[state]
    if (length > 0) {
      longestAtStart[at] = length
      found = true
    }
  }
  if (!found) return text
  /** @type {string[]} */
  const parts = []
  let copied = 0
  for (let at = 0; at < text.length;) {
    const length = longestAtStart[at]
    if (length > 0) {
      parts.push(text.slice(copied, at), '[redacted]')
      at += length
      copied = at
    } else {
      at += 1
    }
  }
  parts.push(text.slice(copied))
  return parts.join('')
}

/** @template {StageOutput} T @param {T} result @param {import('./job.mjs').BuildVariable[]} env */
export function maskBuildOutput(result, env) {
  // A bounded capture can end inside a secret. Preserve the truncation flag
  // without publishing either incomplete stream.
  if (result.outputTruncated) return { ...result, stdout: '', stderr: '' }
  /** @type {string[]} */
  const secretValues = []
  for (const { secret, value } of env) {
    if (secret && value) secretValues.push(value)
  }
  if (!secretValues.length) return result
  const variants = new Set()
  let wholeChars = 0
  let derivedCount = 0
  let derivedChars = 0
  /** @param {string} form */
  const addWholeForm = (form) => {
    for (const variant of [stripAnsiSequences(form), normalizedLogText(form)]) {
      if (!variant || variants.has(variant)) continue
      if (wholeChars + variant.length > MAX_SECRET_MASK_WHOLE_FORM_CHARS) continue
      variants.add(variant)
      wholeChars += variant.length
    }
  }
  /** @param {string} form */
  const addVariantForm = (form) => {
    for (const variant of [stripAnsiSequences(form), normalizedLogText(form)]) {
      if (!variant || variants.has(variant)) continue
      if (
        derivedCount >= MAX_SECRET_MASK_VARIANT_COUNT ||
        derivedChars + variant.length > MAX_SECRET_MASK_VARIANT_CHARS
      ) {
        continue
      }
      variants.add(variant)
      derivedCount += 1
      derivedChars += variant.length
    }
  }
  // Whole forms use their own budget, sized for any plane-bounded
  // environment, so derived fragments (lines, the trailing-newline
  // encoding, embedded-blob cores, wrapped chunks) can never crowd out a
  // whole secret. Raw values go first, then the encoded whole forms.
  for (const value of secretValues) addWholeForm(value)
  for (const value of secretValues) {
    addWholeForm(shellQuote(value))
    addWholeForm(encodeURIComponent(value))
    addWholeForm(JSON.stringify(value).slice(1, -1))
    addWholeForm(Buffer.from(value).toString('base64'))
  }
  for (const value of secretValues) {
    for (const form of secretLineVariants(value)) addVariantForm(form)
  }
  for (const value of secretValues) {
    addVariantForm(Buffer.from(value + '\n').toString('base64'))
  }
  for (const value of secretValues) {
    for (const form of base64OffsetVariants(value)) addVariantForm(form)
  }
  for (const value of secretValues) {
    for (const encoded of [
      Buffer.from(value).toString('base64'),
      Buffer.from(value + '\n').toString('base64'),
    ]) {
      for (const form of base64ChunkVariants(encoded)) addVariantForm(form)
    }
  }
  if (!variants.size) return result
  const automaton = buildReversedAutomaton(variants)
  const mask = (/** @type {string} */ text) =>
    maskAutomatonText(stripAnsiSequences(text), automaton)
  return { ...result, stdout: mask(result.stdout), stderr: mask(result.stderr) }
}

/** Redact the whole capture before enforcing the storage byte limit.
 * `maxBytes` bounds `stdout` plus `stderr` together. The default is the
 * strictest plane stage-log cap, so a capture built without an explicit
 * limit is accepted by every plane log endpoint. When the limit cuts the
 * capture, the truncation marker is appended inside the same budget and
 * `truncated` is set.
 * @param {StageOutput} output
 * @param {import('./job.mjs').BuildVariable[]} env
 * @param {import('./redaction.mjs').Redactor} redactor
 * @param {number} [maxBytes]
 */
export function stageCapture(output, env, redactor, maxBytes = IMAGE_BUILD_STAGE_LOG_BYTES) {
  // A partial process capture can end inside a credential.
  if (output.outputTruncated) return { stdout: '', stderr: '', truncated: true }
  const normalize = (/** @type {string} */ value) =>
    normalizedLogText(redactor.redact(stripAnsiSequences(value)))
  const masked = maskBuildOutput(
    { ...output, stdout: normalize(output.stdout), stderr: normalize(output.stderr) },
    env
  )
  const limit =
    Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : IMAGE_BUILD_STAGE_LOG_BYTES
  const stdoutText = redactor.redact(masked.stdout)
  const stderrText = redactor.redact(masked.stderr)
  const totalBytes = Buffer.byteLength(stdoutText) + Buffer.byteLength(stderrText)
  const truncated = totalBytes > limit
  const markerBytes = Buffer.byteLength(STAGE_LOG_TRUNCATION_MARKER)
  const marker = truncated && markerBytes < limit ? STAGE_LOG_TRUNCATION_MARKER : ''
  let remaining = limit - Buffer.byteLength(marker)
  /** @param {string} text */
  const clean = (text) => {
    const bytes = Buffer.from(text)
    let end = Math.min(remaining, bytes.length)
    if (end < bytes.length) {
      while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
    }
    remaining -= end
    return end === bytes.length ? text : Buffer.from(bytes.subarray(0, end)).toString('utf8')
  }
  let stdout = clean(stdoutText)
  let stderr = clean(stderrText)
  if (marker) {
    // The marker belongs to the stream the limit actually cut: stdout when
    // it consumed the budget, otherwise stderr.
    if (Buffer.byteLength(stdout) < Buffer.byteLength(stdoutText)) stdout += marker
    else stderr += marker
  }
  return { stdout, stderr, truncated }
}
